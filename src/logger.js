// ============================================================
// logger.js — 内存环形日志 + 按天文件日志 + 密钥脱敏
// ============================================================
import fs from "node:fs";
import path from "node:path";
import { cnDay, cnTime, cnDateTime, ensureDir } from "./util.js";

const LEVEL_ORDER = { debug: 10, info: 20, warn: 30, error: 40 };

export class Logger {
  constructor({ dir, ringSize = 2000, level = "info" } = {}) {
    this.dir = dir;
    this.ringSize = ringSize;
    this.level = level;
    this.entries = [];
    this.secrets = new Set();
    this._fileDay = "";
    this._file = "";
    ensureDir(dir);
  }

  setSecrets(list) {
    for (const s of Array.isArray(list) ? list : []) {
      const v = String(s || "");
      if (v.length >= 12) this.secrets.add(v);
    }
  }

  scrub(text) {
    let s = String(text == null ? "" : text);
    for (const secret of this.secrets) {
      if (secret) s = s.split(secret).join("[已脱敏]");
    }
    s = s.replace(/Bearer\s+[A-Za-z0-9._~+/=-]{12,}/g, "Bearer [已脱敏]");
    s = s.replace(/\bsk-[A-Za-z0-9_-]{16,}\b/g, "sk-[已脱敏]");
    return s;
  }

  _fileFor(ts) {
    const day = cnDay(ts);
    if (day !== this._fileDay) {
      this._fileDay = day;
      this._file = path.join(this.dir, `gateway-${day}.log`);
    }
    return this._file;
  }

  push(channel, text, extra = null, level = "info") {
    if ((LEVEL_ORDER[level] || 20) < (LEVEL_ORDER[this.level] || 20)) return;
    const at = Date.now();
    const ch = String(channel || "sys");
    let message = this.scrub(text);
    if (extra != null) {
      try {
        const tail = typeof extra === "string" ? extra : JSON.stringify(extra);
        if (tail) message += " " + this.scrub(tail);
      } catch { /* ignore */ }
    }
    const entry = { at, ch, level, text: message };
    this.entries.push(entry);
    if (this.entries.length > this.ringSize) this.entries.splice(0, this.entries.length - this.ringSize);
    try {
      fs.appendFileSync(this._fileFor(at), `${cnDateTime(at)} [${ch}] ${message}\n`, "utf-8");
    } catch { /* 文件日志失败不影响主流程 */ }
    const line = `[${cnTime(at)}] [${ch}] ${message}`;
    if (level === "error") console.error(line);
    else if (level === "warn") console.warn(line);
    else console.log(line);
  }

  debug(ch, text, extra) { this.push(ch, text, extra, "debug"); }
  info(ch, text, extra) { this.push(ch, text, extra, "info"); }
  warn(ch, text, extra) { this.push(ch, text, extra, "warn"); }
  error(ch, text, extra) { this.push(ch, text, extra, "error"); }

  tail({ limit = 300, channel = "", level = "" } = {}) {
    let list = this.entries;
    if (channel) list = list.filter((e) => e.ch === channel);
    if (level) list = list.filter((e) => e.level === level);
    return list.slice(-Math.max(1, Math.min(5000, Number(limit) || 300)));
  }

  channels() {
    return Array.from(new Set(this.entries.map((e) => e.ch))).sort();
  }

  clear() {
    this.entries = [];
  }
}
