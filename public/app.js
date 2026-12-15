/* ============================================================
   app.js — 面板交互（无依赖）
   ============================================================ */
const $ = (id) => document.getElementById(id);
const state = {
  tab: "overview",
  days: 7,
  auto: true,
  busy: false,
  overview: null,
  usage: null,
  magpie: null,
  osview: null,
  logs: [],
};

function esc(v) {
  return String(v == null ? "" : v).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}
function num(n) {
  return new Intl.NumberFormat("zh-CN").format(Number(n) || 0);
}
function compact(n) {
  const v = Number(n) || 0;
  if (v >= 1e9) return (v / 1e9).toFixed(2) + "B";
  if (v >= 1e6) return (v / 1e6).toFixed(2) + "M";
  if (v >= 1e3) return (v / 1e3).toFixed(1) + "K";
  return String(v);
}
function pct(n) { return (Number(n) || 0).toFixed(1) + "%"; }
function dt(ts) {
  if (!ts) return "-";
  return new Date(ts).toLocaleString("zh-CN", { hour12: false });
}
function hms(ts) {
  if (!ts) return "-";
  return new Date(ts).toLocaleTimeString("zh-CN", { hour12: false });
}
function rel(ts) {
  if (!ts) return "-";
  const s = Math.max(0, Math.round((Date.now() - Number(ts)) / 1000));
  if (s < 60) return s + " 秒前";
  if (s < 3600) return Math.floor(s / 60) + " 分钟前";
  if (s < 86400) return Math.floor(s / 3600) + " 小时前";
  return Math.floor(s / 86400) + " 天前";
}
function statusBadge(ok, textOk = "成功", textFail = "失败") {
  return `<span class="badge ${ok ? "ok" : "bad"}">${ok ? textOk : textFail}</span>`;
}
function toast(msg, kind = "") {
  const el = $("toast");
  el.textContent = msg;
  el.className = "toast " + kind;
  el.hidden = false;
  clearTimeout(toast._timer);
  toast._timer = setTimeout(() => { el.hidden = true; }, 4200);
}

async function api(path, options = {}) {
  const r = await fetch(path, {
    ...options,
    headers: { "Content-Type": "application/json", ...(options.headers || {}) },
  });
  const text = await r.text();
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch { /* ignore */ }
  if (r.status === 401) {
    location.href = '/login?next=' + encodeURIComponent(location.pathname + location.search);
    throw new Error('登录已过期');
  }
  if (!r.ok) throw new Error((json && (json.error || json.message)) || text || `HTTP ${r.status}`);
  return json;
}

/* ---------------- 页签 ---------------- */
function showTab(name) {
  state.tab = name;
  document.querySelectorAll(".tab").forEach((b) => {
    const on = b.dataset.tab === name;
    b.classList.toggle("active", on);
    b.setAttribute("aria-selected", on ? "true" : "false");
  });
  document.querySelectorAll(".page").forEach((p) => p.classList.toggle("active", p.id === "page-" + name));
  loadTab(name).catch((e) => toast(e.message, "bad"));
}

async function loadTab(name) {
  if (name === "overview") return loadOverview();
  if (name === "usage") return loadUsage();
  if (name === "magpie") return loadMagpie();
  if (name === "osview") return loadOsview();
  if (name === "logs") return loadLogs();
}

/* ---------------- 概览 ---------------- */
async function loadOverview() {
  const d = await api("/panel/api/overview");
  state.overview = d;
  $("versionPill").textContent = "v" + d.version;
  $("uptimeText").textContent = "运行 " + dur(d.uptime_s);
  $("baseUrl").textContent = d.gateway.base_url;

  const ready = d.phase === "ready" && d.upstream.upstream.ok;
  const degraded = d.phase === "ready" && !d.upstream.upstream.ok;
  const dotCls = ready ? "ok" : degraded ? "warn" : "bad";
  for (const id of ["statusDot", "heroDot"]) $(id).className = "dot " + dotCls;
  $("heroTitle").textContent = ready ? "网关运行中" : degraded ? "网关运行中 · 上游异常" : "启动中 / 异常";
  $("heroSub").textContent = ready
    ? `Croli 本地接口正常 · ${num(d.upstream.upstream.models_count)} 个模型 · 已运行 ${dur(d.uptime_s)}`
    : (d.upstream.last_error || `当前阶段：${d.phase}`);

  $("upBase").textContent = d.upstream.upstream.base_url || "-";
  $("upKey").textContent = d.upstream.upstream.key_masked || "-";
  $("upModels").textContent = num(d.upstream.upstream.models_count);
  $("upCheck").textContent = d.upstream.upstream.last_check_at ? rel(d.upstream.upstream.last_check_at) : "-";

  const t = d.usage.today;
  $("kpiReq").textContent = num(t.requests);
  $("kpiReqSub").textContent = `成功 ${num(t.ok)} · 失败 ${num(t.fail)}`;
  $("kpiTok").textContent = compact(t.total_tokens);
  $("kpiTokSub").textContent = `输入 ${compact(t.prompt_tokens)} · 输出 ${compact(t.completion_tokens)}`;
  $("kpiRate").textContent = pct(t.success_rate);
  $("kpiRateSub").textContent = t.requests ? `${num(t.ok)} / ${num(t.requests)}` : "今日暂无请求";
  $("kpiMs").textContent = t.requests ? num(t.avg_ms) + " ms" : "-";
  $("kpiMsSub").textContent = t.avg_ttft_ms ? `首字 ${num(t.avg_ttft_ms)} ms` : "等待请求";
  $("kpiCache").textContent = pct(t.cache_rate);
  $("kpiCacheSub").textContent = `缓存 ${compact(t.cached_tokens)} tokens`;
  $("kpiAll").textContent = num(d.usage.total.requests);
  $("kpiAllSub").textContent = `累计 ${compact(d.usage.total.total_tokens)} tokens`;

  renderStartup(d.startup_events || []);
  renderRuntime(d);

  const recent = d.recent || [];
  $("recentMeta").textContent = recent.length ? `最近 ${recent.length} 条` : "暂无调用";
  $("recentBody").innerHTML = recent.length ? recent.map((e) => `
    <tr>
      <td>${esc(dt(e.at))}</td>
      <td class="model" title="${esc(e.model)}">${esc(e.model)}</td>
      <td>${statusBadge(e.ok)}</td>
      <td class="num">${num(e.prompt_tokens)}</td>
      <td class="num">${num(e.completion_tokens)}</td>
      <td class="num">${num(e.cached_tokens)}</td>
      <td class="num">${num(e.ms)} ms</td>
      <td class="muted">${esc(e.client || "-")}</td>
    </tr>`).join("") : `<tr><td colspan="8" class="empty">还没有请求。把 Magpie 或任意 OpenAI 客户端指向 <code>${esc(d.gateway.base_url)}</code> 即可。</td></tr>`;
}

function dur(sec) {
  const s = Math.max(0, Math.floor(Number(sec) || 0));
  if (s < 60) return s + " 秒";
  if (s < 3600) return Math.floor(s / 60) + " 分 " + (s % 60) + " 秒";
  if (s < 86400) return Math.floor(s / 3600) + " 小时 " + Math.floor((s % 3600) / 60) + " 分";
  return Math.floor(s / 86400) + " 天 " + Math.floor((s % 86400) / 3600) + " 小时";
}

function renderStartup(events) {
  const box = $("startupTimeline");
  if (!events.length) { box.innerHTML = `<div class="muted pad">暂无启动记录</div>`; return; }
  const items = events.slice().reverse().slice(0, 12);
  box.innerHTML = items.map((e) => `
    <div class="tl-item">
      <span class="tl-dot ${e.ok ? "" : "bad"}"></span>
      <div class="tl-main">
        <div class="tl-stage">${esc(e.stage)}</div>
        <div class="tl-detail">${esc(e.detail || "")}</div>
      </div>
      <span class="tl-time">${esc(hms(e.at))}</span>
    </div>`).join("");
}

function renderRuntime(d) {
  const up = d.upstream;
  const rows = [
    ["网关版本", `v${esc(d.version)}`],
    ["监听地址", `${esc(d.gateway.host)}:${esc(d.gateway.port)}`],
    ["启动阶段", `<span class="badge ${d.phase === "ready" ? "ok" : "warn"}">${esc(d.phase)}</span>`],
    ["凭证来源", esc(up.upstream.source || "-")],
    ["凭证时间", esc(dt(up.upstream.obtained_at))],
    ["上游延迟", up.upstream.latency_ms ? num(up.upstream.latency_ms) + " ms" : "-"],
    ["上游检测", esc(dt(up.upstream.last_check_at))],
    ["Magpie", d.magpie && d.magpie.configured ? `<span class="status-ok">已接入 ${esc(d.magpie.provider_id)}</span>` : `<span class="muted">未接入</span>`],
    ["Croli 观察", d.osview && d.osview.ok ? `<span class="status-ok">内嵌模块就绪</span>` : `<span class="status-warn">_osview 目录不可用</span>`],
    ["用量文件", esc(d.usage.persist.file || "-")],
    ["数据保留", `${esc(d.config.usage.retain_days)} 天`],
  ];
  $("runtimeInfo").innerHTML = rows.map(([k, v]) => `<div class="field"><span>${esc(k)}</span><div>${v}</div></div>`).join("");
}

/* ---------------- 用量 ---------------- */
async function loadUsage() {
  state.days = Number($("usageDays").value) || 7;
  const d = await api(`/panel/api/usage?days=${state.days}`);
  state.usage = d;
  const w = d.window;
  $("uReq").textContent = num(w.requests);
  $("uReqSub").textContent = `成功 ${num(w.ok)} · 失败 ${num(w.fail)} · 成功率 ${pct(w.success_rate)}`;
  $("uIn").textContent = compact(w.prompt_tokens);
  $("uInSub").textContent = `缓存 ${compact(w.cached_tokens)} · ${pct(w.cache_rate)}`;
  $("uOut").textContent = compact(w.completion_tokens);
  $("uOutSub").textContent = `推理 ${compact(w.reasoning_tokens)} tokens`;
  $("uCache").textContent = pct(w.cache_rate);
  $("uCacheSub").textContent = `缓存命中 ${compact(w.cached_tokens)}`;
  $("uMs").textContent = w.requests ? num(w.avg_ms) + " ms" : "-";
  $("uMsSub").textContent = `累计 ${compact(w.ms_total / 1000)} 秒`;
  $("uTtft").textContent = w.avg_ttft_ms ? num(w.avg_ttft_ms) + " ms" : "-";
  $("uTtftSub").textContent = w.ttft_count ? `${num(w.ttft_count)} 次流式请求` : "暂无流式样本";

  renderChart(d.days || []);
  $("usageDaysBody").innerHTML = (d.days || []).map((x) => `
    <tr>
      <td>${esc(x.day)}</td>
      <td class="num">${num(x.requests)}</td>
      <td class="num">${num(x.ok)}</td>
      <td class="num">${num(x.fail)}</td>
      <td class="num">${num(x.prompt_tokens)}</td>
      <td class="num">${num(x.completion_tokens)}</td>
      <td class="num">${num(x.cached_tokens)}</td>
      <td class="num">${pct(x.cache_rate)}</td>
      <td class="num">${x.requests ? num(x.avg_ms) + " ms" : "-"}</td>
    </tr>`).join("");

  const totalReq = w.requests || 1;
  $("usageModelsBody").innerHTML = (d.models || []).length ? d.models.map((m) => `
    <tr>
      <td class="model" title="${esc(m.model)}">${esc(m.model)}</td>
      <td class="num">${num(m.requests)}</td>
      <td class="num">${num(m.prompt_tokens)}</td>
      <td class="num">${num(m.completion_tokens)}</td>
      <td class="num">${num(m.cached_tokens)}</td>
      <td class="num">${pct(m.cache_rate)}</td>
      <td class="num">${m.requests ? num(m.avg_ms) + " ms" : "-"}</td>
      <td class="num">${pct((m.requests / totalReq) * 100)}</td>
    </tr>`).join("") : `<tr><td colspan="8" class="empty">该窗口暂无数据</td></tr>`;

  const srcLabel = { upstream: "上游", estimated: "估算", none: "-" };
  $("usageRecentBody").innerHTML = (d.recent || []).length ? d.recent.map((e) => `
    <tr>
      <td>${esc(dt(e.at))}</td>
      <td class="model" title="${esc(e.model)}">${esc(e.model)}</td>
      <td>${statusBadge(e.ok)}</td>
      <td class="num">${num(e.prompt_tokens)}</td>
      <td class="num">${num(e.completion_tokens)}</td>
      <td class="num">${num(e.cached_tokens)}</td>
      <td class="num">${num(e.ms)} ms</td>
      <td class="num">${e.ttft_ms ? num(e.ttft_ms) + " ms" : "-"}</td>
      <td class="muted">${esc(e.client || "-")}</td>
      <td class="muted">${esc(srcLabel[e.usage_source] || e.usage_source || "-")}</td>
    </tr>`).join("") : `<tr><td colspan="10" class="empty">该窗口暂无请求</td></tr>`;
}

function renderChart(days) {
  const box = $("dayChart");
  const list = days.slice(-30);
  const max = Math.max(1, ...list.map((d) => d.requests));
  const total = list.reduce((a, d) => a + d.requests, 0);
  $("chartMeta").textContent = `最近 ${list.length} 天 · ${num(total)} 次请求`;
  box.innerHTML = list.map((d) => {
    const h = Math.max(2, Math.round((d.requests / max) * 100));
    const label = d.day.slice(5);
    return `<div class="bar" title="${esc(d.day)}：${num(d.requests)} 次 / ${num(d.total_tokens)} tokens">
      <span class="bar-val">${d.requests ? num(d.requests) : ""}</span>
      <div class="bar-in" style="height:${h}%"></div>
      <span class="bar-label">${esc(label)}</span>
    </div>`;
  }).join("");
}

/* ---------------- Magpie ---------------- */
async function loadMagpie() {
  if (!state.overview) await loadOverview();
  const s = await api("/panel/api/magpie/status");
  state.magpie = s;
  $("magpieBadge").textContent = s.configured
    ? (s.running ? "已接入" : "已配置 · Magpie 未运行")
    : (s.legacy_provider ? "待接管 · 旧 croli 直连" : (s.cli_exists ? "未接入" : "缺少 magpie CLI"));
  $("magpieBadge").className = "badge " + (s.configured ? (s.running ? "ok" : "warn") : (s.legacy_provider ? "warn" : (s.cli_exists ? "warn" : "bad")));
  const shownId = s.configured ? s.provider_id : (s.legacy_provider ? s.legacy_provider.id : s.provider_id);
  $("magpieProviderId").textContent = shownId;
  $("magpieIdInline").textContent = shownId;
  $("magpieBase").textContent = s.gateway_base_url;
  $("magpieKey").textContent = state.overview ? state.overview.config.api_key_masked : "-";
  $("magpieCommand").textContent = s.command || "-";

  const provider = s.provider || s.legacy_provider || {};
  const models = Array.isArray(provider.models) && provider.models.length
    ? provider.models
    : (state.overview && state.overview.recent ? [] : []);
  const fallbackModels = state.overview && state.overview.models ? state.overview.models : [];
  const chips = models.length ? models : fallbackModels.map((m) => (typeof m === "string" ? m : m.id)).filter(Boolean);
  $("magpieModels").innerHTML = chips.length ? chips.map((m) => `<span class="chip">${esc(m)}</span>`).join("") : `<span class="muted">暂无模型</span>`;

  const all = fallbackModels;
  $("magpieModelMeta").textContent = all.length ? `${all.length} 个` : "-";
  $("magpieModelTable").innerHTML = all.length ? all.map((m) => {
    const id = typeof m === "string" ? m : m.id;
    const types = m && Array.isArray(m.supported_endpoint_types) ? m.supported_endpoint_types.join(" / ") : "-";
    return `<tr><td class="model"><code>${esc(id)}</code></td><td>${esc(types)}</td><td class="num">-</td><td class="num">-</td></tr>`;
  }).join("") : `<tr><td colspan="4" class="empty">上游没有返回模型目录</td></tr>`;
}

/* ---------------- Croli 观察 ---------------- */
async function loadOsview() {
  const s = await api("/panel/api/osview/status");
  state.osview = s;
  $("osviewBadge").textContent = s.ok ? "观察模块就绪" : "观察模块不可用";
  $("osviewBadge").className = "badge " + (s.ok ? "ok" : "warn");
}

/* ---------------- 日志 ---------------- */
async function loadLogs() {
  const ch = $("logChannel").value;
  const lv = $("logLevel").value;
  const q = new URLSearchParams({ limit: "600" });
  if (ch) q.set("channel", ch);
  if (lv) q.set("level", lv);
  const d = await api("/panel/api/logs?" + q.toString());
  const box = $("logList");
  $("logMeta").textContent = `${d.entries.length} 行`;
  const options = [`<option value="">全部频道</option>`].concat(d.channels.map((c) => `<option value="${esc(c)}"${c === ch ? " selected" : ""}>${esc(c)}</option>`));
  $("logChannel").innerHTML = options.join("");
  box.innerHTML = d.entries.length ? d.entries.map((e) => {
    const t = new Date(e.at);
    const time = t.toLocaleTimeString("zh-CN", { hour12: false });
    return `<div class="logline ${esc(e.level)}"><span class="lt">${esc(time)}</span><span class="lc ${esc(e.ch)}">${esc(e.ch)}</span><span class="lm">${esc(e.text)}</span></div>`;
  }).join("") : `<div class="muted pad">暂无日志</div>`;
  if ($("logFollow").checked) box.scrollTop = box.scrollHeight;
}

/* ---------------- 动作 ---------------- */
async function action(btn, fn) {
  if (state.busy) return;
  state.busy = true;
  const old = btn.textContent;
  btn.disabled = true;
  btn.textContent = "处理中…";
  try { await fn(); }
  catch (e) { toast(e.message, "bad"); }
  finally {
    state.busy = false;
    btn.disabled = false;
    btn.textContent = old;
  }
}

async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    toast("已复制", "ok");
  } catch {
    const ta = document.createElement("textarea");
    ta.value = text;
    document.body.appendChild(ta);
    ta.select();
    document.execCommand("copy");
    ta.remove();
    toast("已复制", "ok");
  }
}

async function refreshActive() {
  if (state.busy) return;
  try { await loadTab(state.tab); } catch (e) { /* 自动刷新失败不打扰 */ }
}

/* ---------------- 初始化 ---------------- */
function init() {
  const theme = localStorage.getItem("croli-theme") || "dark";
  document.documentElement.dataset.theme = theme;
  $("themeBtn").onclick = () => {
    const next = document.documentElement.dataset.theme === "dark" ? "light" : "dark";
    document.documentElement.dataset.theme = next;
    localStorage.setItem("croli-theme", next);
  };

  document.querySelectorAll(".tab").forEach((b) => b.addEventListener("click", () => showTab(b.dataset.tab)));

  $("autoRefresh").onchange = (e) => { state.auto = e.target.checked; };
  $("logoutBtn").onclick = async () => {
    try { await api("/panel/api/logout", { method: "POST", body: "{}" }); } catch { /* ignore */ }
    location.href = "/login";
  };

  $("btnRefreshToken").onclick = () => action($("btnRefreshToken"), async () => {
    toast("正在刷新 Croli 免费池令牌…");
    const r = await api("/panel/api/upstream/refresh", { method: "POST", body: "{}" });
    toast("令牌已刷新：" + r.base_url, "ok");
    await loadOverview();
    await loadMagpie();
  });
  $("btnRestartCroli").onclick = () => {
    if (!confirm("确定重启 Croli？正在进行的请求会被中断，约 15-30 秒后恢复。")) return;
    action($("btnRestartCroli"), async () => {
      toast("正在重启 Croli，请等待…");
      const r = await api("/panel/api/croli/restart", { method: "POST", body: "{}" });
      toast(r.ok ? "Croli 已重启" : ("重启失败：" + (r.error || "未知")), r.ok ? "ok" : "bad");
      await loadOverview();
    });
  };
  $("btnCheckUpstream").onclick = () => action($("btnCheckUpstream"), async () => {
    const r = await api("/panel/api/upstream/check", { method: "POST", body: "{}" });
    toast(r.state.upstream.ok ? "上游连接正常" : "上游异常：" + (r.state.upstream.last_error || "未知"), r.state.upstream.ok ? "ok" : "bad");
    await loadOverview();
  });
  $("btnCopyKey").onclick = async () => {
    try {
      const r = await api("/panel/api/key");
      await copyText(r.api_key);
    } catch (e) { toast(e.message, "bad"); }
  };

  $("usageDays").onchange = () => loadUsage().catch((e) => toast(e.message, "bad"));
  $("btnReloadUsage").onclick = () => loadUsage().catch((e) => toast(e.message, "bad"));
  $("btnExportJson").onclick = (e) => { e.preventDefault(); window.location.href = "/panel/api/usage/export?format=json"; };
  $("btnExportCsv").onclick = (e) => { e.preventDefault(); window.location.href = "/panel/api/usage/export?format=csv"; };

  $("btnMagpieConnect").onclick = () => action($("btnMagpieConnect"), async () => {
    const r = await api("/panel/api/magpie/connect", { method: "POST", body: "{}" });
    toast(`已接入 Magpie：${r.provider_id}（${r.models.length} 个模型）`, "ok");
    await loadOverview();
    await loadMagpie();
  });
  $("btnMagpieDisconnect").onclick = () => {
    if (!confirm("确定从 Magpie 移除本网关供应商？")) return;
    action($("btnMagpieDisconnect"), async () => {
      await api("/panel/api/magpie/disconnect", { method: "POST", body: "{}" });
      toast("已从 Magpie 移除", "ok");
      await loadOverview();
      await loadMagpie();
    });
  };
  $("btnCopyMagpieCmd").onclick = () => copyText($("magpieCommand").textContent || "");

  $("btnReloadOsview").onclick = () => {
    $("osviewFrame").src = "/osview/?t=" + Date.now();
    loadOsview().catch((e) => toast(e.message, "bad"));
  };
  $("btnStartCroli").onclick = () => action($("btnStartCroli"), async () => {
    toast("正在执行 start-all.cmd，可能需要 10-30 秒…");
    await api("/panel/api/croli/start", { method: "POST", body: "{}" });
    toast("Croli 启动脚本已执行", "ok");
    $("osviewFrame").src = "/osview/?t=" + Date.now();
    await loadOsview();
  });

  $("btnReloadLogs").onclick = () => loadLogs().catch((e) => toast(e.message, "bad"));
  $("logChannel").onchange = () => loadLogs().catch((e) => toast(e.message, "bad"));
  $("logLevel").onchange = () => loadLogs().catch((e) => toast(e.message, "bad"));

  showTab("overview");
  setInterval(() => {
    if (!state.auto) return;
    if (document.hidden) return;
    if (state.tab === "osview") return; // iframe 自带 2 秒刷新，别整页重载
    refreshActive();
  }, 5000);
}

init();
