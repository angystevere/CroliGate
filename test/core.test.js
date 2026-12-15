import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import os from "node:os";
import fs from "node:fs";
import crypto from "node:crypto";
import { deviceSignHeaders, identityFromPkcs8, isValidCredential, selectPoolResource } from "../src/croli-auth.js";
import { UsageTracker, viewBucket } from "../src/usage.js";
import { createSseParser, normalizeUsage, stripCodexPreamble } from "../src/proxy.js";
import { hostCheck, estimateTokens } from "../src/util.js";

test("deviceSignHeaders 按六行 canonical 生成可验证的设备签名", () => {
  const pair = crypto.generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const pkcs8 = pair.privateKey.export({ format: "der", type: "pkcs8" }).toString("base64");
  const identity = identityFromPkcs8(pkcs8);
  const jwk = pair.publicKey.export({ format: "jwk" });
  const raw = Buffer.concat([Buffer.from([4]), Buffer.from(jwk.x, "base64url"), Buffer.from(jwk.y, "base64url")]);
  assert.equal(identity.deviceId, crypto.createHash("sha256").update(raw).digest("hex"));

  const sk = "csk_" + "a".repeat(64);
  const body = JSON.stringify({ model: "m1", messages: [{ role: "user", content: "hi" }] });
  const headers = deviceSignHeaders({
    sk,
    method: "post",
    url: "https://ds.croli.net/v1/chat/completions?x=1",
    body,
    identity,
    now: () => 1700000000000,
    nonce: () => "0123456789abcdef0123456789abcdef",
  });
  assert.equal(headers["x-croli-timestamp"], "1700000000");
  assert.equal(headers["x-croli-nonce"], "0123456789abcdef0123456789abcdef");
  assert.equal(headers["x-croli-device-id"], identity.deviceId);
  const sha = (v) => crypto.createHash("sha256").update(v).digest("hex");
  const canonical = [
    "POST",
    "/v1/chat/completions",
    "1700000000",
    "0123456789abcdef0123456789abcdef",
    sha(Buffer.from(body, "utf8")),
    sha(Buffer.from(sk, "utf8")),
  ].join("\n");
  const sig = Buffer.from(headers["x-croli-signature"], "base64url");
  assert.equal(crypto.verify("sha256", Buffer.from(canonical), { key: identity.publicKey, dsaEncoding: "der" }, sig), true);
});

test("selectPoolResource 只接受 Croli 域名与合法 csk", () => {
  const pool = { resources: [{ id: "deepseek-free-pool", url: "https://ds.croli.net/v1/", sk: "csk_" + "b".repeat(64), models: ["m1"] }] };
  const picked = selectPoolResource(pool);
  assert.equal(picked.baseUrl, "https://ds.croli.net/v1");
  assert.equal(picked.models[0], "m1");
  assert.equal(isValidCredential(picked.key, picked.baseUrl), true);
  assert.throws(() => selectPoolResource({ resources: [{ id: "deepseek-free-pool", url: "https://evil.example/v1", sk: "csk_" + "b".repeat(64) }] }), /baseUrl/);
  assert.throws(() => selectPoolResource({ resources: [{ id: "deepseek-free-pool", url: "https://ds.croli.net/v1", sk: "bad" }] }), /key/);
});

test("UsageTracker 汇总、窗口、模型与最近请求", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "croli-usage-"));
  const u = new UsageTracker(dir, { retainDays: 30, recent: 10 });
  u.record({ model: "m1", ok: true, prompt_tokens: 100, completion_tokens: 20, total_tokens: 120, cached_tokens: 50, ms: 1000, ttft_ms: 100 });
  u.record({ model: "m2", ok: false, status: 500, prompt_tokens: 10, completion_tokens: 0, total_tokens: 10, ms: 500, error: "bad" });
  const s = u.snapshot(7);
  assert.equal(s.window.requests, 2);
  assert.equal(s.window.prompt_tokens, 110);
  assert.equal(s.window.completion_tokens, 20);
  assert.equal(s.window.cached_tokens, 50);
  assert.equal(s.models.length, 2);
  assert.equal(s.recent.length, 2);
  assert.equal(s.recent[0].model, "m2"); // 最新在前
  assert.equal(s.recent[1].model, "m1");
  assert.equal(viewBucket(u.byModel.m1).success_rate, 100);
  assert.equal(viewBucket(u.byModel.m1).cache_rate, 50);
  u.flush();
  const again = new UsageTracker(dir, { retainDays: 30, recent: 10 });
  assert.equal(again.totals.requests, 2);
  assert.equal(again.byModel.m1.prompt_tokens, 100);
});

test("createSseParser 处理跨 chunk 与 [DONE]", () => {
  const got = [];
  const p = createSseParser((f) => got.push(f.data));
  p.push('data: {"a":1}\n\ndata: {"b"');
  p.push(':2}\n\ndata: [DONE]\n\n');
  p.end();
  assert.deepEqual(got, ['{"a":1}', '{"b":2}', "[DONE]"]);
});

test("normalizeUsage 兼容 OpenAI / Anthropic / Responses 字段", () => {
  assert.deepEqual(normalizeUsage({ prompt_tokens: 10, completion_tokens: 3, total_tokens: 13, prompt_tokens_details: { cached_tokens: 4 }, completion_tokens_details: { reasoning_tokens: 2 } }), {
    prompt_tokens: 10, completion_tokens: 3, total_tokens: 13, cached_tokens: 4, reasoning_tokens: 2,
  });
  assert.deepEqual(normalizeUsage({ input_tokens: 8, output_tokens: 2, input_tokens_details: { cached_tokens: 3 } }), {
    prompt_tokens: 8, completion_tokens: 2, total_tokens: 10, cached_tokens: 3, reasoning_tokens: 0,
  });
});

test("hostCheck 只认本机 Host", () => {
  assert.equal(hostCheck("127.0.0.1:7866", { port: 7866 }).ok, true);
  assert.equal(hostCheck("localhost:7866", { port: 7866 }).ok, true);
  assert.equal(hostCheck("evil.example:7866", { port: 7866 }).ok, false);
  assert.equal(hostCheck("127.0.0.1:7867", { port: 7866 }).ok, false);
});

test("stripCodexPreamble 只剥离 Codex 身份提示词", () => {
  const body = {
    messages: [
      { role: "system", content: "You are Codex, an agent based on GPT-5. do things" },
      { role: "system", content: "Keep this ordinary system prompt" },
      { role: "user", content: "hi" },
    ],
    instructions: "You are Codex, an agent based on GPT-5. do things",
  };
  assert.equal(stripCodexPreamble(body), true);
  assert.equal(body.messages.length, 2);
  assert.equal(body.messages[0].content, "Keep this ordinary system prompt");
  assert.equal("instructions" in body, false);
  assert.equal(stripCodexPreamble({ messages: [{ role: "system", content: "normal" }] }), false);
});
test("estimateTokens 对中文给出非零保守值", () => {
  assert.ok(estimateTokens("你好世界") >= 2);
  assert.ok(estimateTokens("hello world") >= 2);
});
