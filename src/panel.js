// ============================================================
// panel.js — 管理面板静态页与 /panel/api/*
// ============================================================
import fs from "node:fs";
import path from "node:path";
import { ROOT_DIR, readBody, sendJson, sendText } from "./util.js";
import { viewBucket } from "./usage.js";

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
};

function csvCell(v) {
  const s = String(v == null ? "" : v);
  return /[",\n\r]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
}

export function createPanel({ config, creds, usage, magpie, logger, version, startedAt, gateway, auth, osview }) {
  const publicDir = path.join(ROOT_DIR, "public");

  function staticFile(res, file) {
    const full = path.resolve(publicDir, "." + file);
    if (!full.startsWith(path.resolve(publicDir) + path.sep)) return false;
    let data;
    try { data = fs.readFileSync(full); } catch { return false; }
    const ext = path.extname(full).toLowerCase();
    res.writeHead(200, {
      "Content-Type": MIME[ext] || "application/octet-stream",
      "Content-Length": data.length,
      "Cache-Control": ext === ".html" ? "no-cache" : "no-cache",
    });
    res.end(data);
    return true;
  }

  async function overview() {
    const st = creds.stateView();
    return {
      ok: true,
      service: "croligate",
      version,
      started_at: startedAt,
      uptime_s: Math.round((Date.now() - startedAt) / 1000),
      phase: st.phase,
      gateway: {
        host: config.server.host,
        port: config.server.port,
        base_url: `http://127.0.0.1:${config.server.port}/v1`,
      },
      upstream: st,
      usage: {
        today: usage.today(),
        total: viewBucket(usage.totals),
        persist: usage.status(),
      },
      recent: usage.recent.slice(-14).reverse(),
      models: (creds.modelsJson && Array.isArray(creds.modelsJson.data)) ? creds.modelsJson.data : creds.models,
      magpie: await magpie.status(),
      osview: await osview.status(),
      config: {
        api_key_masked: config.api_key.slice(0, 12) + "…" + config.api_key.slice(-4),
        croli: {
          start_cmd: config.croli.start_cmd,
          data_dir: config.croli.data_dir,
        },
        magpie: {
          provider_id: config.magpie.provider_id,
          auto_connect: !!config.magpie.auto_connect,
        },
        usage: { retain_days: config.usage.retain_days, recent: config.usage.recent },
      },
      startup_events: st.events,
    };
  }

  function usagePayload(days) {
    const snap = usage.snapshot(days);
    return {
      ok: true,
      ...snap,
      today: usage.today(),
      persist: usage.status(),
    };
  }

  function exportJson() {
    const byDay = Object.entries(usage.byDay)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([day, b]) => ({ day, ...viewBucket(b) }));
    const byModel = Object.entries(usage.byModel)
      .map(([model, b]) => ({ model, ...viewBucket(b) }))
      .sort((a, b) => b.requests - a.requests);
    return {
      version: 1,
      exported_at: new Date().toISOString(),
      totals: viewBucket(usage.totals),
      by_day: byDay,
      by_model: byModel,
      recent: usage.recent,
    };
  }

  function exportCsv() {
    const head = ["time", "model", "upstream_model", "status", "ok", "stream", "prompt_tokens", "completion_tokens", "total_tokens", "cached_tokens", "reasoning_tokens", "ms", "ttft_ms", "client", "usage_source", "rid", "error"];
    const rows = usage.recent.map((e) => [
      new Date(e.at).toISOString(), e.model, e.upstream_model, e.status, e.ok ? 1 : 0, e.stream ? 1 : 0,
      e.prompt_tokens, e.completion_tokens, e.total_tokens, e.cached_tokens, e.reasoning_tokens,
      e.ms, e.ttft_ms, e.client, e.usage_source, e.rid, e.error,
    ]);
    return [head, ...rows].map((r) => r.map(csvCell).join(",")).join("\r\n");
  }

  async function handleApi(req, res, url) {
    const p = url.pathname;
    if (p === "/panel/api/logout" && req.method === "POST") {
      sendJson(res, 200, { ok: true }, { "Set-Cookie": auth.clearCookie() });
      return true;
    }
    if (p === "/panel/api/overview" && req.method === "GET") {
      sendJson(res, 200, await overview());
      return true;
    }
    if (p === "/panel/api/usage" && req.method === "GET") {
      const days = Math.max(1, Math.min(90, Number(url.searchParams.get("days")) || 7));
      sendJson(res, 200, usagePayload(days));
      return true;
    }
    if (p === "/panel/api/logs" && req.method === "GET") {
      const limit = Math.max(1, Math.min(2000, Number(url.searchParams.get("limit")) || 300));
      const channel = String(url.searchParams.get("channel") || "");
      const level = String(url.searchParams.get("level") || "");
      sendJson(res, 200, { ok: true, entries: logger.tail({ limit, channel, level }), channels: logger.channels() });
      return true;
    }
    if (p === "/panel/api/config" && req.method === "GET") {
      sendJson(res, 200, {
        ok: true,
        config: {
          server: { host: config.server.host, port: config.server.port },
          croli: config.croli,
          magpie: config.magpie,
          usage: config.usage,
        },
        api_key_masked: config.api_key.slice(0, 12) + "…" + config.api_key.slice(-4),
      });
      return true;
    }
    if (p === "/panel/api/key" && req.method === "GET") {
      sendJson(res, 200, { ok: true, api_key: config.api_key });
      return true;
    }
    if (p === "/panel/api/upstream/refresh" && req.method === "POST") {
      try {
        await readBody(req, 8192);
        const cred = await creds.refresh("面板手动刷新");
        sendJson(res, 200, { ok: true, state: creds.stateView(), base_url: cred.baseUrl });
      } catch (e) {
        sendJson(res, 500, { ok: false, error: String((e && e.message) || e) });
      }
      return true;
    }
    if (p === "/panel/api/upstream/check" && req.method === "POST") {
      await readBody(req, 8192).catch(() => "");
      await creds.checkHealth();
      sendJson(res, 200, { ok: true, state: creds.stateView() });
      return true;
    }
    if (p === "/panel/api/magpie/status" && req.method === "GET") {
      sendJson(res, 200, { ok: true, ...(await magpie.status()) });
      return true;
    }
    if (p === "/panel/api/magpie/connect" && req.method === "POST") {
      try {
        await readBody(req, 8192);
        const r = await magpie.connect();
        sendJson(res, 200, { ok: true, ...r, status: await magpie.status() });
      } catch (e) {
        sendJson(res, 500, { ok: false, error: String((e && e.message) || e) });
      }
      return true;
    }
    if (p === "/panel/api/magpie/disconnect" && req.method === "POST") {
      try {
        await readBody(req, 8192);
        const r = await magpie.disconnect();
        sendJson(res, 200, { ok: true, ...r, status: await magpie.status() });
      } catch (e) {
        sendJson(res, 500, { ok: false, error: String((e && e.message) || e) });
      }
      return true;
    }
    if (p === "/panel/api/croli/start" && req.method === "POST") {
      try {
        await readBody(req, 8192);
        await creds.ensureCroliStarted();
        sendJson(res, 200, { ok: true, state: creds.stateView(), osview: await osview.status() });
      } catch (e) {
        sendJson(res, 500, { ok: false, error: String((e && e.message) || e) });
      }
      return true;
    }
    if (p === "/panel/api/croli/restart" && req.method === "POST") {
      try {
        await readBody(req, 8192);
        const r = await creds.recover("面板手动重启");
        sendJson(res, r.ok ? 200 : 500, { ...r, state: creds.stateView() });
      } catch (e) {
        sendJson(res, 500, { ok: false, error: String((e && e.message) || e) });
      }
      return true;
    }
    if (p === "/panel/api/osview/status" && req.method === "GET") {
      sendJson(res, 200, { ok: true, ...(await osview.status()) });
      return true;
    }
    if (p === "/panel/api/usage/export" && req.method === "GET") {
      const format = String(url.searchParams.get("format") || "json").toLowerCase();
      const stamp = new Date().toISOString().slice(0, 10).replace(/-/g, "");
      if (format === "csv") {
        sendText(res, 200, exportCsv(), {
          "Content-Type": "text/csv; charset=utf-8",
          "Content-Disposition": `attachment; filename="croli-usage-${stamp}.csv"`,
        });
      } else {
        sendJson(res, 200, exportJson(), {
          "Content-Disposition": `attachment; filename="croli-usage-${stamp}.json"`,
        });
      }
      return true;
    }
    sendJson(res, 404, { ok: false, error: "unknown panel api: " + p });
    return true;
  }

  async function login(req, res) {
    if (req.method !== "POST") { sendJson(res, 405, { ok: false, error: "method not allowed" }); return; }
    if (auth.rateLimited(req)) {
      sendJson(res, 429, { ok: false, error: "登录尝试过多，请 5 分钟后再试" });
      return;
    }
    let body;
    try { body = JSON.parse(await readBody(req, 4096)); }
    catch { sendJson(res, 400, { ok: false, error: "请求体必须是 JSON" }); return; }
    if (!auth.checkPassword(body && body.password)) {
      auth.noteFailure(req);
      sendJson(res, 401, { ok: false, error: "密码不正确" });
      return;
    }
    auth.noteSuccess(req);
    const { token, maxAge } = auth.issue();
    sendJson(res, 200, { ok: true }, { "Set-Cookie": auth.cookieHeader(token, maxAge) });
  }

  async function handle(req, res, url) {
    // 登录页与登录接口是唯一的匿名入口
    if (url.pathname === "/login" || url.pathname === "/login.html") {
      if (!staticFile(res, "/login.html")) sendText(res, 404, "login page not found");
      return true;
    }
    if (url.pathname === "/panel/api/login") {
      await login(req, res);
      return true;
    }
    if (url.pathname === "/panel/api/session" && req.method === "GET") {
      sendJson(res, 200, { ok: true, authenticated: auth.isAuthed(req) });
      return true;
    }
    if (url.pathname === "/favicon.ico") {
      res.writeHead(204);
      res.end();
      return true;
    }
    if (!auth.isAuthed(req)) {
      if (url.pathname.startsWith("/panel/api/")) {
        sendJson(res, 401, { ok: false, error: "请先登录管理面板", code: "unauthorized" });
      } else if (req.method === "GET") {
        res.writeHead(302, { Location: "/login?next=" + encodeURIComponent(url.pathname + (url.search || "")) });
        res.end();
      } else {
        sendText(res, 401, "unauthorized");
      }
      return true;
    }
    if (url.pathname === "/" || url.pathname === "/index.html") {
      if (!staticFile(res, "/index.html")) sendText(res, 404, "panel not found");
      return true;
    }
    if (url.pathname === "/panel/app.css" || url.pathname === "/panel/app.js" || (url.pathname.startsWith("/panel/") && !url.pathname.startsWith("/panel/api/"))) {
      if (staticFile(res, url.pathname.replace(/^\/panel/, ""))) return true;
      sendText(res, 404, "not found");
      return true;
    }
    if (url.pathname.startsWith("/panel/api/")) {
      return await handleApi(req, res, url);
    }
    return false;
  }

  return { handle, overview, usagePayload };
}
