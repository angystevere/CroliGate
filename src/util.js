// ============================================================
// util.js — 基础工具：原子读写、时间、脱敏、Host 校验、HTTP 辅助
// ============================================================
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import os from "node:os";
import net from "node:net";

export const ROOT_DIR = path.resolve(import.meta.dirname, "..");

export function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
}

export function readJson(file, fallback = null) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf-8"));
  } catch {
    return fallback;
  }
}

/** 原子写：先写 .tmp → fsync → rename，避免半截文件。 */
export function writeJsonAtomic(file, obj) {
  ensureDir(path.dirname(file));
  const tmp = file + ".tmp";
  try {
    fs.writeFileSync(tmp, JSON.stringify(obj, null, 2), { encoding: "utf-8", mode: 0o600 });
    try { fs.chmodSync(tmp, 0o600); } catch { /* Windows 上无实际意义 */ }
    try {
      const fd = fs.openSync(tmp, "r+");
      try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    } catch { /* 某些文件系统不支持 fsync，退回 rename 语义 */ }
    fs.renameSync(tmp, file);
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch { /* ignore */ }
    throw e;
  }
}

export function sleep(ms) {
  return new Promise((r) => setTimeout(r, Math.max(0, Number(ms) || 0)));
}

export function uuid() {
  return crypto.randomUUID();
}

/** 北京时间（UTC+8）的 YYYY-MM-DD。 */
export function cnDay(ts = Date.now()) {
  return new Date(ts + 8 * 3600 * 1000).toISOString().slice(0, 10);
}

/** 北京时间 HH:mm:ss。 */
export function cnTime(ts = Date.now()) {
  return new Date(ts + 8 * 3600 * 1000).toISOString().slice(11, 19);
}

/** 北京时间 YYYY-MM-DD HH:mm:ss。 */
export function cnDateTime(ts = Date.now()) {
  const d = new Date(ts + 8 * 3600 * 1000).toISOString();
  return d.slice(0, 10) + " " + d.slice(11, 19);
}

export function nowSec() {
  return Math.floor(Date.now() / 1000);
}

export function mask(secret, head = 6) {
  const s = String(secret == null ? "" : secret);
  if (!s) return "";
  if (s.length <= head + 4) return s.slice(0, 2) + "***";
  return s.slice(0, head) + "…" + s.slice(-4);
}

export function fmtDuration(sec) {
  const s = Math.max(0, Math.floor(Number(sec) || 0));
  if (s < 60) return s + "s";
  if (s < 3600) return Math.floor(s / 60) + "m" + (s % 60) + "s";
  return Math.floor(s / 3600) + "h" + Math.floor((s % 3600) / 60) + "m";
}

export function fmtBytes(n) {
  const v = Number(n) || 0;
  if (v < 1024) return v + " B";
  if (v < 1024 * 1024) return (v / 1024).toFixed(1) + " KB";
  if (v < 1024 * 1024 * 1024) return (v / 1024 / 1024).toFixed(1) + " MB";
  return (v / 1024 / 1024 / 1024).toFixed(2) + " GB";
}

export function clampInt(v, min, max, dflt) {
  const n = Number(v);
  if (!Number.isFinite(n)) return dflt;
  return Math.min(max, Math.max(min, Math.trunc(n)));
}

export function deepMerge(base, patch) {
  if (!patch || typeof patch !== "object" || Array.isArray(patch)) return patch === undefined ? base : patch;
  const out = { ...(base || {}) };
  for (const [k, v] of Object.entries(patch)) {
    const isObj = v && typeof v === "object" && !Array.isArray(v);
    const baseObj = out[k] && typeof out[k] === "object" && !Array.isArray(out[k]);
    out[k] = isObj && baseObj ? deepMerge(out[k], v) : v;
  }
  return out;
}

export function truncate(s, n) {
  const str = String(s == null ? "" : s);
  const cap = Math.max(0, Math.trunc(Number(n) || 0));
  if (cap <= 1) return "";
  if (str.length <= cap) return str;
  return str.slice(0, cap - 1) + "…";
}

export function percent(part, total) {
  const t = Number(total) || 0;
  if (!t) return 0;
  return Math.round((Number(part) / t) * 1000) / 10;
}

/** 对象当字典用时不能收的键。 */
export function isPrototypeKey(key) {
  return new Set(["__proto__", "prototype", "constructor", "toString", "valueOf", "hasOwnProperty"]).has(String(key));
}

/** 本机回环地址判断。 */
export function isLocalIp(ip) {
  const s = String(ip || "").toLowerCase();
  if (s === "::1" || s === "::ffff:127.0.0.1" || s === "127.0.0.1") return true;
  if (/^127\./.test(s)) return true;
  return false;
}

/** 取直连对端 IP（默认不信任 X-Forwarded-For）。 */
export function clientIp(req, trustProxy = false) {
  if (trustProxy) {
    const xff = String(req.headers["x-forwarded-for"] || "").split(",")[0].trim();
    if (xff) return xff;
  }
  const a = req.socket && req.socket.remoteAddress ? String(req.socket.remoteAddress) : "";
  return a.startsWith("::ffff:") ? a.slice(7) : a;
}

/** 本机网卡地址（Host 白名单用）。 */
export function localAddresses() {
  const out = new Set();
  try {
    for (const list of Object.values(os.networkInterfaces())) {
      for (const a of list || []) if (a && a.address) out.add(String(a.address).toLowerCase());
    }
  } catch { /* ignore */ }
  return Array.from(out);
}

/** Host 头校验：防 DNS rebinding。 */
export function hostCheck(hostHeader, { port = 0, allowHosts = [] } = {}) {
  const raw = String(hostHeader == null ? "" : hostHeader).trim();
  if (!raw) return { ok: false, host: "", port: 0, reason: "缺少 Host 头" };
  let host = raw;
  let p = 0;
  if (raw.startsWith("[")) {
    const end = raw.indexOf("]");
    if (end < 0) return { ok: false, host: raw, port: 0, reason: "Host 头格式不合法" };
    host = raw.slice(1, end).toLowerCase();
    const rest = raw.slice(end + 1);
    if (rest.startsWith(":") && /^\d+$/.test(rest.slice(1))) p = Number(rest.slice(1));
  } else {
    const i = raw.lastIndexOf(":");
    if (i > 0 && /^\d+$/.test(raw.slice(i + 1))) {
      host = raw.slice(0, i).toLowerCase();
      p = Number(raw.slice(i + 1));
    } else {
      host = raw.toLowerCase();
    }
  }
  const names = new Set(["localhost", "127.0.0.1", "::1", ...localAddresses()]);
  for (const x of Array.isArray(allowHosts) ? allowHosts : String(allowHosts || "").split(",")) {
    const h = String(x || "").trim().toLowerCase();
    if (h) names.add(h);
  }
  if (/^127\./.test(host) && /^\d{1,3}(\.\d{1,3}){3}$/.test(host)) names.add(host);
  if (p && port && p !== Number(port)) {
    return { ok: false, host, port: p, reason: `Host 里的端口与监听端口不一致（${p} ≠ ${port}）` };
  }
  if (!names.has(host)) {
    return { ok: false, host, port: p, reason: `Host 不在允许列表里（${host}）` };
  }
  return { ok: true, host, port: p, reason: "" };
}

/** 读请求体，带大小上限。 */
export function readBody(req, limit = 32 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    let done = false;
    const fail = (err) => {
      if (done) return;
      done = true;
      try { req.destroy(); } catch { /* ignore */ }
      reject(err);
    };
    req.on("data", (chunk) => {
      if (done) return;
      size += chunk.length;
      if (size > limit) {
        fail(Object.assign(new Error("请求体过大"), { status: 413, code: "body_too_large" }));
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (done) return;
      done = true;
      resolve(Buffer.concat(chunks).toString("utf-8"));
    });
    req.on("error", fail);
    req.on("aborted", () => fail(Object.assign(new Error("客户端提前断开"), { status: 499, code: "client_aborted" })));
  });
}

export function sendJson(res, status, obj, headers = {}) {
  if (res.headersSent) return;
  const body = Buffer.from(JSON.stringify(obj), "utf-8");
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": body.length,
    "Cache-Control": "no-store",
    ...headers,
  });
  res.end(body);
}

export function sendText(res, status, text, headers = {}) {
  if (res.headersSent) return;
  const body = Buffer.from(String(text), "utf-8");
  res.writeHead(status, {
    "Content-Type": "text/plain; charset=utf-8",
    "Content-Length": body.length,
    "Cache-Control": "no-store",
    ...headers,
  });
  res.end(body);
}

export function openAiError(message, type = "invalid_request_error", code = null) {
  return { error: { message: String(message || "error"), type, code } };
}

/** 把任意值整理成短文本（用于 SSE delta.content）。 */
export function textOf(v) {
  if (typeof v === "string") return v;
  if (v == null) return "";
  if (Array.isArray(v)) {
    return v.map((x) => (typeof x === "string" ? x : (x && typeof x.text === "string" ? x.text : ""))).join("");
  }
  if (typeof v === "object") {
    if (typeof v.text === "string") return v.text;
    if (typeof v.content === "string") return v.content;
  }
  return String(v);
}

/** 粗略 token 估算（仅在上游不返回 usage 时兜底，标记为估算）。 */
export function estimateTokens(text) {
  const s = String(text || "");
  let cjk = 0;
  for (const ch of s) if (/[\u3400-\u9fff\uf900-\ufaff]/.test(ch)) cjk++;
  return Math.max(1, Math.ceil((s.length - cjk) / 4 + cjk / 1.5));
}

/** 模型名做桶键时的长度上限。 */
export function safeModelKey(raw) {
  const s = String(raw == null ? "" : raw);
  return s.length > 200 ? s.slice(0, 200) : s;
}

/** 本机端口是否在监听。 */
export function portOpen(port, host = "127.0.0.1", timeoutMs = 800) {
  return new Promise((resolve) => {
    const socket = net.connect({ port: Number(port), host });
    let settled = false;
    const done = (v) => {
      if (settled) return;
      settled = true;
      try { socket.destroy(); } catch { /* ignore */ }
      resolve(v);
    };
    socket.setTimeout(timeoutMs);
    socket.once("connect", () => done(true));
    socket.once("timeout", () => done(false));
    socket.once("error", () => done(false));
  });
}

/** 生成随机 API Key。 */
export function randomApiKey() {
  return "sk-croli-" + crypto.randomBytes(32).toString("hex");
}
