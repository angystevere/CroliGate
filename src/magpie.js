// ============================================================
// magpie.js — 把本网关注册成 Magpie 的自定义 OpenAI 兼容供应商
//   magpie provider add <id> url=http://127.0.0.1:7866/v1 key=… models=…
// ============================================================
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { readJson, truncate, portOpen, mask } from "./util.js";

function killTree(pid) {
  if (!pid) return;
  try {
    const child = spawn("taskkill", ["/pid", String(pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" });
    child.unref();
  } catch { /* ignore */ }
}

export class MagpieIntegration {
  constructor({ config, creds, logger }) {
    this.cfg = config.magpie;
    this.server = config.server;
    this.apiKey = config.api_key;
    this.creds = creds;
    this.log = logger;
    this.configDir = path.join(os.homedir(), ".config", "magpie");
    this.providersFile = path.join(this.configDir, "providers.json");
  }

  gatewayBaseUrl() {
    const base = String(this.cfg.public_base_url || "").trim();
    if (base) return base.replace(/\/+$/, "");
    const host = this.server.host && this.server.host !== "0.0.0.0" && this.server.host !== "::" ? this.server.host : "127.0.0.1";
    return `http://${host}:${this.server.port}/v1`;
  }

  readProvider() {
    const data = readJson(this.providersFile, null) || {};
    const list = (Array.isArray(data.providers) ? data.providers : []).filter(Boolean);
    const base = this.gatewayBaseUrl().replace(/\/+$/, "");
    // 用户可能手工把供应商改名（本机实测出现过 croli-local → croli）：
    // 先按配置 id 找，再按 chat 地址找，最后认可指向本网关 7866 的 croli。
    return list.find((p) => p.id === this.cfg.provider_id)
      || list.find((p) => String(p.chat || p.url || "").replace(/\/+$/, "") === base)
      || list.find((p) => (p.id === "croli" || p.id === "croli-local") && String(p.chat || p.url || "").includes(`:${this.server.port}`))
      || null;
  }

  readLegacyProvider() {
    const data = readJson(this.providersFile, null) || {};
    const list = (Array.isArray(data.providers) ? data.providers : []).filter(Boolean);
    // 用户把我们的 croli-local 改名为 croli 后，Magpie 会留下 was 记录。
    // 这类旧供应商可以“接管”回来，避免变成直连 Croli、绕过网关鉴权。
    return list.find((p) => Array.isArray(p.was) && p.was.includes(this.cfg.provider_id)) || null;
  }

  command() {
    const base = this.gatewayBaseUrl();
    const existing = this.readProvider() || this.readLegacyProvider();
    const id = existing ? existing.id : this.cfg.provider_id;
    const models = this.creds.listChatModels().join(",");
    const args = existing ? ["provider", "set", id] : ["provider", "add", id];
    args.push(`url=${base}`, `key=${this.apiKey}`);
    if (models) args.push(`models=${models}`);
    return [this.cfg.cli, ...args].map((x) => (String(x).includes(" ") ? `"${x}"` : x)).join(" ");
  }

  async status() {
    const provider = this.readProvider();
    const legacy = this.readLegacyProvider();
    const running = await portOpen(3425, "127.0.0.1", 700);
    const safeProvider = provider ? { ...provider, key: mask(provider.key) } : null;
    const safeLegacy = !provider && legacy ? { ...legacy, key: mask(legacy.key) } : null;
    return {
      cli: this.cfg.cli,
      cli_exists: fs.existsSync(this.cfg.cli),
      provider_id: provider ? provider.id : this.cfg.provider_id,
      configured: !!provider,
      provider: safeProvider,
      legacy_provider: safeLegacy,
      running,
      gateway_base_url: this.gatewayBaseUrl(),
      command: this.command(),
    };
  }

  runCli(args, timeoutMs = 120000) {
    const cli = this.cfg.cli;
    if (!fs.existsSync(cli)) return Promise.reject(new Error("Magpie CLI 不存在：" + cli));
    return new Promise((resolve, reject) => {
      let stdout = "";
      let stderr = "";
      let settled = false;
      let timer = null;
      const child = spawn(cli, args, {
        cwd: path.dirname(cli),
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
        env: { ...process.env, NO_COLOR: "1" },
      });
      const finish = (err, result) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (err) reject(err);
        else resolve(result);
      };
      const collect = (which) => (chunk) => {
        if (which === "out") stdout += chunk.toString("utf-8");
        else stderr += chunk.toString("utf-8");
        if (stdout.length + stderr.length > 2 * 1024 * 1024) {
          killTree(child.pid);
          finish(new Error("magpie 输出超过 2MB，已终止"));
        }
      };
      child.stdout.on("data", collect("out"));
      child.stderr.on("data", collect("err"));
      child.on("error", (e) => finish(new Error("无法启动 magpie：" + (e.message || e))));
      child.on("close", (code) => {
        const output = (stdout + "\n" + stderr).trim();
        if (code === 0) return finish(null, { code, output, stdout, stderr });
        finish(new Error(`magpie 退出码 ${code}：${truncate(output, 600)}`));
      });
      timer = setTimeout(() => {
        killTree(child.pid);
        finish(new Error(`magpie 调用超时（${Math.round(timeoutMs / 1000)} 秒）`));
      }, timeoutMs);
      if (timer.unref) timer.unref();
    });
  }

  async connect() {
    const models = this.creds.listChatModels();
    if (!models.length) throw new Error("Croli 没有可用模型，无法接入 Magpie");
    const existing = this.readProvider() || this.readLegacyProvider();
    const id = existing ? existing.id : this.cfg.provider_id;
    const base = this.gatewayBaseUrl();
    const exists = !!existing;
    const args = exists
      ? ["provider", "set", id, `url=${base}`, `key=${this.apiKey}`, `models=${models.join(",")}`]
      : ["provider", "add", id, `url=${base}`, `key=${this.apiKey}`, `models=${models.join(",")}`];
    this.log.info("magpie", `${exists ? "更新" : "添加"}供应商 ${id} → ${base}（${models.length} 个模型）`);
    const r = await this.runCli(args, 120000);
    this.log.info("magpie", "Magpie 接入完成：" + truncate(r.output.replace(/\s+/g, " "), 300));
    return { ok: true, provider_id: id, base_url: base, models, output: r.output };
  }

  async disconnect() {
    const existing = this.readProvider();
    if (!existing) return { ok: true, already: true, provider_id: this.cfg.provider_id };
    const id = existing.id;
    const r = await this.runCli(["provider", "rm", id], 60000);
    this.log.info("magpie", "已从 Magpie 移除供应商 " + id);
    return { ok: true, provider_id: id, output: r.output };
  }
}
