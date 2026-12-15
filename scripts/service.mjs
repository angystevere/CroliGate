// ============================================================
// service.mjs — 让管理网关常驻（当前用户登录启动，不需要管理员）
//   start-all.cmd 启动 Croli；本脚本只负责让 node server.js 常驻。
//   node scripts/service.mjs install|start|stop|status|uninstall
// ============================================================
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { execFileSync } from "node:child_process";
import { ROOT_DIR, loadConfig } from "../src/config.js";

const TASK = "CroliGate";
const cfg = loadConfig();
const PORT = cfg.server.port;
const NODE = process.execPath;
const SERVER = path.join(ROOT_DIR, "server.js");
const STARTUP_DIR = path.join(process.env.APPDATA || path.join(os.homedir(), "AppData", "Roaming"), "Microsoft", "Windows", "Start Menu", "Programs", "Startup");
const VBS = path.join(STARTUP_DIR, `${TASK}.vbs`);

function vbsContent() {
  const q = (s) => '"' + String(s).replace(/"/g, '""') + '"';
  return [
    "' CroliGate：登录后隐藏启动（由 install-service.cmd 生成）",
    "Set shell = CreateObject(\"WScript.Shell\")",
    `shell.CurrentDirectory = ${q(ROOT_DIR)}`,
    `shell.Run ${q(q(NODE) + " " + q(SERVER))}, 0, False`,
    "",
  ].join("\r\n");
}

function install() {
  fs.mkdirSync(STARTUP_DIR, { recursive: true });
  fs.writeFileSync(VBS, vbsContent(), "utf16le");
  console.log(`已写入开机启动项：${VBS}`);
  console.log(`启动命令：${NODE} ${SERVER}`);
  return start();
}

async function healthOk() {
  try {
    const r = await fetch(`http://127.0.0.1:${PORT}/healthz`, { signal: AbortSignal.timeout(2000) });
    return r.ok;
  } catch {
    return false;
  }
}

async function start() {
  if (!fs.existsSync(VBS)) {
    console.error("还没有安装开机启动项，请先执行：node scripts/service.mjs install");
    process.exit(1);
  }
  if (await healthOk()) {
    console.log(`网关已经在 127.0.0.1:${PORT} 运行，无需重复启动`);
    return;
  }
  execFileSync("wscript.exe", [VBS], { windowsHide: true, stdio: "ignore" });
  console.log(`已通过 wscript 隐藏启动 ${TASK}`);
}

function stop() {
  const script = `
$ErrorActionPreference = 'SilentlyContinue'
Get-CimInstance Win32_Process | Where-Object {
  $_.Name -eq 'node.exe' -and $_.CommandLine -match 'croli(?:gate|-anti-proxy-panel).*server\.js'
} | ForEach-Object { Stop-Process -Id $_.ProcessId -Force }
Write-Output 'stopped'
`;
  try {
    execFileSync("powershell.exe", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", script], { windowsHide: true, timeout: 15000 });
  } catch { /* ignore */ }
  console.log(`已停止 ${TASK} 的 node 进程（如果有）`);
}

function uninstall() {
  stop();
  try { fs.unlinkSync(VBS); console.log(`已删除开机启动项：${VBS}`); } catch { /* 不存在 */ }
}

async function status() {
  let health = null;
  try {
    const r = await fetch(`http://127.0.0.1:${PORT}/healthz`, { signal: AbortSignal.timeout(3000) });
    health = await r.json();
  } catch (e) {
    health = { ok: false, error: String((e && e.message) || e) };
  }
  console.log(JSON.stringify({
    installed: fs.existsSync(VBS),
    startup_file: VBS,
    port: PORT,
    health,
  }, null, 2));
}

const cmd = String(process.argv[2] || "").toLowerCase();
if (cmd === "install") await install();
else if (cmd === "start") await start();
else if (cmd === "stop") stop();
else if (cmd === "uninstall") uninstall();
else if (cmd === "status") await status();
else {
  console.log("用法：node scripts/service.mjs install|start|stop|status|uninstall");
  process.exit(1);
}
