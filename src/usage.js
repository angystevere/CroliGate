// ============================================================
// usage.js — 模型用量账本：请求数 / token / 缓存 / 延迟
//   只记「谁在什么时候用了哪个模型、多少 token、耗时多少」，
//   不落任何 prompt / 回答正文。
// ============================================================
import path from "node:path";
import { readJson, writeJsonAtomic, cnDay, percent, safeModelKey, clampInt } from "./util.js";

export const EMPTY_BUCKET = () => ({
  requests: 0,
  ok: 0,
  fail: 0,
  prompt_tokens: 0,
  completion_tokens: 0,
  total_tokens: 0,
  cached_tokens: 0,
  reasoning_tokens: 0,
  ms_total: 0,
  ttft_total: 0,
  ttft_count: 0,
});

const NUM_FIELDS = Object.keys(EMPTY_BUCKET());

function tok(v) {
  const n = Number(v);
  if (!Number.isFinite(n) || n < 0) return 0;
  return Math.trunc(n);
}

function mergeBucket(target, source) {
  for (const key of NUM_FIELDS) target[key] = (Number(target[key]) || 0) + (Number(source[key]) || 0);
  if (source.last_at) target.last_at = Math.max(Number(target.last_at) || 0, Number(source.last_at) || 0);
  return target;
}

export function viewBucket(b) {
  const x = { ...EMPTY_BUCKET(), ...(b || {}) };
  for (const key of NUM_FIELDS) x[key] = tok(x[key]);
  x.last_at = Number(b && b.last_at) || 0;
  x.success_rate = percent(x.ok, x.requests);
  x.cache_rate = percent(x.cached_tokens, x.prompt_tokens);
  x.avg_ms = x.requests ? Math.round(x.ms_total / x.requests) : 0;
  x.avg_ttft_ms = x.ttft_count ? Math.round(x.ttft_total / x.ttft_count) : 0;
  return x;
}

function listDays(days) {
  const n = clampInt(days, 1, 366, 7);
  const today = cnDay();
  const end = Date.parse(today + "T00:00:00Z");
  const out = [];
  for (let i = n - 1; i >= 0; i--) out.push(new Date(end - i * 86400000).toISOString().slice(0, 10));
  return out;
}

export class UsageTracker {
  constructor(dataDir, { retainDays = 180, recent = 300 } = {}) {
    this.file = path.join(dataDir, "usage.json");
    this.retainDays = clampInt(retainDays, 7, 3660, 180);
    this.recentLimit = clampInt(recent, 20, 5000, 300);
    const saved = readJson(this.file, null) || {};
    this.totals = { ...EMPTY_BUCKET(), ...(saved.totals || {}) };
    this.byDay = saved.byDay && typeof saved.byDay === "object" ? saved.byDay : {};
    this.byModel = saved.byModel && typeof saved.byModel === "object" ? saved.byModel : {};
    this.byDayModel = saved.byDayModel && typeof saved.byDayModel === "object" ? saved.byDayModel : {};
    this.recent = Array.isArray(saved.recent) ? saved.recent.filter((x) => x && typeof x === "object").slice(-this.recentLimit) : [];
    this._timer = null;
    this.lastSavedAt = Number(saved.last_saved_at) || 0;
    this.persistError = "";
    this.prune();
  }

  _add(b, ev, at) {
    b.requests += 1;
    if (ev.ok) b.ok += 1;
    else b.fail += 1;
    b.prompt_tokens += tok(ev.prompt_tokens);
    b.completion_tokens += tok(ev.completion_tokens);
    b.total_tokens += tok(ev.total_tokens);
    b.cached_tokens += tok(ev.cached_tokens);
    b.reasoning_tokens += tok(ev.reasoning_tokens);
    b.ms_total += tok(ev.ms);
    if (ev.ttft_ms) {
      b.ttft_total += tok(ev.ttft_ms);
      b.ttft_count += 1;
    }
    b.last_at = at;
    return b;
  }

  _bump(map, key, ev, at) {
    const b = map[key] || EMPTY_BUCKET();
    this._add(b, ev, at);
    map[key] = b;
    return b;
  }

  record(ev = {}) {
    const at = Number(ev.at) || Date.now();
    const day = ev.day || cnDay(at);
    const model = safeModelKey(ev.model || "-");
    const item = {
      rid: String(ev.rid || ""),
      at,
      day,
      model,
      upstream_model: String(ev.upstream_model || ""),
      status: tok(ev.status),
      ok: !!ev.ok,
      stream: !!ev.stream,
      prompt_tokens: tok(ev.prompt_tokens),
      completion_tokens: tok(ev.completion_tokens),
      total_tokens: tok(ev.total_tokens) || tok(ev.prompt_tokens) + tok(ev.completion_tokens),
      cached_tokens: tok(ev.cached_tokens),
      reasoning_tokens: tok(ev.reasoning_tokens),
      ms: tok(ev.ms),
      ttft_ms: tok(ev.ttft_ms),
      client: String(ev.client || ""),
      usage_source: String(ev.usage_source || "upstream"),
      error: String(ev.error || "").slice(0, 500),
    };
    this._add(this.totals, item, at);
    this._bump(this.byDay, day, item, at);
    this._bump(this.byModel, model, item, at);
    if (!this.byDayModel[day]) this.byDayModel[day] = {};
    this._bump(this.byDayModel[day], model, item, at);
    this.recent.push(item);
    if (this.recent.length > this.recentLimit) this.recent.splice(0, this.recent.length - this.recentLimit);
    this.saveSoon();
    return item;
  }

  saveSoon() {
    if (this._timer) return;
    this._timer = setTimeout(() => {
      this._timer = null;
      this.flush();
    }, 800);
    if (this._timer.unref) this._timer.unref();
  }

  flush() {
    const payload = {
      version: 1,
      last_saved_at: Date.now(),
      totals: this.totals,
      byDay: this.byDay,
      byModel: this.byModel,
      byDayModel: this.byDayModel,
      recent: this.recent,
    };
    try {
      writeJsonAtomic(this.file, payload);
      this.lastSavedAt = payload.last_saved_at;
      this.persistError = "";
    } catch (e) {
      this.persistError = String((e && e.message) || e);
    }
  }

  prune() {
    const cutoff = cnDay(Date.now() - this.retainDays * 86400000);
    for (const day of Object.keys(this.byDay)) {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || day < cutoff) {
        delete this.byDay[day];
        delete this.byDayModel[day];
      }
    }
    for (const day of Object.keys(this.byDayModel)) {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || day < cutoff) delete this.byDayModel[day];
    }
    const cutoffMs = Date.now() - this.retainDays * 86400000;
    for (const model of Object.keys(this.byModel)) {
      const last = Number(this.byModel[model] && this.byModel[model].last_at) || 0;
      if (last && last < cutoffMs) delete this.byModel[model];
    }
    this.recent = this.recent.filter((e) => e && e.day >= cutoff).slice(-this.recentLimit);
  }

  today() {
    return viewBucket(this.byDay[cnDay()]);
  }

  snapshot(days = 7) {
    const list = listDays(days);
    const inWindow = new Set(list);
    const window = EMPTY_BUCKET();
    const modelMap = {};
    for (const day of list) {
      const b = this.byDay[day];
      if (b) mergeBucket(window, b);
      const mm = this.byDayModel[day] || {};
      for (const [model, mb] of Object.entries(mm)) {
        if (!modelMap[model]) modelMap[model] = EMPTY_BUCKET();
        mergeBucket(modelMap[model], mb);
      }
    }
    const models = Object.entries(modelMap)
      .map(([model, b]) => ({ model, ...viewBucket(b) }))
      .sort((a, b) => b.requests - a.requests);
    const recent = this.recent
      .filter((e) => inWindow.has(e.day))
      .slice(-100)
      .reverse();
    return {
      window_days: list.length,
      window: viewBucket(window),
      all_time: viewBucket(this.totals),
      days: list.map((day) => ({ day, ...viewBucket(this.byDay[day]) })),
      models,
      recent,
    };
  }

  status() {
    return {
      file: this.file,
      retain_days: this.retainDays,
      recent_limit: this.recentLimit,
      last_saved_at: this.lastSavedAt,
      persist_error: this.persistError,
    };
  }
}
