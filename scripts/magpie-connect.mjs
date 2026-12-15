// 通过正在运行的管理网关，把本网关接入 Magpie。
// 用法：npm run magpie:connect
import { panelFetch } from "./_panel-client.mjs";

const r = await panelFetch("/panel/api/magpie/connect", {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: "{}",
});
const text = await r.text();
if (!r.ok) {
  console.error("接入失败：", text);
  process.exit(1);
}
console.log(text);
