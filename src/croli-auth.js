// ============================================================
// croli-auth.js — Croli 直连上游认证
//   1) 读 %APPDATA%\Croli\auth.json 的 Clerk 登录态（接近过期时刷新，
//      刷新结果只写网关自己的 session 文件，不覆盖官方客户端 auth.json）
//   2) 用 access_token 调 /relay/api/relay/search 取免费池的 csk + baseUrl
//   3) 从 Windows 凭据管理器读 free-device-key，生成 x-croli-device-* 签名头
//
// 签名串固定为六行（末尾无换行）：
//   METHOD \n PATH \n unix_ts \n nonce32hex \n sha256(body) \n sha256(sk)
// 签名 = base64url(DER ECDSA P-256 / SHA-256)
// ============================================================
import crypto from "node:crypto";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { ensureDir, readJson, writeJsonAtomic, truncate } from "./util.js";

export const UPSTREAM_USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:140.0) Gecko/20100101 Firefox/140.0";

export const CREDENTIAL_TARGET = "secret:free-device-key.croli";
const CLERK_OAUTH_URL = "https://clerk.croli.net/oauth/token";
const CLERK_CLIENT_ID = "znV4SkcUsY1AektQ";
const POOL_API_URL = "https://api.croli.net/relay/api/relay/search";
const POOL_ID = "deepseek-free-pool";
const TOKEN_SAFETY_MS = 5 * 60 * 1000;
const KEY_RE = /^(?:csk_[0-9a-f]{64}|[0-9a-f]{64})$/i;

export function isValidUpstreamKey(key) {
  return KEY_RE.test(String(key || "").trim());
}

export function isValidUpstreamBase(baseUrl) {
  const raw = String(baseUrl || "").trim();
  if (!raw) return false;
  try {
    const u = new URL(raw);
    if (u.protocol !== "https:") return false;
    if (u.username || u.password || u.search || u.hash) return false;
    return u.hostname === "croli.net" || u.hostname.endsWith(".croli.net");
  } catch {
    return false;
  }
}

export function isValidCredential(key, baseUrl) {
  return isValidUpstreamKey(key) && isValidUpstreamBase(baseUrl);
}

function sha256Hex(value) {
  return crypto.createHash("sha256").update(value).digest("hex");
}

function tokenExpirySeconds(token, fallback) {
  try {
    const part = String(token || "").split(".")[1];
    if (part) {
      const payload = JSON.parse(Buffer.from(part, "base64url").toString("utf8"));
      if (Number.isFinite(Number(payload.exp))) return Number(payload.exp);
    }
  } catch { /* 非 JWT 时退回 expires_at */ }
  return Number(fallback) || 0;
}

function tokenAccount(token) {
  try {
    const part = String(token || "").split(".")[1];
    if (!part) return "";
    const payload = JSON.parse(Buffer.from(part, "base64url").toString("utf8"));
    return typeof payload.sub === "string" ? payload.sub : "";
  } catch {
    return "";
  }
}

function authCandidate(obj, source) {
  if (!obj || !obj.access_token) return null;
  const access = String(obj.access_token);
  return {
    access_token: access,
    refresh_token: String(obj.refresh_token || ""),
    expires_at: tokenExpirySeconds(access, obj.expires_at),
    account: tokenAccount(access),
    source,
  };
}

function withTimeout(ms) {
  return typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function"
    ? AbortSignal.timeout(ms)
    : undefined;
}

async function refreshSession(candidate, fetchImpl = fetch) {
  if (!candidate.refresh_token) return null;
  const form = new URLSearchParams({
    grant_type: "refresh_token",
    client_id: CLERK_CLIENT_ID,
    refresh_token: candidate.refresh_token,
  }).toString();
  const res = await fetchImpl(CLERK_OAUTH_URL, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: form,
    signal: withTimeout(30000),
  });
  const text = await res.text().catch(() => "");
  if (!res.ok) {
    throw new Error(`刷新 Croli 登录态失败（${res.status}）${text ? "：" + truncate(text, 200) : ""}`);
  }
  let out;
  try { out = JSON.parse(text); } catch { throw new Error("刷新 Croli 登录态返回的不是 JSON"); }
  if (!out || !out.access_token) throw new Error("刷新 Croli 登录态没有返回 access_token");
  const next = {
    access_token: String(out.access_token),
    refresh_token: String(out.refresh_token || candidate.refresh_token),
    expires_at: Math.floor(Date.now() / 1000) + Number(out.expires_in || 86400),
    updated_at: Date.now(),
  };
  return authCandidate(next, "plugin-refresh");
}

/**
 * 取可用的 Croli Clerk 登录态。官方 auth.json 只读；网关刷新后的 token
 * 写到 data/croli-session.json，避免覆盖 Croli 客户端正在使用的文件。
 */
export async function loadCroliSession({ authFile, sessionFile, fetchImpl = fetch, now = () => Date.now() } = {}) {
  if (!authFile) throw new Error("缺少 Croli auth.json 路径");
  const official = authCandidate(readJson(authFile, null), "desktop-auth");
  const saved = sessionFile ? authCandidate(readJson(sessionFile, null), "gateway-session") : null;
  const candidates = [official, saved].filter(Boolean);
  if (!candidates.length) {
    throw new Error(`未找到 Croli 登录态：${authFile}`);
  }
  const seen = new Set();
  const unique = candidates.filter((c) => {
    if (seen.has(c.access_token)) return false;
    seen.add(c.access_token);
    return true;
  });
  unique.sort((a, b) => b.expires_at - a.expires_at);

  const nowMs = now();
  const usable = unique.find((c) => Number(c.expires_at) * 1000 - nowMs > TOKEN_SAFETY_MS);
  if (usable) return usable;

  let lastErr = null;
  for (const candidate of unique) {
    if (!candidate.refresh_token) continue;
    try {
      const refreshed = await refreshSession(candidate, fetchImpl);
      if (refreshed) {
        if (sessionFile) {
          ensureDir(path.dirname(sessionFile));
          writeJsonAtomic(sessionFile, {
            access_token: refreshed.access_token,
            refresh_token: refreshed.refresh_token,
            expires_at: refreshed.expires_at,
            updated_at: Date.now(),
          });
        }
        return refreshed;
      }
    } catch (e) {
      lastErr = e;
    }
  }
  throw new Error("Croli 登录态已过期且无法刷新" + (lastErr ? "：" + String(lastErr.message || lastErr) : ""));
}

export function selectPoolResource(payload) {
  const resources = Array.isArray(payload && payload.resources) ? payload.resources : [];
  const resource = resources.find((r) => r && r.id === POOL_ID)
    || resources.find((r) => r && typeof r.url === "string" && typeof r.sk === "string");
  if (!resource) throw new Error("Croli 免费池没有返回可用资源");
  const baseUrl = String(resource.url || "").trim().replace(/\/+$/, "");
  const key = String(resource.sk || "").trim();
  if (!isValidUpstreamBase(baseUrl)) throw new Error("Croli 免费池返回的 baseUrl 不合法：" + truncate(baseUrl, 160));
  if (!isValidUpstreamKey(key)) throw new Error("Croli 免费池返回的 key 不合法");
  return {
    baseUrl,
    key,
    pool_id: String(resource.id || ""),
    models: Array.isArray(resource.models) ? resource.models.map(String) : [],
  };
}

export async function fetchPoolCredential(session, fetchImpl = fetch) {
  const res = await fetchImpl(POOL_API_URL, {
    headers: {
      authorization: "Bearer " + session.access_token,
      accept: "*/*",
      "user-agent": UPSTREAM_USER_AGENT,
    },
    signal: withTimeout(30000),
  });
  const text = await res.text().catch(() => "");
  if (!res.ok) {
    const hint = res.status === 401 ? "；请先在 Croli 客户端重新登录" : "";
    throw new Error(`获取 Croli 免费池失败（${res.status}）：${truncate(text, 300)}${hint}`);
  }
  let payload;
  try { payload = JSON.parse(text); } catch { throw new Error("Croli 免费池返回的不是 JSON"); }
  return selectPoolResource(payload);
}

const POWERSHELL_READ = String.raw`
$ErrorActionPreference = "Stop"
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
using System.Text;
public class CroliCredRead {
  [DllImport("advapi32.dll", SetLastError=true, CharSet=CharSet.Unicode)]
  public static extern bool CredRead(string target, int type, int flags, out IntPtr credential);
  [DllImport("advapi32.dll")]
  public static extern void CredFree(IntPtr cred);
  [StructLayout(LayoutKind.Sequential, CharSet=CharSet.Unicode)]
  public struct CREDENTIAL {
    public int Flags; public int Type; public IntPtr TargetName; public IntPtr Comment;
    public long LastWritten; public int CredentialBlobSize; public IntPtr CredentialBlob;
    public int Persist; public int AttributeCount; public IntPtr Attributes;
    public IntPtr TargetAlias; public IntPtr UserName;
  }
  public static string Read(string target) {
    IntPtr p;
    if (!CredRead(target, 1, 0, out p)) return null;
    try {
      CREDENTIAL c = (CREDENTIAL)Marshal.PtrToStructure(p, typeof(CREDENTIAL));
      byte[] b = new byte[c.CredentialBlobSize];
      Marshal.Copy(c.CredentialBlob, b, 0, c.CredentialBlobSize);
      return Encoding.Unicode.GetString(b);
    } finally { CredFree(p); }
  }
}
"@
$value = [CroliCredRead]::Read("__TARGET__")
if ([string]::IsNullOrWhiteSpace($value)) { exit 3 }
[Console]::Out.Write($value)
`;

/** 从 Windows 凭据管理器读取 PKCS#8 base64 私钥（失败返回 null）。 */
export function readWindowsDeviceCredential({ exec = execFileSync, env = process.env, platform = process.platform } = {}) {
  if (platform !== "win32") return null;
  try {
    const script = POWERSHELL_READ.replace("__TARGET__", CREDENTIAL_TARGET);
    const out = exec("powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", script], {
      encoding: "utf8",
      timeout: 20000,
      windowsHide: true,
      env,
    });
    const value = String(out || "").trim();
    return value.startsWith("M") ? value : null;
  } catch {
    return null;
  }
}

export function identityFromPkcs8(pkcs8Base64) {
  const key = crypto.createPrivateKey({
    key: Buffer.from(String(pkcs8Base64 || "").trim(), "base64"),
    format: "der",
    type: "pkcs8",
  });
  const publicKey = crypto.createPublicKey(key);
  const jwk = publicKey.export({ format: "jwk" });
  const raw = Buffer.concat([
    Buffer.from([4]),
    Buffer.from(jwk.x, "base64url"),
    Buffer.from(jwk.y, "base64url"),
  ]);
  return {
    key,
    publicKey,
    deviceId: sha256Hex(raw),
  };
}

let memoIdentity = null;

export function loadDeviceIdentity({ refresh = false, exec, env = process.env, platform = process.platform } = {}) {
  if (!refresh && memoIdentity) return memoIdentity;
  const pkcs8 = readWindowsDeviceCredential({ exec, env, platform });
  if (!pkcs8) return null;
  try {
    memoIdentity = identityFromPkcs8(pkcs8);
    return memoIdentity;
  } catch {
    return null;
  }
}

export function resetDeviceIdentityCache() {
  memoIdentity = null;
}

export function deviceSignHeaders({
  sk,
  method,
  url,
  body,
  identity,
  now = Date.now,
  nonce = () => crypto.randomBytes(16).toString("hex"),
} = {}) {
  const device = identity === undefined ? loadDeviceIdentity() : identity;
  if (!device) {
    throw new Error(`未找到 Croli 设备凭据：请先登录 Croli 官方客户端（Windows 凭据管理器 ${CREDENTIAL_TARGET}）`);
  }
  if (!isValidUpstreamKey(sk)) throw new Error("缺少合法的 Croli 网关 Key");
  const pathname = new URL(String(url || "")).pathname;
  const timestamp = String(Math.floor(Number(now()) / 1000));
  const nonceHex = String(nonce());
  const bodyBytes = body == null ? Buffer.alloc(0) : Buffer.isBuffer(body) ? body : Buffer.from(String(body), "utf8");
  const canonical = [
    String(method || "POST").toUpperCase(),
    pathname,
    timestamp,
    nonceHex,
    sha256Hex(bodyBytes),
    sha256Hex(Buffer.from(String(sk), "utf8")),
  ].join("\n");
  const signature = crypto.sign("sha256", Buffer.from(canonical, "utf8"), {
    key: device.key,
    dsaEncoding: "der",
  }).toString("base64url");
  return {
    "x-croli-device-id": device.deviceId,
    "x-croli-timestamp": timestamp,
    "x-croli-nonce": nonceHex,
    "x-croli-signature": signature,
  };
}

/**
 * 一站式获取直连上游凭证。
 * @returns {Promise<{key:string, baseUrl:string, source:string, account:string, device:object, models:string[]}>}
 */
export async function acquireDirectCredential({
  authFile,
  sessionFile,
  fetchImpl = fetch,
} = {}) {
  const session = await loadCroliSession({ authFile, sessionFile, fetchImpl });
  const pool = await fetchPoolCredential(session, fetchImpl);
  const device = loadDeviceIdentity();
  if (!device) {
    throw new Error(`未找到 Croli 设备凭据：请先安装并登录 Croli 客户端（${CREDENTIAL_TARGET}）`);
  }
  return {
    key: pool.key,
    baseUrl: pool.baseUrl,
    source: "croli-direct",
    account: session.account || "",
    models: pool.models,
    device,
  };
}
