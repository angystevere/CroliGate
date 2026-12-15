// ============================================================
// proxy.js — OpenAI 兼容转发：/v1/models、/v1/chat/completions
//   只做转发与用量记账，不保存 prompt / 回答正文。
// ============================================================
import crypto from "node:crypto";
import { once } from "node:events";
import {
  readBody, sendJson, sendText, openAiError, textOf, estimateTokens, truncate,
} from "./util.js";

const AUTH_HEADER_RE = /^Bearer\s+(.+)$/i;

export function createSseParser(onFrame) {
  let buffer = "";
  const emit = (raw) => {
    const lines = raw.split("\n");
    let event = "";
    const data = [];
    for (const line of lines) {
      if (line.startsWith("event:")) event = line.slice(6).trim();
      else if (line.startsWith("data:")) data.push(line.slice(5).replace(/^\s/, ""));
    }
    const payload = data.length ? data.join("\n") : raw.trim();
    if (payload) onFrame({ event, data: payload, raw });
  };
  return {
    push(chunk) {
      buffer += String(chunk).replace(/\r\n/g, "\n");
      let idx;
      while ((idx = buffer.indexOf("\n\n")) >= 0) {
        const frame = buffer.slice(0, idx);
        buffer = buffer.slice(idx + 2);
        if (frame.trim()) emit(frame);
      }
    },
    end() {
      if (buffer.trim()) emit(buffer);
      buffer = "";
    },
  };
}

export function usageFrom(obj) {
  if (!obj || typeof obj !== "object") return null;
  if (obj.usage && typeof obj.usage === "object") return obj.usage;
  if (obj.response && obj.response.usage && typeof obj.response.usage === "object") return obj.response.usage;
  return null;
}

export function normalizeUsage(u) {
  if (!u || typeof u !== "object") return null;
  const prompt = Number(u.prompt_tokens ?? u.input_tokens ?? 0) || 0;
  const completion = Number(u.completion_tokens ?? u.output_tokens ?? 0) || 0;
  const cached = Number(
    (u.prompt_tokens_details && u.prompt_tokens_details.cached_tokens) ??
    (u.input_tokens_details && u.input_tokens_details.cached_tokens) ??
    u.cache_read_input_tokens ?? 0
  ) || 0;
  const reasoning = Number(
    (u.completion_tokens_details && u.completion_tokens_details.reasoning_tokens) ?? 0
  ) || 0;
  const total = Number(u.total_tokens ?? 0) || prompt + completion;
  return { prompt_tokens: prompt, completion_tokens: completion, total_tokens: total, cached_tokens: cached, reasoning_tokens: reasoning };
}

function requestText(body) {
  const parts = [];
  const add = (v) => {
    if (v == null) return;
    if (typeof v === "string") parts.push(v);
    else if (Array.isArray(v)) v.forEach(add);
    else if (typeof v === "object") add(v.text ?? v.content);
  };
  if (Array.isArray(body.messages)) for (const m of body.messages) add(m && m.content);
  if (body.input) add(body.input);
  if (body.prompt) add(body.prompt);
  return parts.join("\n").slice(0, 1024 * 1024);
}

const CODEX_PREAMBLE_RE = /^You are Codex, an agent based on GPT-\d/i;

/**
 * 有些 Codex/OMP 客户端会把整段 Codex 身份提示词塞进 system/developer 消息或
 * Responses 的 instructions。它通常只用于 agent 行为，纯聊天/省 token 时可以剥掉。
 * 只匹配明确的 Codex 身份前缀，不碰普通 system prompt。
 */
export function stripCodexPreamble(body) {
  let changed = false;
  const stripText = (v) => CODEX_PREAMBLE_RE.test(String(v || "").trim());
  if (Array.isArray(body.messages)) {
    const kept = body.messages.filter((m) => {
      if (!m || !/^(system|developer)$/i.test(String(m.role || ""))) return true;
      return !stripText(textOf(m.content));
    });
    if (kept.length !== body.messages.length) {
      body.messages = kept;
      changed = true;
    }
  }
  if (typeof body.instructions === "string" && stripText(body.instructions)) {
    delete body.instructions;
    changed = true;
  }
  return changed;
}

function clientLabel(req) {
  const ua = String(req.headers["user-agent"] || "").trim();
  if (/magpie/i.test(ua) || req.headers["x-magpie-provider"]) return "Magpie";
  if (!ua) return "unknown";
  return truncate(ua.split(/\s+/)[0].replace(/[^\w./-]/g, ""), 40) || "unknown";
}

export function createProxy({ config, creds, usage, logger }) {
  const cfg = config.server;
  const cors = {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Headers": "Authorization, Content-Type, x-api-key",
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Max-Age": "86400",
  };

  function givenKey(req) {
    const h = String(req.headers.authorization || "");
    const m = h.match(AUTH_HEADER_RE);
    if (m) return m[1].trim();
    return String(req.headers["x-api-key"] || "").trim();
  }

  function authorized(req) {
    return givenKey(req) === config.api_key;
  }

  function record({ rid, t0, ttft, status, ok, stream, requestModel, upstreamModel, usageObj, body, responseText, error, client }) {
    let u = normalizeUsage(usageObj);
    let source = u ? "upstream" : "none";
    if (!u && ok) {
      const prompt = estimateTokens(requestText(body || {}));
      const completion = estimateTokens(responseText || "");
      u = { prompt_tokens: prompt, completion_tokens: completion, total_tokens: prompt + completion, cached_tokens: 0, reasoning_tokens: 0 };
      source = "estimated";
    }
    const item = usage.record({
      rid,
      at: t0,
      model: requestModel || upstreamModel || "-",
      upstream_model: upstreamModel || "",
      status,
      ok,
      stream,
      prompt_tokens: u ? u.prompt_tokens : 0,
      completion_tokens: u ? u.completion_tokens : 0,
      total_tokens: u ? u.total_tokens : 0,
      cached_tokens: u ? u.cached_tokens : 0,
      reasoning_tokens: u ? u.reasoning_tokens : 0,
      ms: Date.now() - t0,
      ttft_ms: ttft || 0,
      client,
      usage_source: source,
      error: error || "",
    });
    logger.info("usage", `${item.model} ${ok ? "OK" : "FAIL"} in=${item.prompt_tokens} out=${item.completion_tokens} cache=${item.cached_tokens} ${item.ms}ms${error ? " · " + truncate(error, 160) : ""}`);
  }

  async function upstreamHeaders({ method, url, body, stream }) {
    if (typeof creds.upstreamHeaders === "function") {
      return await creds.upstreamHeaders({ method, url, body, stream });
    }
    const cred = typeof creds.ready === "function" ? await creds.ready(90000) : creds.get();
    return {
      "content-type": "application/json",
      accept: stream ? "text/event-stream" : "application/json",
      authorization: "Bearer " + cred.key,
    };
  }

  async function fetchUpstream(url, body, stream, signal) {
    await (typeof creds.ready === "function" ? creds.ready(90000) : Promise.resolve());
    const res = await fetch(url, {
      method: "POST",
      headers: await upstreamHeaders({ method: "POST", url, body, stream }),
      body,
      signal,
    });
    return res;
  }

  function upstreamBase() {
    return creds.get().baseUrl.replace(/\/+$/, "");
  }

  async function handleModels(req, res) {
    try {
      if (typeof creds.ready === "function") await creds.ready(30000);
      const json = await creds.getModelsJson();
      sendJson(res, 200, json, cors);
    } catch (e) {
      logger.warn("http", "GET /v1/models 失败：" + ((e && e.message) || e));
      sendJson(res, 502, openAiError("Croli 模型目录不可用：" + ((e && e.message) || e), "upstream_error", "upstream_unavailable"), cors);
    }
  }

  async function handleChat(req, res) {
    const t0 = Date.now();
    const rid = res.__rid || crypto.randomUUID();
    const client = clientLabel(req);
    let body;
    let raw;
    try {
      raw = await readBody(req, cfg.max_body_bytes);
      body = JSON.parse(raw);
      if (!body || typeof body !== "object" || Array.isArray(body)) throw new Error("请求体必须是 JSON 对象");
    } catch (e) {
      const status = Number(e && e.status) || 400;
      sendJson(res, status, openAiError("请求体无效：" + ((e && e.message) || e), "invalid_request_error", e.code || null), cors);
      return;
    }
    if (!body.model || typeof body.model !== "string") {
      sendJson(res, 400, openAiError("缺少 model", "invalid_request_error", "missing_model"), cors);
      return;
    }
    if (cfg.strip_codex_preamble && stripCodexPreamble(body)) {
      logger.info("http", "已移除请求中的 Codex 身份系统提示词");
    }
    const model = body.model.trim().slice(0, 200);
    const stream = body.stream === true;
    if (stream && (!body.stream_options || typeof body.stream_options !== "object")) {
      body.stream_options = { include_usage: true };
    } else if (stream && body.stream_options && body.stream_options.include_usage === undefined) {
      body.stream_options.include_usage = true;
    }
    const payload = JSON.stringify(body);

    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(new Error("上游请求超时")), Math.max(30000, Number(cfg.request_timeout_ms) || 600000));
    let clientGone = false;
    const onClose = () => {
      if (!res.writableEnded) {
        clientGone = true;
        ac.abort(new Error("客户端断开"));
      }
    };
    res.on("close", onClose);

    let upstream;
    try {
      upstream = await fetchUpstream(`${upstreamBase()}/chat/completions`, payload, stream, ac.signal);
    } catch (e) {
      clearTimeout(timer);
      res.off("close", onClose);
      const msg = clientGone ? "客户端提前断开" : "连接 Croli 上游失败：" + ((e && e.message) || e);
      logger.warn("upstream", msg + " · model=" + model);
      if (!clientGone) sendJson(res, clientGone ? 499 : 502, openAiError(msg, "upstream_error", "upstream_unavailable"), cors);
      record({ rid, t0, ttft: 0, status: clientGone ? 499 : 0, ok: false, stream, requestModel: model, upstreamModel: "", usageObj: null, body, responseText: "", error: msg, client });
      return;
    }

    if (upstream.status >= 400) {
      const text = await upstream.text().catch(() => "");
      clearTimeout(timer);
      res.off("close", onClose);
      let out = text;
      try { JSON.parse(text); } catch {
        out = JSON.stringify(openAiError(truncate(text || `上游 HTTP ${upstream.status}`, 800), "upstream_error", "upstream_http_" + upstream.status));
      }
      logger.warn("upstream", `上游 HTTP ${upstream.status} · model=${model} · ${truncate(text, 300)}`);
      record({ rid, t0, ttft: 0, status: upstream.status, ok: false, stream, requestModel: model, upstreamModel: "", usageObj: null, body, responseText: "", error: truncate(text, 400), client });
      sendText(res, upstream.status, out, { "Content-Type": upstream.headers.get("content-type") || "application/json; charset=utf-8", ...cors });
      return;
    }

    if (!stream) {
      const text = await upstream.text().catch(() => "");
      clearTimeout(timer);
      res.off("close", onClose);
      let json = null;
      try { json = JSON.parse(text); } catch { /* 上游返回非 JSON 时原样转发 */ }
      const u = json ? usageFrom(json) : null;
      const upstreamModel = json && json.model ? String(json.model) : "";
      const responseText = json && json.choices && json.choices[0] && json.choices[0].message ? textOf(json.choices[0].message.content) : "";
      const ok = upstream.ok && !!json;
      record({ rid, t0, ttft: 0, status: upstream.status, ok, stream: false, requestModel: model, upstreamModel, usageObj: u, body, responseText, error: ok ? "" : truncate(text, 400), client });
      sendText(res, upstream.status, text, {
        "Content-Type": upstream.headers.get("content-type") || "application/json; charset=utf-8",
        ...cors,
      });
      return;
    }

    // ---- 流式 ----
    res.writeHead(upstream.status, {
      "Content-Type": upstream.headers.get("content-type") || "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      "Connection": "keep-alive",
      "X-Accel-Buffering": "no",
      ...cors,
    });
    if (typeof res.flushHeaders === "function") res.flushHeaders();

    let usageObj = null;
    let upstreamModel = "";
    let responseText = "";
    let ttft = 0;
    let sawDone = false;
    let streamError = "";
    const parser = createSseParser(({ data }) => {
      if (data === "[DONE]") { sawDone = true; return; }
      let obj;
      try { obj = JSON.parse(data); } catch { return; }
      const u = usageFrom(obj);
      if (u) usageObj = u;
      if (obj.model) upstreamModel = String(obj.model);
      const choice = obj.choices && obj.choices[0];
      if (choice && choice.delta) {
        const piece = textOf(choice.delta.content) + textOf(choice.delta.reasoning_content);
        if (piece) {
          responseText += piece;
          if (!ttft) ttft = Date.now() - t0;
        }
      }
      // Responses API 风格（如果客户端经通用路径打进来）
      if (obj.type === "response.output_text.delta" && typeof obj.delta === "string") {
        responseText += obj.delta;
        if (!ttft) ttft = Date.now() - t0;
      }
    });

    const decoder = new TextDecoder("utf-8");
    const reader = upstream.body.getReader();
    let lastWrite = Date.now();
    const pingMs = Math.max(0, Number(cfg.sse_ping_ms) || 0);
    const pingTimer = pingMs > 0 ? setInterval(() => {
      try {
        if (res.writableEnded || Date.now() - lastWrite < pingMs) return;
        res.write(": ping\n\n");
        lastWrite = Date.now();
      } catch { /* ignore */ }
    }, Math.max(500, Math.floor(pingMs / 3))) : null;
    if (pingTimer && pingTimer.unref) pingTimer.unref();

    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value || !value.byteLength) continue;
        lastWrite = Date.now();
        if (res.write(value) === false) {
          await Promise.race([once(res, "drain"), once(res, "close")]);
          if (res.destroyed) break;
        }
        parser.push(decoder.decode(value, { stream: true }));
      }
      parser.push(decoder.decode());
      parser.end();
    } catch (e) {
      streamError = clientGone ? "客户端提前断开" : String((e && e.message) || e);
    } finally {
      clearInterval(pingTimer);
      clearTimeout(timer);
      res.off("close", onClose);
      try { await reader.cancel(); } catch { /* ignore */ }
    }

    try { if (!res.writableEnded) res.end(); } catch { /* ignore */ }
    // 客户端提前断开（例如 Magpie 的 provider test 拿到首帧就收工）不代表这次模型调用没发生：
    // 只要上游已经返回正文或 usage，就按实际返回记账（缺 usage 时按正文估算），状态仍记为 200。
    const produced = responseText.length > 0 || !!usageObj;
    const ok = upstream.ok && (sawDone || produced) && (!streamError || clientGone);
    if (!sawDone && !streamError && responseText.length === 0) {
      // 上游一句话都没回就结束：记为失败，不让面板把空流算成成功
      streamError = "上游流在没有正文的情况下结束";
    }
    record({
      rid, t0, ttft, status: upstream.status, ok, stream: true,
      requestModel: model, upstreamModel, usageObj, body, responseText,
      error: clientGone ? "客户端提前断开（已按实际返回记账）" : streamError, client,
    });
  }

  function payloadModel(payload) {
    try { return String((JSON.parse(payload) || {}).model || ""); } catch { return ""; }
  }

  async function handleGeneric(req, res, url) {
    const t0 = Date.now();
    const rid = res.__rid || crypto.randomUUID();
    const client = clientLabel(req);
    let payload = null;
    if (req.method !== "GET" && req.method !== "HEAD") {
      try { payload = await readBody(req, cfg.max_body_bytes); } catch (e) {
        sendJson(res, Number(e && e.status) || 400, openAiError((e && e.message) || "请求体无效"), cors);
        return;
      }
      if (payload && cfg.strip_codex_preamble) {
        try {
          const obj = JSON.parse(payload);
          if (obj && typeof obj === "object" && stripCodexPreamble(obj)) {
            payload = JSON.stringify(obj);
            logger.info("http", "已移除通用请求中的 Codex 身份提示词");
          }
        } catch { /* 非 JSON 原样转发 */ }
      }
    }
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(new Error("上游请求超时")), Math.max(30000, Number(cfg.request_timeout_ms) || 600000));
    let upstream;
    try {
      await (typeof creds.ready === "function" ? creds.ready(90000) : Promise.resolve());
      const wantStream = String(req.headers.accept || "").toLowerCase().includes("text/event-stream");
      // upstreamBase 已带 /v1，url.pathname 也带 /v1；这里只拼后缀，避免 /v1/v1。
      const suffix = url.pathname.replace(/^\/v1(?=\/|$)/, "") + (url.search || "");
      const targetUrl = upstreamBase() + suffix;
      const headers = await upstreamHeaders({ method: req.method, url: targetUrl, body: payload, stream: wantStream });
      // 不把客户端的 content-type 原样透传：统一按 JSON 发，避免 boundary/charset 携带指纹。
      if (payload != null && !headers["content-type"] && !headers["Content-Type"]) headers["content-type"] = "application/json";
      upstream = await fetch(targetUrl, {
        method: req.method,
        headers,
        body: payload == null ? undefined : payload,
        signal: ac.signal,
      });
    } catch (e) {
      clearTimeout(timer);
      sendJson(res, 502, openAiError("连接 Croli 上游失败：" + ((e && e.message) || e), "upstream_error", "upstream_unavailable"), cors);
      return;
    }
    clearTimeout(timer);
    res.writeHead(upstream.status, {
      "Content-Type": upstream.headers.get("content-type") || "application/octet-stream",
      "Cache-Control": "no-store",
      ...cors,
    });
    try {
      const reader = upstream.body.getReader();
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (res.write(value) === false) {
          await Promise.race([once(res, "drain"), once(res, "close")]);
          if (res.destroyed) break;
        }
      }
    } catch { /* ignore */ }
    try { res.end(); } catch { /* ignore */ }
    logger.info("http", `${req.method} ${url.pathname} → ${upstream.status} ${Date.now() - t0}ms client=${client} rid=${rid}`);
  }

  async function handle(req, res, url) {
    // 兼容只配置 responses 基址（http://127.0.0.1:7866）的 Magpie：它请求 /responses。
    if (url.pathname === "/responses" || url.pathname.startsWith("/responses/")) {
      if (req.method === "OPTIONS") {
        res.writeHead(204, cors);
        res.end();
        return true;
      }
      if (!authorized(req)) {
        sendJson(res, 401, openAiError("API key 无效。请使用本面板生成的网关 Key（Authorization: Bearer …）。", "invalid_request_error", "invalid_api_key"), cors);
        return true;
      }
      await handleGeneric(req, res, url);
      return true;
    }
    if (!url.pathname.startsWith("/v1/")) return false;
    if (req.method === "OPTIONS") {
      res.writeHead(204, cors);
      res.end();
      return true;
    }
    if (!authorized(req)) {
      sendJson(res, 401, openAiError("API key 无效。请使用本面板生成的网关 Key（Authorization: Bearer …）。", "invalid_request_error", "invalid_api_key"), cors);
      return true;
    }
    if (url.pathname === "/v1/models" && (req.method === "GET" || req.method === "HEAD")) {
      await handleModels(req, res);
      return true;
    }
    if (url.pathname === "/v1/chat/completions" && req.method === "POST") {
      await handleChat(req, res);
      return true;
    }
    if (req.method === "POST" || req.method === "GET") {
      await handleGeneric(req, res, url);
      return true;
    }
    sendJson(res, 405, openAiError("method not allowed"), cors);
    return true;
  }

  return { handle, givenKey, authorized };
}
