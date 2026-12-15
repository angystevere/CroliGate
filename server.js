// ============================================================
// server.js — CroliGate 管理网关入口
//   启动顺序：start-all.cmd → 获取 Croli 令牌/baseUrl → 启动管理网关
//   OpenAI 兼容：GET /v1/models、POST /v1/chat/completions、GET /healthz
//   面板：GET /（/panel/api/* 仅本机）
// ============================================================
import http from "node:http";
import path from "node:path";
import crypto from "node:crypto";
import { loadConfig, ROOT_DIR } from "./src/config.js";
import { Logger } from "./src/logger.js";
import { UsageTracker } from "./src/usage.js";
import { CroliManager } from "./src/croli.js";
import { createProxy } from "./src/proxy.js";
import { MagpieIntegration } from "./src/magpie.js";
import { createPanel } from "./src/panel.js";
import { PanelAuth } from "./src/panel-auth.js";
import { createOsview } from "./src/osview.js";
import { readJson, sendJson, sendText, hostCheck, clientIp, mask } from "./src/util.js";

const VERSION = (readJson(path.join(ROOT_DIR, "package.json"), {}) || {}).version || "1.0.0";
const STARTED_AT = Date.now();

const config = loadConfig();
const logger = new Logger({ dir: path.join(ROOT_DIR, "data", "logs"), level: "info" });
logger.setSecrets([config.api_key]);
const usage = new UsageTracker(path.join(ROOT_DIR, "data"), {
  retainDays: config.usage.retain_days,
  recent: config.usage.recent,
});
const creds = new CroliManager({ config, logger, dataDir: path.join(ROOT_DIR, "data") });
const magpie = new MagpieIntegration({ config, creds, logger });
const auth = new PanelAuth({ config, logger });
const osview = createOsview({ config, auth, logger });
const proxy = createProxy({ config, creds, usage, logger });
const panel = createPanel({
  config, creds, usage, magpie, logger,
  version: VERSION,
  startedAt: STARTED_AT,
  gateway: { host: config.server.host, port: config.server.port },
  auth, osview,
});

let server = null;

function requestFramingIssue(req) {
  const te = String(req.headers["transfer-encoding"] || "").toLowerCase().trim();
  const cl = req.headers["content-length"];
  if (te && cl) return { status: 400, code: "te_and_length", message: "Transfer-Encoding 与 Content-Length 不能同时出现" };
  if (te && te !== "chunked") return { status: 400, code: "bad_transfer_encoding", message: "只支持 chunked Transfer-Encoding" };
  const ce = String(req.headers["content-encoding"] || "").toLowerCase().trim();
  if (ce && ce !== "identity") return { status: 415, code: "encoded_body", message: "网关不解压请求体，请使用 identity 编码" };
  return null;
}

function listenPort() {
  try {
    const a = server && server.address();
    if (a && a.port) return a.port;
  } catch { /* ignore */ }
  return config.server.port;
}

async function handler(req, res) {
  const t0 = Date.now();
  const rid = crypto.randomUUID();
  res.__rid = rid;
  try { res.setHeader("x-request-id", rid); } catch { /* ignore */ }

  let url;
  try { url = new URL(req.url, "http://" + (req.headers.host || "localhost")); }
  catch {
    sendText(res, 400, "bad url");
    return;
  }

  res.on("finish", () => {
    const status = res.statusCode || 0;
    if (url.pathname === "/healthz" && status === 200) return;
    let ip = "";
    try { ip = clientIp(req); } catch { /* ignore */ }
    logger.info("http", `${req.method || "GET"} ${url.pathname}${url.search || ""} ${status} ${Date.now() - t0}ms ip=${ip} rid=${rid}`);
  });

  const hc = hostCheck(req.headers.host, { port: listenPort(), allowHosts: config.server.allowed_hosts });
  if (!hc.ok) {
    logger.warn("security", `拒绝请求（Host 校验）：${hc.reason} · ${req.method} ${url.pathname}`);
    sendJson(res, 403, { ok: false, error: "Host 不合法：" + hc.reason });
    return;
  }
  const framing = requestFramingIssue(req);
  if (framing) {
    sendJson(res, framing.status, { ok: false, error: framing.message, code: framing.code });
    try { req.resume(); } catch { /* ignore */ }
    return;
  }

  try {
    if (url.pathname === "/healthz") {
      const st = creds.stateView();
      sendJson(res, 200, {
        ok: st.phase === "ready",
        service: "croligate",
        version: VERSION,
        phase: st.phase,
        uptime_s: Math.round((Date.now() - STARTED_AT) / 1000),
        upstream: {
          ok: st.upstream.ok,
          latency_ms: st.upstream.latency_ms,
          models: st.upstream.models_count,
          last_check_at: st.upstream.last_check_at,
        },
        usage_today: { requests: usage.today().requests, total_tokens: usage.today().total_tokens },
        time: new Date().toISOString(),
      });
      return;
    }
    if (await proxy.handle(req, res, url)) return;
    if (await osview.handle(req, res, url)) return;
    if (await panel.handle(req, res, url)) return;
    sendJson(res, 404, { ok: false, error: `not found: ${req.method} ${url.pathname}` });
  } catch (e) {
    logger.error("sys", `未捕获异常 ${req.method} ${url.pathname}：${(e && e.stack) || e}`);
    if (!res.headersSent) sendJson(res, 500, { ok: false, error: "internal error" });
    else try { res.end(); } catch { /* ignore */ }
  }
}

function shutdown(sig) {
  logger.info("sys", `收到 ${sig}，正在退出…`);
  creds.stop();
  try { usage.flush(); } catch { /* ignore */ }
  if (server) {
    try { server.close(); } catch { /* ignore */ }
  }
  setTimeout(() => process.exit(0), 300);
}

process.on("SIGINT", () => shutdown("SIGINT"));
process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGHUP", () => shutdown("SIGHUP"));
process.on("unhandledRejection", (e) => logger.error("sys", "unhandledRejection：" + ((e && e.stack) || e)));
process.on("uncaughtException", (e) => {
  logger.error("sys", "uncaughtException：" + ((e && e.stack) || e));
});

async function startHttpServer() {
  const port = config.server.port;
  const host = config.server.host;
  server = http.createServer(handler);
  server.headersTimeout = 60000;
  server.requestTimeout = Math.max(60000, Number(config.server.request_timeout_ms) || 600000);
  server.keepAliveTimeout = 65000;

  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => {
      server.off("error", reject);
      resolve();
    });
  });
  logger.info("sys", `管理网关已启动：http://${host === "0.0.0.0" ? "127.0.0.1" : host}:${port}/`);
  logger.info("sys", `OpenAI 兼容地址：http://127.0.0.1:${port}/v1`);
  logger.info("sys", `网关鉴权 Key ${mask(config.api_key)} 与 Croli 上游令牌独立`);
  logger.info("sys", `面板登录密码在 config.json 的 panel.password（也可用上面的网关 API Key 登录）`);
  logger.info("sys", `Croli 观察：http://127.0.0.1:${port}/osview/（内嵌模块，无需 8902）`);
  const st = creds.stateView();
  if (st.upstream && st.upstream.base_url) {
    logger.info("sys", `上游：${st.upstream.base_url}（${creds.listModels().length} 个模型）`);
  } else {
    logger.warn("sys", "上游凭证尚未就绪：网关先以降级模式提供面板，后台会继续尝试获取 Croli 令牌");
  }

  if (config.magpie.auto_connect && creds.hasCredential()) {
    magpie.connect().catch((e) => logger.warn("magpie", "自动接入 Magpie 失败：" + ((e && e.message) || e)));
  }
}

async function main() {
  logger.info("sys", `croligate v${VERSION} 启动中… Node ${process.version} / ${process.platform}`);
  logger.info("sys", `配置文件 ${path.join(ROOT_DIR, "config.json")}`);
  logger.info("sys", `启动脚本 ${config.croli.start_cmd}`);

  // 先监听管理面板，再启动 Croli/取令牌。取令牌失败或很慢时，
  // 用户仍能打开面板看状态，而不是 start.cmd 看起来“完全没起来”。
  await startHttpServer();

  let firstStartError = null;
  try {
    await creds.start();
  } catch (e) {
    firstStartError = e;
    logger.error("sys", "启动取令牌失败：" + ((e && e.message) || e));
    logger.warn("sys", "网关保持降级运行，面板仍可打开；后台会继续重试 Croli 令牌");
  }

  if (firstStartError) {
    let retrying = false;
    const timer = setInterval(async () => {
      if (retrying || creds.hasCredential()) return;
      retrying = true;
      logger.info("sys", "降级模式后台重试获取 Croli 令牌…");
      try {
        await creds.start();
        if (creds.hasCredential()) {
          logger.info("sys", "降级模式恢复成功，上游凭证已就绪");
          clearInterval(timer);
        }
      } catch (e) {
        logger.warn("sys", "后台重试仍未成功：" + ((e && e.message) || e));
      } finally {
        retrying = false;
      }
    }, 60000);
    if (timer.unref) timer.unref();
  }
}

main().catch((e) => {
  logger.error("sys", "启动异常：" + ((e && e.stack) || e));
  process.exit(1);
});
