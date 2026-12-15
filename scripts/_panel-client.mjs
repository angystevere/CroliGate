// 用 config.json 的面板密码登录本机管理网关，返回带 Cookie 的 fetch。
import { loadConfig } from "../src/config.js";

export function panelBase() {
  const cfg = loadConfig();
  return `http://127.0.0.1:${cfg.server.port}`;
}

export async function panelFetch(path, init = {}) {
  const cfg = loadConfig();
  const base = `http://127.0.0.1:${cfg.server.port}`;
  const password = String((cfg.panel && cfg.panel.password) || "");
  const login = await fetch(base + "/panel/api/login", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ password }),
  });
  if (!login.ok) throw new Error(`面板登录失败：HTTP ${login.status} ${await login.text()}`);
  const setCookie = login.headers.get("set-cookie") || "";
  const cookie = setCookie.split(";")[0];
  const headers = new Headers(init.headers || {});
  if (cookie) headers.set("Cookie", cookie);
  if (init.body && !headers.has("Content-Type")) headers.set("Content-Type", "application/json");
  return fetch(base + path, { ...init, headers });
}
