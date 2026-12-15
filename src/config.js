// ============================================================
// config.js — config.json 装载 / 首次生成 / 取值收口
// ============================================================
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import crypto from "node:crypto";
import { ROOT_DIR, readJson, writeJsonAtomic, deepMerge, clampInt, randomApiKey, ensureDir } from "./util.js";

const DEFAULT_CROLI_DIR = path.join(process.env.APPDATA || path.join(os.homedir(), "AppData", "Roaming"), "Croli");
const DEFAULT_OSVIEW_DIR = path.join(ROOT_DIR, "osview");
const DEFAULT_START_CMD = path.join(DEFAULT_OSVIEW_DIR, "start-all.cmd");
const DEFAULT_CROLI_EXE = "D:\\app\\Croli\\Croli.exe";

export const DEFAULT_CONFIG = {
  server: {
    host: "127.0.0.1",
    port: 7866,
    public_base_url: "",
    max_body_bytes: 32 * 1024 * 1024,
    strip_codex_preamble: false,
    sse_ping_ms: 15000,
    request_timeout_ms: 600000,
    allowed_hosts: "",
  },
  api_key: "",
  osview: {
    dir: DEFAULT_OSVIEW_DIR,
    event_file: "",
    dll: "",
    injector: "",
  },
  panel: {
    password: "",
    session_secret: "",
    session_hours: 168,
  },
  croli: {
    start_cmd: DEFAULT_START_CMD,
    croli_exe: DEFAULT_CROLI_EXE,
    data_dir: DEFAULT_CROLI_DIR,
    start_timeout_ms: 120000,
    auth_retries: 2,
    probe_timeout_ms: 20000,
    reuse_cache: false,
    auto_recover: true,
    recover_after_failures: 2,
  },
  magpie: {
    cli: "D:\\app\\magpie\\magpie.com",
    provider_id: "croli-local",
    auto_connect: false,
  },
  usage: {
    retain_days: 180,
    recent: 300,
  },
};

function normalize(raw) {
  const cfg = deepMerge(DEFAULT_CONFIG, raw || {});
  cfg.server.host = String(cfg.server.host || "127.0.0.1");
  cfg.server.port = clampInt(cfg.server.port, 1, 65535, 7866);
  cfg.server.max_body_bytes = clampInt(cfg.server.max_body_bytes, 1024, 256 * 1024 * 1024, 32 * 1024 * 1024);
  cfg.server.strip_codex_preamble = cfg.server.strip_codex_preamble === true;
  cfg.server.sse_ping_ms = clampInt(cfg.server.sse_ping_ms, 0, 120000, 15000);
  cfg.server.request_timeout_ms = clampInt(cfg.server.request_timeout_ms, 30000, 3600000, 600000);
  cfg.croli.start_cmd = String(cfg.croli.start_cmd || DEFAULT_START_CMD);
  cfg.croli.croli_exe = String(cfg.croli.croli_exe || DEFAULT_CROLI_EXE);
  cfg.croli.start_timeout_ms = clampInt(cfg.croli.start_timeout_ms, 10000, 600000, 120000);
  cfg.croli.auth_retries = clampInt(cfg.croli.auth_retries, 0, 10, 2);
  cfg.croli.probe_timeout_ms = clampInt(cfg.croli.probe_timeout_ms, 3000, 120000, 20000);
  cfg.croli.reuse_cache = cfg.croli.reuse_cache === true;
  cfg.croli.auto_recover = cfg.croli.auto_recover !== false;
  cfg.croli.recover_after_failures = clampInt(cfg.croli.recover_after_failures, 1, 20, 2);
  cfg.usage.retain_days = clampInt(cfg.usage.retain_days, 7, 3660, 180);
  cfg.usage.recent = clampInt(cfg.usage.recent, 20, 5000, 300);
  cfg.osview.dir = String(cfg.osview.dir || DEFAULT_OSVIEW_DIR);
  cfg.osview.event_file = String(cfg.osview.event_file || "");
  cfg.osview.dll = String(cfg.osview.dll || "");
  cfg.osview.injector = String(cfg.osview.injector || "");
  cfg.panel.session_hours = clampInt(cfg.panel.session_hours, 1, 720, 168);
  if (!cfg.panel.password || String(cfg.panel.password).length < 8) {
    cfg.panel.password = crypto.randomBytes(9).toString("base64url");
  }
  if (!cfg.panel.session_secret || String(cfg.panel.session_secret).length < 32) {
    cfg.panel.session_secret = crypto.randomBytes(32).toString("hex");
  }
  cfg.magpie.provider_id = String(cfg.magpie.provider_id || "croli-local").trim() || "croli-local";
  if (!cfg.api_key || !/^sk-croli-[0-9a-f]{32,}$/i.test(String(cfg.api_key))) {
    cfg.api_key = randomApiKey();
  }
  return cfg;
}

export function loadConfig() {
  const file = path.join(ROOT_DIR, "config.json");
  const exists = fs.existsSync(file);
  const raw = exists ? readJson(file, null) : null;
  const cfg = normalize(raw || {});
  if (!exists || !raw || !raw.api_key || raw.api_key !== cfg.api_key || JSON.stringify(raw) !== JSON.stringify(cfg)) {
    // 首次启动或补齐缺省项时落盘；面板不提供配置编辑，手改 config.json 后重启即可。
    writeJsonAtomic(file, cfg);
  }
  ensureDir(path.join(ROOT_DIR, "data"));
  ensureDir(path.join(ROOT_DIR, "data", "logs"));
  return cfg;
}

export { ROOT_DIR };
