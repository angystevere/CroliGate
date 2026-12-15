import test from "node:test";
import assert from "node:assert/strict";
import { PanelAuth } from "../src/panel-auth.js";

const logger = { warn() {}, info() {}, error() {}, debug() {} };
const config = {
  api_key: "sk-croli-" + "a".repeat(64),
  panel: { password: "test-password", session_secret: "s".repeat(64), session_hours: 1 },
};

test("PanelAuth 签发/校验会话 Cookie", () => {
  const auth = new PanelAuth({ config, logger });
  const { token } = auth.issue();
  const req = { headers: { cookie: `croli_panel=${encodeURIComponent(token)}` }, socket: { remoteAddress: "127.0.0.1" } };
  assert.equal(auth.isAuthed(req), true);
  assert.equal(auth.isAuthed({ headers: { cookie: "croli_panel=bad" }, socket: { remoteAddress: "127.0.0.1" } }), false);
  assert.equal(auth.checkPassword("test-password"), true);
  assert.equal(auth.checkPassword(config.api_key), true);
  assert.equal(auth.checkPassword("wrong"), false);
});

test("PanelAuth 登录失败限速", () => {
  const auth = new PanelAuth({ config, logger });
  const req = { headers: { cookie: "" }, socket: { remoteAddress: "10.0.0.9" } };
  for (let i = 0; i < 10; i++) { assert.equal(auth.rateLimited(req), false); auth.noteFailure(req); }
  assert.equal(auth.rateLimited(req), true);
  auth.noteSuccess(req);
  assert.equal(auth.rateLimited(req), false);
});
