// ============================================================
// panel-auth.js — 管理面板登录态（HMAC 签名 Cookie）
//   - 面板密码：config.panel.password；也接受网关 api_key 作为密码
//   - 会话：HttpOnly + SameSite=Strict，默认 7 天
//   - 登录失败限速：同一 IP 5 分钟内最多 10 次
// ============================================================
import crypto from "node:crypto";
import { clientIp } from "./util.js";

const COOKIE = "croli_panel";

function safeEqual(a, b) {
  const x = Buffer.from(String(a), "utf-8");
  const y = Buffer.from(String(b), "utf-8");
  if (x.length !== y.length) return false;
  return crypto.timingSafeEqual(x, y);
}

function parseCookies(req) {
  const out = {};
  for (const part of String(req.headers.cookie || "").split(";")) {
    const i = part.indexOf("=");
    if (i < 0) continue;
    const k = part.slice(0, i).trim();
    const v = part.slice(i + 1).trim();
    if (k) { try { out[k] = decodeURIComponent(v); } catch { out[k] = v; } }
  }
  return out;
}

export class PanelAuth {
  constructor({ config, logger }) {
    this.password = String(config.panel.password || "");
    this.apiKey = String(config.api_key || "");
    this.secret = String(config.panel.session_secret || config.api_key || "croli-panel");
    this.hours = Number(config.panel.session_hours) || 168;
    this.log = logger;
    this.attempts = new Map(); // ip -> { at, count }
  }

  _sign(exp) {
    return crypto.createHmac("sha256", this.secret).update("panel:" + exp).digest("base64url");
  }

  issue() {
    const exp = Date.now() + this.hours * 3600 * 1000;
    return { token: exp + "." + this._sign(exp), maxAge: Math.floor(this.hours * 3600) };
  }

  cookieHeader(token, maxAge) {
    return `${COOKIE}=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${maxAge}`;
  }

  clearCookie() {
    return `${COOKIE}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0`;
  }

  isAuthed(req) {
    const token = parseCookies(req)[COOKIE];
    if (!token) return false;
    const dot = token.indexOf(".");
    if (dot <= 0) return false;
    const exp = Number(token.slice(0, dot));
    const sig = token.slice(dot + 1);
    if (!Number.isFinite(exp) || exp < Date.now()) return false;
    return safeEqual(sig, this._sign(exp));
  }

  checkPassword(input) {
    const p = String(input || "");
    if (!p) return false;
    return safeEqual(p, this.password) || safeEqual(p, this.apiKey);
  }

  rateLimited(req) {
    const ip = clientIp(req);
    const now = Date.now();
    const slot = this.attempts.get(ip);
    if (!slot || now - slot.at > 5 * 60 * 1000) {
      this.attempts.set(ip, { at: now, count: 0 });
      return false;
    }
    return slot.count >= 10;
  }

  noteFailure(req) {
    const ip = clientIp(req);
    const now = Date.now();
    const slot = this.attempts.get(ip) || { at: now, count: 0 };
    if (now - slot.at > 5 * 60 * 1000) { slot.at = now; slot.count = 0; }
    slot.count += 1;
    this.attempts.set(ip, slot);
    if (slot.count === 10) this.log.warn("security", `面板登录失败次数过多，已暂时限制 IP ${ip}`);
  }

  noteSuccess(req) {
    this.attempts.delete(clientIp(req));
  }
}
