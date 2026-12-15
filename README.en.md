# 🛰️ CroliGate

> **CroliGate — turn Croli's free model pool into your own OpenAI-compatible gateway.** One-command Croli startup, device-signed direct access to the free pool, live usage ledger, and one-click Magpie integration.

**English** | [简体中文](README.md)

[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)
[![Node.js](https://img.shields.io/badge/Node.js-%E2%89%A520.11-339933?logo=node.js&logoColor=white)](https://nodejs.org/)
[![Platform](https://img.shields.io/badge/platform-Windows-0078D6?logo=windows&logoColor=white)](#)
[![Zero dependencies](https://img.shields.io/badge/dependencies-0-brightgreen)](#)

CroliGate wraps the OpenAI-compatible free pool exposed by the local Croli client into a manageable reverse-proxy gateway: **launch Croli on service start → read Croli's login state and device key → fetch `csk_` and the upstream base URL from the free pool → start the management gateway.** It records model usage only, and can be wired into Magpie with one click.

The scope is deliberately narrow: start Croli, obtain the token, run the gateway, track usage, integrate Magpie. No account pools, no check-ins, no credit farming, no model health sweeps.

---

## 1. Startup flow

```bash
# Build the osview helper components first (needs the VS2022 Build Tools C++ toolchain):
build.cmd

# Or just double-click install.cmd on Windows to install per-user autostart and start it
# (equivalent to: npm run service:install)
install.cmd

# Run in the foreground instead:
npm start                # = node server.js

# Other service commands:
npm run service:status   # process / port / health
npm run service:stop
npm run service:uninstall
```

`stop.cmd` stops the gateway/panel as well as Croli, croli-server and procwatch. If you do not want it to start on next login, run `npm run service:uninstall` afterwards.

The first launch creates `config.json` (with a random gateway key), `data/upstream.json` and, after the first request, `data/usage.json`. Then open `http://127.0.0.1:7866/`.

```
node server.js
  │
  ├─ 1. Run the start script (defaults to the bundled osview\start-all.cmd;
  │      config.json can point it back at D:\app\Croli\_osview\start-all.cmd)
  │      The gateway sets CROLI_GATEWAY=1: only procwatch / Croli are started,
  │      the standalone unauthenticated 8902 osview HTTP page is not
  │
  ├─ 2. Wait for the Croli local endpoint (reads %APPDATA%\Croli\cli\endpoint-*.json and probes it)
  │      The Croli inspection UI is served by the gateway itself, no 8902 needed
  │
  ├─ 3. Fetch the free-pool token and upstream base URL (direct auth)
  │      · Reads the Clerk session from %APPDATA%\Croli\auth.json; refreshes it when
  │        it is close to expiry and writes the result only to data/croli-session.json,
  │        never overwriting the official client's file
  │      · GET https://api.croli.net/relay/api/relay/search returns the
  │        deepseek-free-pool sk (csk_…) and url (https://ds.croli.net/v1)
  │      · Reads the P-256 device key from the Windows Credential Manager entry
  │        secret:free-device-key.croli and derives x-croli-device-id/timestamp/nonce/signature
  │      · Probes {url}/models with the signed headers; on success writes data/upstream.json
  │
  └─ 4. Start the management gateway (default http://127.0.0.1:7866)
```

Every start re-fetches the token by default. With `croli.reuse_cache=true`, the gateway first reuses `data/upstream.json` when the cached endpoint pid/url still matches the running Croli instance, verifies it with a signed probe, and only re-fetches on failure. The initial fetch usually takes 5–15 seconds depending on Croli and relay latency. The panel's “Refresh Croli token” button triggers it on demand.

Requests to `ds.croli.net` are signed per request (fresh timestamp/nonce each time):

```text
canonical = METHOD + "\n" + PATH + "\n" + unix_ts + "\n" + nonce32hex
          + "\n" + sha256(body bytes) + "\n" + sha256(sk)
signature = base64url(DER ECDSA P-256 / SHA-256)
```

### Proxy prerequisite

Croli sign-in and the free model service need working outbound access. With Clash Verge, for example, set `mixed-port: 7890`, point the system proxy at `127.0.0.1:7890`, and keep `proxyHide` set to `false` in `_osview/spoof.json` so Croli picks up the system proxy. Setting it to `true` makes Croli bypass the system proxy and rely on Clash TUN instead (TUN must be enabled).

---

## 2. Panel

Open `http://127.0.0.1:7866/`:

| Tab | Contents |
| --- | --- |
| Overview | Gateway/upstream state, startup flow, today's KPIs, recent calls |
| Usage | 7/14/30/90-day requests, input/output/cached tokens, per-day, per-model and recent-request detail, JSON/CSV export |
| Magpie | Integration state, one-click connect/update/remove, copyable manual command, model list |
| Croli inspection | The embedded `_osview` features (device fingerprint, injection, events) behind the same panel login; can re-run `start-all.cmd` |
| Logs | sys / croli / auth / http / upstream / magpie / usage channels |

**The panel requires login.** The initial password is `panel.password` in `config.json`; the gateway `api_key` also works. `npm run panel:password` prints it and `npm run panel:password -- reset` rotates it. Sessions are HttpOnly + SameSite=Strict signed cookies; unauthenticated `/panel/api/*` calls return 401 and pages redirect to `/login`.

**Usage only.** Each record stores timestamp, model, status, prompt/completion/cached tokens, latency, time-to-first-token, client UA and request id. **No prompt, messages or response bodies are ever stored.**

---

## 3. OpenAI-compatible API

The gateway key is generated on first start, stored as `api_key` in `config.json`, and copyable from the panel.

```bash
# Models
curl http://127.0.0.1:7866/v1/models \
  -H "Authorization: Bearer sk-croli-..."

# Chat
curl http://127.0.0.1:7866/v1/chat/completions \
  -H "Authorization: Bearer sk-croli-..." \
  -H "Content-Type: application/json" \
  -d '{"model":"DeepSeek-V4.1-Flash","messages":[{"role":"user","content":"hello"}],"stream":true}'
```

- `POST /v1/responses`: Responses API compatible; also accepts the `/responses` alias Magpie sends when only a base URL is configured.
- `GET /v1/models`: passes through the upstream model catalog.
- `POST /v1/chat/completions`: streaming and non-streaming; streaming requests get `stream_options.include_usage` and usage is read from the final frame.
- Other `/v1/*` paths: generic passthrough (no per-token accounting).
- `GET /healthz`: unauthenticated liveness probe.

### Auth and upstream requests

- The gateway key is a randomly generated `sk-croli-…` and is **completely independent of Croli's `csk_…` and the device private key**. The `csk_` lives only in `data/upstream.json`; it is never handed to clients and never logged (the panel shows a masked value).
- The gateway **forwards none of the caller's fingerprint headers** (`User-Agent`, `x-stainless-*`, `x-title`, `referer`, …). It uses the official client's Firefox 140 User-Agent and computes `x-croli-device-id / x-croli-timestamp / x-croli-nonce / x-croli-signature` from the current request body.
- `/panel/api/*` is loopback-only by default; every `/v1/*` call requires the Bearer gateway key.

---

## 4. Magpie integration

The panel's “Connect Magpie → Connect / Update” runs:

```text
D:\app\magpie\magpie.com provider add croli-local url=http://127.0.0.1:7866/v1 key=<gateway key> models=<model id list>
```

When the provider already exists it uses `provider set` to update URL, key and models. You can also run the command the panel copies for you.

After connecting:

```bash
magpie providers                 # croli-local should be listed
magpie provider show croli-local
magpie models                    # croli-local/... appears in the model list
```

Setting `magpie.auto_connect=true` in `config.json` re-connects/updates automatically on every gateway start.

---

## 5. Configuration

`config.json` is generated on first start (see `config.example.json`):

```json
{
  "server": {
    "host": "127.0.0.1",
    "port": 7866,
    "strip_codex_preamble": true
  },
  "osview": {
    "dir": ""
  },
  "croli": {
    "start_cmd": "",
    "croli_exe": "D:\\app\\Croli\\Croli.exe",
    "data_dir": "C:\\Users\\<you>\\AppData\\Roaming\\Croli",
    "reuse_cache": false
  },
  "magpie": {
    "cli": "D:\\app\\magpie\\magpie.com",
    "provider_id": "croli-local"
  }
}
```

When `osview.dir` and `croli.start_cmd` are empty the bundled `osview/` directory is used. The repository tracks only the osview sources, `start-all.cmd` and `build.cmd`; run `osview\build.cmd` once to produce `devicehook9.dll`, `launchinject.exe`, `procwatch.exe` and `injector.exe`. Croli is expected at `D:\app\Croli\Croli.exe`; override with `croli.croli_exe`.

Restart after editing. `data/upstream.json` holds the current free-pool URL and `csk_` key (not reused at startup while `reuse_cache=false`); `data/croli-session.json` exists only after the gateway refreshed the Clerk session; `data/usage.json` is the usage ledger. Use the panel's “Refresh Croli token” / “Restart Croli” when the pool key or device state changes.

With `server.strip_codex_preamble=true` the gateway removes system/developer messages (and the Responses `instructions`) that start with `You are Codex, an agent based on GPT-…` before forwarding. That is the identity preamble injected by Codex/OMP clients, not gateway content; turning it off forwards everything verbatim. Note that `gpt-6.1-sol` additionally carries roughly 4k tokens of Codex cache preamble below the gateway, which cannot be stripped here. For lightweight chat, prefer `gpt-5.6-luna` or `DeepSeek-V4.1-Flash`.

---

## 6. Layout

```
server.js              startup orchestration + HTTP entry point
src/croli.js           start-all.cmd / endpoint probing / direct credential orchestration / health checks
src/croli-auth.js      Croli session refresh / free-pool lookup / device key and request signing
src/proxy.js           OpenAI-compatible forwarding + SSE usage parsing
src/usage.js           usage ledger (per day / per model / recent requests)
src/panel.js           panel API, login and static pages
src/panel-auth.js      panel password / HMAC session cookie / login rate limiting
src/osview.js          embedded Croli _osview module (no 8902)
src/magpie.js          Magpie provider add/set/rm
osview/                Croli launch/injection helper sources, start-all.cmd, build.cmd (no DLL/EXE tracked)
public/                panel front end (including login.html)
scripts/               magpie-connect / magpie-status / service (autostart)
start.cmd              foreground start
build.cmd              build the osview helpers + run tests
install.cmd            build missing helpers + install per-user autostart and start
install-service.cmd    compatibility alias for install.cmd
data/                  runtime output: upstream.json, croli-session.json, usage.json, logs/
```

---

## 7. Notes

- Binds `127.0.0.1` only. The panel still requires login locally. For LAN access, change `server.host`, keep the login, and add a firewall or reverse proxy.
- The `_osview` features are embedded in the gateway: `start-all.cmd` starts only procwatch/Croli and no longer starts or opens the standalone 8902 osview HTTP page. The only HTTP surface is the gateway on `7866`, behind one panel login.
- The upstream key lives only in the local `data/upstream.json`; the panel and logs show masked values.
- Rotate `api_key` in `config.json` and restart if the gateway key leaks, then re-sync Magpie from the panel.
- **Direct auth failures**: confirm the Croli client is signed in (`%APPDATA%\Croli\auth.json` exists and can be refreshed) and that Windows Credential Manager still has `secret:free-device-key.croli`. Reinstalling or removing the Croli device requires restarting the gateway so it re-reads the key.
- **Magpie 502 / `dial tcp 127.0.0.1:7866: connectex: No connection could be made`**: the gateway process is not running; the upstream is not refusing you. Double-click `install-service.cmd` or run `npm run service:install` to keep it resident, then confirm `health.ok=true` with `npm run service:status`.
- **Upstream `free model service unreachable` 502/503**: a temporary Croli server-side outage, not a local gateway or auth error. The gateway will not restart Croli or drop the current credential because of it; requests wait for the credential refresh during a brief outage.
- **Croli hung or suspended**: after `recover_after_failures` consecutive health failures (2 by default) the gateway kills the Croli process tree and re-runs `start-all.cmd`. The overview tab also has a “Restart Croli” button. `start-all.cmd` starts Croli first and procwatch second so procwatch's 50 ms polling cannot race launchinject and leave the process suspended.
- `gpt-6.1-sol` with `reasoning_effort: "xhigh"` has been verified end to end through both the gateway and Magpie (HTTP 200). If you get a 502, check first whether the Magpie log shows `127.0.0.1:7866` refusing the connection.

---

## 8. Credits

- **angy76306-cmyk** — project owner and maintainer; reviewed and accepted the implementation.
- **DeepSeek** — AI coding assistant that generated and debugged the code. Assistance is acknowledged; copyright and authorship remain with the project owner.

## 9. License

[MIT](LICENSE) © 2026 angy76306-cmyk
