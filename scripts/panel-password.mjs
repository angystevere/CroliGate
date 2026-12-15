// 查看/重置管理面板登录密码。
// 用法：npm run panel:password          # 查看
//       npm run panel:password -- reset # 重置为新的随机密码
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { loadConfig, ROOT_DIR } from "../src/config.js";
import { readJson, writeJsonAtomic } from "../src/util.js";

const cfg = loadConfig();
if (String(process.argv[2] || "") === "reset") {
  const file = path.join(ROOT_DIR, "config.json");
  const raw = readJson(file, {}) || {};
  raw.panel = raw.panel || {};
  raw.panel.password = crypto.randomBytes(9).toString("base64url");
  writeJsonAtomic(file, raw);
  console.log("新面板密码：" + raw.panel.password);
} else {
  console.log("面板密码：" + cfg.panel.password);
  console.log("（也可以使用网关 API Key 登录）");
}
