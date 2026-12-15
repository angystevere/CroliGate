// 查看管理网关与 Magpie 的接入状态。
// 用法：npm run magpie:status
import { panelFetch } from "./_panel-client.mjs";

const r = await panelFetch("/panel/api/magpie/status");
const text = await r.text();
if (!r.ok) {
  console.error("读取失败：", text);
  process.exit(1);
}
console.log(text);
