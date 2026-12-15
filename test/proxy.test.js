import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { UsageTracker } from "../src/usage.js";
import { createProxy } from "../src/proxy.js";

function listen(server) {
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server.address().port)));
}

test("代理：鉴权、模型、非流式、流式与用量记账", async (t) => {
  let lastHeaders = null;
  const upstream = http.createServer(async (req, res) => {
    lastHeaders = req.headers;
    if (req.url === "/v1/models") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ object: "list", data: [{ id: "m1" }] }));
      return;
    }
    let body = "";
    for await (const chunk of req) body += chunk;
    const json = JSON.parse(body);
    if (json.stream) {
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.write(`data: ${JSON.stringify({ id: "x", model: "m1", choices: [{ delta: { content: "你" } }] })}\n\n`);
      res.write(`data: ${JSON.stringify({ id: "x", model: "m1", choices: [{ delta: { content: "好" }, finish_reason: "stop" }] })}\n\n`);
      res.write(`data: ${JSON.stringify({ id: "x", model: "m1", choices: [], usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7, prompt_tokens_details: { cached_tokens: 1 } } })}\n\n`);
      res.write("data: [DONE]\n\n");
      res.end();
      return;
    }
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({
      id: "x", object: "chat.completion", model: "m1",
      choices: [{ index: 0, message: { role: "assistant", content: "你好" }, finish_reason: "stop" }],
      usage: { prompt_tokens: 4, completion_tokens: 2, total_tokens: 6, prompt_tokens_details: { cached_tokens: 2 } },
    }));
  });
  const upPort = await listen(upstream);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "croli-proxy-"));
  const usage = new UsageTracker(dir, { retainDays: 7, recent: 10 });
  const creds = {
    get: () => ({ baseUrl: `http://127.0.0.1:${upPort}/v1`, key: "upstream-key" }),
    upstreamHeaders: async ({ method, body }) => ({
      "content-type": "application/json",
      accept: "application/json",
      "user-agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:140.0) Gecko/20100101 Firefox/140.0",
      authorization: "Bearer upstream-key",
      "x-croli-device-id": "device-1",
      "x-croli-signature": "sig-" + method + "-" + crypto.createHash("sha256").update(String(body ?? "")).digest("hex").slice(0, 8),
    }),
    getModelsJson: async () => ({ object: "list", data: [{ id: "m1" }] }),
    listChatModels: () => ["m1"],
  };
  const config = {
    api_key: "sk-test-key",
    server: { max_body_bytes: 1024 * 1024, sse_ping_ms: 0, request_timeout_ms: 30000 },
  };
  const proxy = createProxy({ config, creds, usage, logger: { info() {}, warn() {}, error() {}, debug() {} } });
  const gateway = http.createServer(async (req, res) => {
    const url = new URL(req.url, "http://x");
    if (!(await proxy.handle(req, res, url))) { res.writeHead(404); res.end(); }
  });
  const gwPort = await listen(gateway);
  t.after(async () => {
    usage.flush();
    await new Promise((r) => gateway.close(r));
    await new Promise((r) => upstream.close(r));
  });
  const base = `http://127.0.0.1:${gwPort}`;

  // 无鉴权
  let r = await fetch(base + "/v1/models");
  assert.equal(r.status, 401);

  // 模型
  r = await fetch(base + "/v1/models", { headers: { Authorization: "Bearer sk-test-key" } });
  assert.equal(r.status, 200);
  assert.equal((await r.json()).data[0].id, "m1");

  // 非流式
  r = await fetch(base + "/v1/chat/completions", {
    method: "POST",
    headers: { Authorization: "Bearer sk-test-key", "Content-Type": "application/json" },
    body: JSON.stringify({ model: "m1", messages: [{ role: "user", content: "hi" }] }),
  });
  assert.equal(r.status, 200);
  const j = await r.json();
  assert.equal(j.choices[0].message.content, "你好");
  assert.match(String(lastHeaders["user-agent"] || ""), /^Mozilla\/5\.0 .*Firefox\/140\.0$/);
  assert.equal(lastHeaders.authorization, "Bearer upstream-key");
  assert.equal(lastHeaders["x-croli-device-id"], "device-1");
  assert.match(String(lastHeaders["x-croli-signature"]), /^sig-POST-[0-9a-f]{8}$/);
  assert.equal(lastHeaders["x-stainless-lang"], undefined);

  // 流式
  r = await fetch(base + "/v1/chat/completions", {
    method: "POST",
    headers: { Authorization: "Bearer sk-test-key", "Content-Type": "application/json" },
    body: JSON.stringify({ model: "m1", messages: [{ role: "user", content: "hi" }], stream: true }),
  });
  assert.equal(r.status, 200);
  const sse = await r.text();
  assert.ok(sse.includes("data: [DONE]"));
  assert.ok(sse.includes('"content":"你"'));

  // 两条记录；流式 record 在 res.end 后同步完成
  assert.equal(usage.totals.requests, 2);
  assert.equal(usage.totals.prompt_tokens, 9);
  assert.equal(usage.totals.completion_tokens, 4);
  assert.equal(usage.totals.cached_tokens, 3);
  assert.equal(usage.byModel.m1.requests, 2);
});
