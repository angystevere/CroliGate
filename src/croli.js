// ============================================================
// croli.js — Croli 启停编排与直连上游凭证
//   1) 服务启动时调用 D:\app\Croli\_osview\start-all.cmd
//   2) 读 Croli auth.json + 设备私钥，向免费池取 csk 与 baseUrl
//   3) 用设备签名探测 /models 后交给代理层
// ============================================================
import fs from "node:fs";
import path from "node:path";
import { spawn, execFile } from "node:child_process";
import {
  ROOT_DIR, readJson, writeJsonAtomic, sleep, mask, truncate,
} from "./util.js";
import {
  acquireDirectCredential, deviceSignHeaders, isValidCredential,
  loadDeviceIdentity, UPSTREAM_USER_AGENT,
} from "./croli-auth.js";

function modelIdOf(item) {
  if (!item) return "";
  if (typeof item === "string") return item;
  return String(item.id || item.model || "");
}

const NON_CHAT_RE = /(seedream|seedance|happyhorse|wan\d|image|video|embedding|rerank|tts|whisper)/i;

export class CroliManager {
  constructor({ config, logger, dataDir }) {
    this.cfg = config.croli;
    this.osviewCfg = config.osview || {};
    this.log = logger;
    this.dataDir = dataDir;
    this.credFile = path.join(dataDir, "upstream.json");
    this.authFile = path.join(String(this.cfg.data_dir || ""), "auth.json");
    this.sessionFile = path.join(dataDir, "croli-session.json");
    this.device = null;
    this.cred = null;             // { baseUrl, key, obtained_at, source, endpoint_pid, endpoint_url }
    this.lastEndpoint = null;
    this.modelsJson = null;
    this.models = [];
    this.modelsAt = 0;
    this.refreshing = false;
    this._refreshPromise = null;
    this._healthTimer = null;
    this._failures = 0;
    this._recovering = false;
    this.state = {
      phase: "booting",
      started_at: Date.now(),
      events: [],
      refreshing: false,
      last_error: "",
      upstream: {
        base_url: "",
        key_masked: "",
        obtained_at: 0,
        source: "",
        ok: false,
        last_check_at: 0,
        latency_ms: 0,
        last_error: "",
        models_count: 0,
        models_at: 0,
      },
    };
  }

  addEvent(stage, ok, detail = "") {
    this.state.events.push({ at: Date.now(), stage: String(stage), ok: !!ok, detail: this.log.scrub(String(detail || "")) });
    if (this.state.events.length > 60) this.state.events.splice(0, this.state.events.length - 60);
    this.log[ok ? "info" : "warn"]("croli", `${stage}${detail ? "：" + detail : ""}`);
  }

  setPhase(phase) {
    this.state.phase = phase;
  }

  async start() {
    this.state.started_at = Date.now();
    this.setPhase("starting-croli");
    await this.ensureCroliStarted();
    const osviewDir = this.osviewPaths().dir;
    const osviewOk = fs.existsSync(osviewDir);
    this.addEvent("Croli 观察内嵌模块", osviewOk, osviewOk ? osviewDir : "目录不存在：" + osviewDir);
    this.setPhase("getting-token");
    try {
      await this.ensureCredentials();
    } catch (e) {
      if (this.cfg.auto_recover === false) throw e;
      this.addEvent("启动取令牌失败，尝试重启 Croli", false, String((e && e.message) || e));
      const r = await this.recover("启动时上游不可达");
      if (!r.ok) throw e;
    }
    this.setPhase("ready");
    this.startHealthLoop();
    return this.state;
  }

  osviewPaths() {
    const configuredDir = String(this.cfg.start_cmd || "") ? path.dirname(String(this.cfg.start_cmd)) : "";
    const bundledDir = path.join(ROOT_DIR, "osview");
    const dir = configuredDir && fs.existsSync(configuredDir) ? configuredDir : bundledDir;
    const configuredExe = String(this.cfg.croli_exe || "").trim();
    const siblingExe = path.join(dir, "..", "Croli.exe");
    const croliExe = configuredExe || (fs.existsSync(siblingExe) ? siblingExe : "D:\\app\\Croli\\Croli.exe");
    return {
      dir,
      injector: path.join(dir, "launchinject.exe"),
      dll: this.osviewCfg.dll || path.join(dir, "devicehook9.dll"),
      procwatch: path.join(dir, "procwatch.exe"),
      croliExe,
    };
  }

  async launchCroliDirect() {
    const p = this.osviewPaths();
    if (!fs.existsSync(p.injector) || !fs.existsSync(p.dll) || !fs.existsSync(p.croliExe)) {
      throw new Error("launchinject/Croli 路径不完整：" + JSON.stringify(p));
    }
    this.log.info("croli", `start-all 未拉起 Croli，兜底 launchinject：${p.croliExe}`);
    await new Promise((resolve, reject) => {
      const child = spawn(p.injector, [p.croliExe, p.dll], {
        cwd: p.dir,
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
      });
      let out = "";
      child.stdout.on("data", (b) => { out += String(b); });
      child.stderr.on("data", (b) => { out += String(b); });
      child.on("error", reject);
      child.on("close", (code) => {
        if (code === 0) resolve();
        else reject(new Error(`launchinject 退出码 ${code}：${truncate(out, 300)}`));
      });
      setTimeout(() => { try { child.kill(); } catch {} ; reject(new Error("launchinject 超时")); }, 30000).unref();
    });
  }

  async startProcwatchIfNeeded() {
    if (await this.imageRunning("procwatch.exe")) return;
    const p = this.osviewPaths();
    if (!fs.existsSync(p.procwatch)) return;
    try {
      const child = spawn(p.procwatch, [p.dll], {
        cwd: p.dir,
        detached: true,
        stdio: "ignore",
        windowsHide: true,
      });
      child.unref();
      this.log.info("croli", "procwatch 已重新拉起");
    } catch (e) {
      this.log.warn("croli", "procwatch 启动失败：" + ((e && e.message) || e));
    }
  }

  async clearStaleCroli() {
    // 进程还在但 endpoint 不响应，常见原因就是 Electron/Renderer 被系统挂起。
    // start-all.cmd 看到 Croli.exe 存在会跳过启动，所以必须先清掉这棵僵树。
    await this.taskkillImage("Croli.exe");
    await this.taskkillImage("croli-server.exe");
    // procwatch 50ms 轮询会在 launchinject 注入时重复注入同一个进程，冷启动可能卡死/挂起；
    // 在重启时一并停掉，让 start-all 按「先 Croli、后 procwatch」的顺序重新拉起。
    await this.taskkillImage("procwatch.exe");
    await sleep(500);
    await this.waitNoCroli(12000);
    await sleep(300);
  }

  async ensureCroliStarted() {
    const live = await this.findLiveEndpoint();
    if (live) {
      this.lastEndpoint = live;
      this.addEvent("Croli 已在运行", true, `endpoint pid=${live.pid}`);
      return live;
    }
    let cmd = String(this.cfg.start_cmd || "");
    if (!cmd || !fs.existsSync(cmd)) {
      const bundled = path.join(ROOT_DIR, "osview", "start-all.cmd");
      if (fs.existsSync(bundled)) {
        if (cmd) this.log.warn("croli", "配置的 start-all.cmd 不存在，改用仓库内置版本：" + bundled);
        cmd = bundled;
      }
    }
    if (!fs.existsSync(cmd)) throw new Error("Croli 启动脚本不存在：" + cmd);
    const paths = this.osviewPaths();
    const missing = [paths.injector, paths.dll, paths.procwatch].filter((f) => !fs.existsSync(f));
    if (missing.length) {
      const msg = "osview 辅助程序缺失：" + missing.map((f) => path.basename(f)).join("、") + "；请先运行 build.cmd（或 osview\\build.cmd）";
      this.addEvent("缺少 osview 辅助程序", false, msg);
      throw new Error(msg);
    }
    await this.clearStaleCroli();
    this.addEvent("调用 start-all.cmd", true, cmd);
    try {
      const child = spawn("cmd.exe", ["/d", "/s", "/c", cmd], {
        cwd: path.dirname(cmd),
        detached: false,
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
        // start-all.cmd 已支持该开关：由网关拉起时不自动打开未鉴权的 8902 页面，
        // 统一从管理面板「Croli 观察」进入。
        env: { ...process.env, CROLI_GATEWAY: "1", CROLI_EXE: this.osviewPaths().croliExe },
      });
      const relay = (stream, ch) => stream.on("data", (b) => this.log.info("croli", "start-all[" + ch + "] " + String(b).trim().slice(0, 500)));
      relay(child.stdout, "out");
      relay(child.stderr, "err");
      child.on("error", (e) => this.log.warn("croli", "start-all.cmd 启动失败：" + (e.message || e)));
      child.unref();
    } catch (e) {
      this.addEvent("调用 start-all.cmd 失败", false, String((e && e.message) || e));
      if (!live) throw e;
    }
    this.setPhase("waiting-croli");
    const ep = await this.waitForEndpoint(Math.min(Number(this.cfg.start_timeout_ms) || 120000, 45000));
    if (!ep) {
      this.addEvent("start-all 未拉起 Croli，尝试 launchinject 兜底", false);
      await this.clearStaleCroli();
      await this.launchCroliDirect();
      const ep2 = await this.waitForEndpoint(60000);
      if (!ep2) throw new Error("等待 Croli 本地接口超时（start-all 与 launchinject 均失败）");
      await this.startProcwatchIfNeeded();
      this.lastEndpoint = ep2;
      this.addEvent("Croli 本地接口就绪（兜底）", true, `${ep2.url} pid=${ep2.pid}`);
      return ep2;
    }
    this.lastEndpoint = ep;
    this.addEvent("Croli 本地接口就绪", true, `${ep.url} pid=${ep.pid}`);
    return ep;
  }

  async listEndpoints() {
    const dir = path.join(this.cfg.data_dir, "cli");
    let names = [];
    try { names = fs.readdirSync(dir).filter((f) => /^endpoint-\d+\.json$/.test(f)); } catch { return []; }
    const out = [];
    for (const name of names) {
      const file = path.join(dir, name);
      const data = readJson(file, null);
      if (!data || !data.url || !/^http:\/\/127\.0\.0\.1:\d+$/.test(String(data.url))) continue;
      let mtime = 0;
      try { mtime = fs.statSync(file).mtimeMs; } catch { /* ignore */ }
      out.push({ ...data, file, mtime });
    }
    out.sort((a, b) => b.mtime - a.mtime);
    return out;
  }

  async findLiveEndpoint() {
    const endpoints = await this.listEndpoints();
    for (const ep of endpoints.slice(0, 12)) {
      if (!ep.pid) continue;
      try { process.kill(Number(ep.pid), 0); } catch { continue; }
      try {
        const r = await fetch(ep.url + "/", { signal: AbortSignal.timeout(900) });
        // 404/405 等任何 HTTP 响应都说明端口后面有服务；只有连接层失败才算死。
        if (r.status < 500) return ep;
      } catch { /* 下一个 */ }
    }
    return null;
  }

  async waitForEndpoint(timeoutMs) {
    const deadline = Date.now() + Math.max(5000, Number(timeoutMs) || 120000);
    while (Date.now() < deadline) {
      const ep = await this.findLiveEndpoint();
      if (ep) return ep;
      await sleep(1500);
    }
    return null;
  }

  readCached() {
    const saved = readJson(this.credFile, null);
    if (!saved || !saved.key || !saved.base_url) return null;
    if (!isValidCredential(String(saved.key), String(saved.base_url).replace(/\/+$/, ""))) return null;
    return {
      key: String(saved.key),
      baseUrl: String(saved.base_url).replace(/\/+$/, ""),
      obtained_at: Number(saved.obtained_at) || 0,
      source: String(saved.source || "cache"),
      endpoint_pid: Number(saved.endpoint_pid) || 0,
      endpoint_url: String(saved.endpoint_url || ""),
    };
  }

  saveCredential(cred) {
    writeJsonAtomic(this.credFile, {
      base_url: cred.baseUrl,
      key: cred.key,
      obtained_at: cred.obtained_at,
      source: cred.source,
      endpoint_pid: Number(cred.endpoint_pid) || (this.lastEndpoint && Number(this.lastEndpoint.pid)) || 0,
      endpoint_url: String(cred.endpoint_url || (this.lastEndpoint && this.lastEndpoint.url) || ""),
    });
  }

  async ensureCredentials() {
    let cached = this.readCached();
    if (cached) {
      if (this.cfg.reuse_cache !== true) {
        this.log.info("auth", "缓存复用已关闭：Croli 每次重启后 API 地址和 Key 都会变化，改为重新获取");
        this.addEvent("跳过缓存凭证", true, "croli.reuse_cache=false");
        cached = null;
      } else {
        // 即使显式开启缓存，也必须绑定到同一个 Croli 实例（pid + endpoint url）。
        // 否则 Croli 重启换了端口，旧 baseUrl 就是一个死地址。
        const live = await this.findLiveEndpoint();
        const same = live && cached.endpoint_pid && cached.endpoint_url
          && Number(live.pid) === Number(cached.endpoint_pid)
          && String(live.url) === String(cached.endpoint_url);
        if (!same) {
          this.log.info("auth", "缓存凭证对应的 Croli 实例已变化，丢弃缓存");
          this.addEvent("缓存实例不匹配", true, `cached=${cached.endpoint_pid || "?"} live=${live ? live.pid : "none"}`);
          cached = null;
        }
      }
    }
    if (cached) {
      this.log.info("auth", `发现同实例缓存凭证 ${mask(cached.key)}，先校验 ${cached.baseUrl}/models`);
      try {
        const r = await this.probe(cached.baseUrl, cached.key);
        this.applyCredential(cached, r);
        this.addEvent("复用缓存凭证", true, `${r.models.length} 个模型`);
        return this.cred;
      } catch (e) {
        this.log.warn("auth", "缓存凭证已失效：" + String((e && e.message) || e));
        this.addEvent("缓存凭证失效", false, String((e && e.message) || e));
      }
    }
    return this.acquire("startup");
  }

  applyCredential(cred, probeResult, probeError = "") {
    this.cred = { ...cred };
    this.modelsJson = probeResult && probeResult.json ? probeResult.json : this.modelsJson;
    if (probeResult && Array.isArray(probeResult.models)) {
      this.models = probeResult.models;
      this.modelsAt = Date.now();
    }
    this.state.upstream = {
      base_url: cred.baseUrl,
      key_masked: mask(cred.key),
      obtained_at: Number(cred.obtained_at) || Date.now(),
      source: cred.source || "",
      ok: !!probeResult,
      last_check_at: Date.now(),
      latency_ms: Number(probeResult && probeResult.latency_ms) || 0,
      last_error: String(probeError || ""),
      models_count: this.models.length,
      models_at: this.modelsAt,
    };
    this._failures = 0;
    this.log.setSecrets([cred.key]);
    this.log.info("auth", `凭证就绪 ${mask(cred.key)} → ${cred.baseUrl}（${this.models.length} 个模型）`);
  }

  acquire(reason = "manual") {
    if (this._refreshPromise) return this._refreshPromise;
    this.refreshing = true;
    this.state.refreshing = true;
    this._refreshPromise = this._doAcquire(reason).finally(() => {
      this.refreshing = false;
      this.state.refreshing = false;
      this._refreshPromise = null;
    });
    return this._refreshPromise;
  }

  async _doAcquire(reason) {
    let lastErr = null;
    const attempts = Math.max(1, Number(this.cfg.auth_retries) + 1);
    for (let i = 1; i <= attempts; i++) {
      this.addEvent(`获取 Croli 令牌（第 ${i}/${attempts} 次）`, false, reason);
      try {
        const started = Date.now();
        const parsed = await acquireDirectCredential({
          authFile: this.authFile,
          sessionFile: this.sessionFile,
        });
        this.device = parsed.device;
        this.log.info("auth", `Croli 免费池返回 baseUrl=${parsed.baseUrl} key=${mask(parsed.key)}（${Date.now() - started}ms）`);
        let probe = null;
        let probeError = "";
        try {
          probe = await this.probe(parsed.baseUrl, parsed.key);
        } catch (e) {
          // 地址/Key 已拿到，但 Croli 的 free model service 可能暂时 502。
          // 这种情况下不要让整个网关起不来：先进入 degraded，健康检查会继续重试。
          const status = Number(e && e.status);
          const msg = String((e && e.message) || e);
          if (status >= 500 || /free model service|unreachable|fetch failed|ECONN|timeout/i.test(msg)) {
            probeError = msg;
            this.log.warn("auth", "凭证已获取，但上游暂不可用，按 degraded 启动：" + msg);
          } else {
            throw e;
          }
        }
        const cred = {
          key: parsed.key,
          baseUrl: parsed.baseUrl,
          obtained_at: Date.now(),
          source: parsed.source || "croli-direct",
          endpoint_pid: this.lastEndpoint ? Number(this.lastEndpoint.pid) : 0,
          endpoint_url: this.lastEndpoint ? String(this.lastEndpoint.url) : "",
        };
        this.saveCredential(cred);
        this.applyCredential(cred, probe, probeError);
        this.addEvent(probeError ? "获取令牌成功（上游暂不可用）" : "获取令牌成功", !probeError, probeError || `${probe.models.length} 个模型，耗时 ${Date.now() - started}ms`);
        return this.cred;
      } catch (e) {
        lastErr = e;
        this.addEvent("获取令牌失败", false, String((e && e.message) || e));
        this.log.warn("auth", `第 ${i} 次获取令牌失败：${(e && e.message) || e}`);
        if (i < attempts) await sleep(3000);
      }
    }
    const msg = String((lastErr && lastErr.message) || lastErr || "未知错误");
    this.state.last_error = msg;
    throw new Error("获取 Croli 令牌失败：" + msg);
  }

  async refresh(reason = "manual") {
    this.log.info("auth", "开始刷新 Croli 令牌：" + reason);
    try {
      const cred = await this.acquire(reason);
      this.state.last_error = "";
      return cred;
    } catch (e) {
      this.state.last_error = String((e && e.message) || e);
      throw e;
    }
  }

  requestHeaders({ baseUrl, key, method = "GET", url, body = null, stream = false }) {
    const device = this.device || loadDeviceIdentity();
    if (device) this.device = device;
    const signed = deviceSignHeaders({
      sk: key,
      method,
      url: url || String(baseUrl).replace(/\/+$/, ""),
      body,
      identity: device,
    });
    return {
      "user-agent": UPSTREAM_USER_AGENT,
      accept: stream ? "text/event-stream" : "application/json",
      ...(body != null ? { "content-type": "application/json" } : {}),
      authorization: "Bearer " + key,
      ...signed,
    };
  }

  /** 为直连上游生成本次请求的指纹+设备签名头；proxy 每次请求都要调用。 */
  upstreamHeaders({ method = "POST", url, body = null, stream = false } = {}) {
    const cred = this.get();
    return this.requestHeaders({ baseUrl: cred.baseUrl, key: cred.key, method, url, body, stream });
  }

  async probe(baseUrl, key) {
    const url = String(baseUrl).replace(/\/+$/, "") + "/models";
    const t0 = Date.now();
    let r;
    try {
      r = await fetch(url, {
        headers: this.requestHeaders({ baseUrl, key, method: "GET", url }),
        signal: AbortSignal.timeout(Math.max(3000, Number(this.cfg.probe_timeout_ms) || 20000)),
      });
    } catch (e) {
      throw new Error("连接 Croli 上游失败：" + String((e && e.message) || e));
    }
    const text = await r.text();
    const latency = Date.now() - t0;
    if (!r.ok) throw Object.assign(new Error(`GET ${url} 返回 ${r.status}：${truncate(text, 300)}`), { status: r.status });
    let json;
    try { json = JSON.parse(text); } catch { throw new Error("Croli /models 返回的不是 JSON"); }
    const list = Array.isArray(json && json.data) ? json.data : Array.isArray(json) ? json : [];
    if (!list.length) throw new Error("Croli /models 没有返回任何模型");
    return { json, models: list, latency_ms: latency };
  }

  taskkillImage(image) {
    return new Promise((resolve) => {
      execFile("taskkill", ["/IM", image, "/F", "/T"], { windowsHide: true, timeout: 15000 }, () => resolve());
    });
  }

  imageRunning(image) {
    return new Promise((resolve) => {
      execFile("tasklist", ["/FI", `IMAGENAME eq ${image}`, "/NH"], { windowsHide: true, timeout: 8000 }, (e, stdout) => {
        resolve(!e && String(stdout || "").toLowerCase().includes(String(image).toLowerCase()));
      });
    });
  }

  async waitNoCroli(timeoutMs = 12000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const [c, s] = await Promise.all([this.imageRunning("Croli.exe"), this.imageRunning("croli-server.exe")]);
      if (!c && !s) return true;
      await sleep(500);
    }
    return false;
  }

  /**
   * Croli 进程被系统/注入器挂起、或 croli-server 卡死时，光刷新 token 没用：
   * 必须把 Croli 进程树停掉，再按 start-all.cmd 的同一套方式拉起。
   * 仅由健康检查连续失败或面板手动按钮触发；不会在正常请求路径上执行。
   */
  async recover(reason = "健康检查连续失败") {
    if (this._recovering) return { ok: false, error: "恢复已在进行中" };
    this._recovering = true;
    this.addEvent("自动恢复 Croli", false, reason);
    this.log.warn("croli", "开始恢复 Croli：" + reason);
    try {
      // 只杀 Croli 主进程树；procwatch 保留，它会把 DLL 注入新进程。
      await this.clearStaleCroli();
      this.cred = null;
      this.lastEndpoint = null;
      this.state.upstream.ok = false;
      this.state.upstream.last_error = "Croli 恢复中";
      await sleep(1200);
      await this.ensureCroliStarted();
      await this.refresh("Croli 恢复后刷新凭证");
      this.setPhase("ready");
      this.addEvent("Croli 恢复完成", true, "进程已重新拉起");
      return { ok: true };
    } catch (e) {
      const msg = String((e && e.message) || e);
      this.state.last_error = msg;
      this.addEvent("Croli 恢复失败", false, msg);
      this.log.error("croli", "恢复 Croli 失败：" + msg);
      return { ok: false, error: msg };
    } finally {
      this._recovering = false;
    }
  }

  async checkHealth() {
    if (!this.cred || this.refreshing) return;
    try {
      // Croli 重启会换 endpoint pid / 端口；比连续健康失败更早发现。
      const live = await this.findLiveEndpoint();
      if (live && this.cred.endpoint_pid && Number(live.pid) !== Number(this.cred.endpoint_pid)) {
        this.log.info("auth", `Croli 实例已变化（pid ${this.cred.endpoint_pid} → ${live.pid}），立即刷新凭证`);
        this.refresh("Croli 实例变化").catch(() => {});
        return;
      }
    } catch { /* 继续走普通 probe */ }
    try {
      const r = await this.probe(this.cred.baseUrl, this.cred.key);
      this.modelsJson = r.json;
      this.models = r.models;
      this.modelsAt = Date.now();
      this._failures = 0;
      this.state.upstream.ok = true;
      this.state.upstream.last_check_at = Date.now();
      this.state.upstream.latency_ms = r.latency_ms;
      this.state.upstream.last_error = "";
      this.state.upstream.models_count = r.models.length;
      this.state.upstream.models_at = this.modelsAt;
    } catch (e) {
      this._failures += 1;
      this.state.upstream.ok = false;
      this.state.upstream.last_check_at = Date.now();
      this.state.upstream.last_error = String((e && e.message) || e);
      this.log.warn("auth", `上游健康检查失败（${this._failures}）：${this.state.upstream.last_error}`);
      const status = Number(e && e.status);
      const msg = this.state.upstream.last_error || "";
      // 注意：上游 free model service 的 502/503 是服务端临时不可用，
      // 不是本地 Croli 进程死了。这里绝不能因此重启 Croli，否则会清空
      // 当前凭证，导致接下来几十秒所有请求都变成「本地网关 502」。
      const localDown = /连接 Croli 本地接口失败|fetch failed|ECONN|connect ECONN|ECONNRESET|EPIPE/i.test(msg);
      if (status === 401) {
        this.log.warn("auth", "上游返回 401，后台刷新令牌");
        this.refresh("上游 401").catch((err) => {
          this.log.error("auth", "后台刷新令牌失败：" + ((err && err.message) || err));
        });
      } else if (localDown && this.cfg.auto_recover !== false && this._failures >= (this.cfg.recover_after_failures || 2)) {
        this.log.warn("croli", `连续 ${this._failures} 次本地接口不可达，自动重启 Croli`);
        this.recover("本地接口连续不可达").catch(() => {});
      } else if (status >= 500) {
        this.log.warn("auth", "上游服务端临时错误，保留当前凭证并继续重试，不重启 Croli");
      } else if (this._failures >= 3) {
        this.log.warn("auth", "连续失败，后台刷新令牌");
        this.refresh("健康检查失败").catch((err) => {
          this.log.error("auth", "后台刷新令牌失败：" + ((err && err.message) || err));
        });
      }
    }
  }

  startHealthLoop() {
    this.stopHealthLoop();
    const every = 60000;
    this._healthTimer = setInterval(() => this.checkHealth(), every);
    if (this._healthTimer.unref) this._healthTimer.unref();
  }

  stopHealthLoop() {
    clearInterval(this._healthTimer);
    this._healthTimer = null;
  }

  get() {
    if (!this.cred) throw new Error("Croli 凭证尚未就绪");
    return this.cred;
  }

  /** 等正在进行的 Croli 恢复/取令牌完成；避免恢复期间每个请求立刻 502。 */
  async ready(timeoutMs = 90000) {
    if (this.cred) return this.cred;
    const deadline = Date.now() + Math.max(0, Number(timeoutMs) || 0);
    while (!this.cred && Date.now() < deadline) {
      if (this._refreshPromise) {
        try { await Promise.race([this._refreshPromise, sleep(500)]); } catch { /* 继续轮询 */ }
      } else {
        await sleep(200);
      }
    }
    if (!this.cred) throw new Error("Croli 凭证尚未就绪");
    return this.cred;
  }

  hasCredential() {
    return !!this.cred;
  }

  listModels() {
    return this.models.map(modelIdOf).filter(Boolean);
  }

  listChatModels() {
    const all = this.listModels();
    const chat = all.filter((id) => !NON_CHAT_RE.test(id));
    return chat.length ? chat : all;
  }

  async getModelsJson() {
    if (this.modelsJson && this.models.length) return this.modelsJson;
    if (!this.cred) throw new Error("Croli 凭证尚未就绪");
    const r = await this.probe(this.cred.baseUrl, this.cred.key);
    this.modelsJson = r.json;
    this.models = r.models;
    this.modelsAt = Date.now();
    return this.modelsJson;
  }

  stateView() {
    return {
      phase: this.state.phase,
      started_at: this.state.started_at,
      events: this.state.events,
      refreshing: this.refreshing,
      last_error: this.state.last_error,
      upstream: { ...this.state.upstream },
      credential_file: this.credFile,
      auth_file: this.authFile,
      session_file: this.sessionFile,
      start_cmd: { path: this.cfg.start_cmd, exists: fs.existsSync(this.cfg.start_cmd) },
      device_id: this.device ? this.device.deviceId : "",
    };
  }

  stop() {
    this.stopHealthLoop();
  }
}
