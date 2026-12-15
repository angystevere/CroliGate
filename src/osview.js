// ============================================================
// osview.js — Croli _osview 功能内嵌到管理网关（不再依赖 8902）
//   /osview/           设备指纹观察页（需要面板登录）
//   /osview/api/*      原 8902 的 os-events / os-truth / inject / clear / export
// ============================================================
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { execFile } from "node:child_process";
import { sendJson, sendText, readBody, ROOT_DIR } from "./util.js";

function ps(script) {
  return new Promise((resolve) => {
    execFile("powershell.exe", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", script], {
      timeout: 30000,
      windowsHide: true,
    }, (e, stdout) => resolve(e ? null : stdout));
  });
}

function execFileP(file, args, timeout = 15000) {
  return new Promise((resolve) => {
    execFile(file, args, { timeout, windowsHide: true }, (e, stdout, stderr) => {
      resolve({ ok: !e, out: String(stdout || "").trim(), err: String(stderr || "").trim() || (e ? e.message : "") });
    });
  });
}

export function createOsview({ config, auth, logger }) {
  const cfg = config.osview || {};
  const configuredDir = String(cfg.dir || path.join(ROOT_DIR, "osview"));
  const bundledDir = path.join(ROOT_DIR, "osview");
  const dir = fs.existsSync(configuredDir) ? configuredDir : (fs.existsSync(bundledDir) ? bundledDir : configuredDir);
  const eventFile = String(cfg.event_file || path.join(dir, "os-events.jsonl"));
  const dll = String(cfg.dll || path.join(dir, "devicehook9.dll"));
  const injector = String(cfg.injector || path.join(dir, "injector.exe"));
  const publicFile = path.join(ROOT_DIR, "public", "osview.html");

  let truthCache = { at: 0, data: null };

  async function truth(refresh) {
    if (!refresh && truthCache.data && Date.now() - truthCache.at < 20000) return truthCache.data;
    const out = await ps([
      '$ErrorActionPreference="SilentlyContinue";',
      '$g=(Get-ItemProperty "HKLM:\\SOFTWARE\\Microsoft\\Cryptography").MachineGuid;',
      '$bb=Get-CimInstance Win32_BaseBoard|select -First 1;',
      '$bios=Get-CimInstance Win32_BIOS|select -First 1;',
      '$cs=Get-CimInstance Win32_ComputerSystem|select -First 1;',
      '$cpu=Get-CimInstance Win32_Processor|select -First 1;',
      '[ordered]@{MachineGuid=$g;BoardManufacturer=$bb.Manufacturer;BoardProduct=$bb.Product;BoardSerial=$bb.SerialNumber;',
      'BiosVersion=$bios.SMBIOSBIOSVersion;BiosSerial=$bios.SerialNumber;SystemManufacturer=$cs.Manufacturer;SystemModel=$cs.Model;',
      'Cpu=$cpu.Name;CpuCores=$cpu.NumberOfCores;ComputerName=$env:COMPUTERNAME;User=$env:USERNAME}|ConvertTo-Json -Compress'
    ].join(" "));
    let d = { ok: false };
    if (out) {
      try { d = JSON.parse(out.trim()); d.ok = true; }
      catch (e) { d = { ok: false, error: String(e.message) }; }
    }
    if (d.MachineGuid) {
      d.machineHash = crypto.createHash("sha256").update("croli-machine\n" + String(d.MachineGuid), "utf8").digest("hex");
    }
    if (d.ok) truthCache = { at: Date.now(), data: d };
    return d;
  }

  function readLog(limit) {
    if (!fs.existsSync(eventFile)) return [];
    const lines = fs.readFileSync(eventFile, "utf8").split("\n").filter(Boolean);
    const out = [];
    for (let i = lines.length - 1; i >= 0 && out.length < (limit || 400); i--) {
      try { out.push(JSON.parse(lines[i])); } catch { /* skip bad line */ }
    }
    return out;
  }

  async function inject(target) {
    if (!fs.existsSync(injector)) return { ok: false, err: "injector.exe 不存在：" + injector };
    if (!fs.existsSync(dll)) return { ok: false, err: "devicehook DLL 不存在：" + dll };
    return await execFileP(injector, [String(target || "croli-server.exe"), dll]);
  }

  async function status() {
    const exists = fs.existsSync(dir);
    return { ok: exists, dir, event_file: eventFile, dll, injector };
  }

  async function handle(req, res, url) {
    if (url.pathname !== "/osview" && !url.pathname.startsWith("/osview/")) return false;
    if (!auth.isAuthed(req)) {
      if (req.method === "GET" && !url.pathname.startsWith("/osview/api/")) {
        res.writeHead(302, { Location: "/login?next=" + encodeURIComponent(url.pathname + (url.search || "")) });
        res.end();
      } else {
        sendJson(res, 401, { ok: false, error: "请先登录管理面板", code: "unauthorized" });
      }
      return true;
    }

    const p = url.pathname;
    if (p === "/osview" || p === "/osview/") {
      let html;
      try { html = fs.readFileSync(publicFile, "utf-8"); }
      catch {
        sendText(res, 500, "osview.html 缺失");
        return true;
      }
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
      res.end(html);
      return true;
    }
    if (p === "/osview/api/os-events") {
      const recs = readLog(Number(url.searchParams.get("limit") || 400));
      const pids = new Set(recs.filter((r) => r.fn === "attach").map((r) => r.pid));
      const mg = recs.find((r) => r.fn === "RegQueryValueExW" && r.name === "MachineGuid" && r.value);
      const prod = recs.find((r) => r.fn === "RegQueryValueExW" && /^System(ProductName|Manufacturer)$/.test(r.name || "") && r.value);
      const derived = mg ? {
        at: mg.t,
        pid: mg.pid,
        machineGuid: mg.value,
        machineHash: crypto.createHash("sha256").update("croli-machine\n" + mg.value, "utf8").digest("hex"),
        product: prod ? prod.value : null,
      } : null;
      sendJson(res, 200, { records: recs, pids: [...pids], derived, file: eventFile });
      return true;
    }
    if (p === "/osview/api/os-truth") {
      sendJson(res, 200, await truth(url.searchParams.get("refresh") === "1"));
      return true;
    }
    if (p === "/osview/api/inject" && req.method === "POST") {
      let body = {};
      try { body = JSON.parse(await readBody(req, 1024 * 1024) || "{}"); } catch { /* ignore */ }
      sendJson(res, 200, await inject(body.target || "croli-server.exe"));
      return true;
    }
    if (p === "/osview/api/clear" && req.method === "POST") {
      try {
        fs.mkdirSync(path.dirname(eventFile), { recursive: true });
        fs.writeFileSync(eventFile, "");
        sendJson(res, 200, { ok: true });
      } catch (e) {
        sendJson(res, 500, { ok: false, error: String((e && e.message) || e) });
      }
      return true;
    }
    if (p === "/osview/api/export") {
      let data = Buffer.alloc(0);
      try { data = fs.readFileSync(eventFile); } catch { /* empty */ }
      res.writeHead(200, {
        "Content-Type": "application/jsonl",
        "Content-Disposition": "attachment; filename=os-events.jsonl",
        "Content-Length": data.length,
      });
      res.end(data);
      return true;
    }
    sendJson(res, 404, { ok: false, error: "not found: " + p });
    return true;
  }

  return { handle, status, truth, inject, readLog };
}
