// devicehook.dll — IAT hook 记录目标进程读取的 OS 设备指纹
#include <windows.h>
#include <string>
#include <vector>
#include <map>
#include <cstdio>
#include <cctype>

typedef LONG (WINAPI *PFN_RegQueryValueExW)(HKEY,LPCWSTR,LPDWORD,LPDWORD,LPBYTE,LPDWORD);
typedef UINT (WINAPI *PFN_GetSystemFirmwareTable)(DWORD,LPCSTR,PVOID,DWORD);
typedef BOOL (WINAPI *PFN_GetComputerNameExW)(int,LPWSTR,LPDWORD);
typedef void (WINAPI *PFN_GetSystemInfo)(LPSYSTEM_INFO);
typedef void (WINAPI *PFN_GetNativeSystemInfo)(LPSYSTEM_INFO);
typedef BOOL (WINAPI *PFN_GetVolumeInformationW)(LPCWSTR,LPWSTR,DWORD,LPDWORD,LPDWORD,LPDWORD,LPWSTR,DWORD);
typedef BOOL (WINAPI *PFN_CreateProcessW)(LPCWSTR,LPWSTR,LPSECURITY_ATTRIBUTES,LPSECURITY_ATTRIBUTES,BOOL,DWORD,LPVOID,LPCWSTR,LPSTARTUPINFOW,LPPROCESS_INFORMATION);

static PFN_RegQueryValueExW        o_RegQueryValueExW;
static PFN_GetSystemFirmwareTable  o_GetSystemFirmwareTable;
static PFN_GetComputerNameExW      o_GetComputerNameExW;
static PFN_GetSystemInfo           o_GetSystemInfo;
static PFN_GetNativeSystemInfo     o_GetNativeSystemInfo;
static PFN_GetVolumeInformationW   o_GetVolumeInformationW;
static PFN_CreateProcessW          o_CreateProcessW;

static HMODULE g_self;
static WCHAR g_log[MAX_PATH];
static CRITICAL_SECTION g_cs;
static bool g_spoofProxy = true;   // 默认隐藏代理设置
static std::map<std::wstring, std::wstring> g_regOverride;

static std::wstring ToW(const std::string& s) {
  if (s.empty()) return std::wstring();
  int n = MultiByteToWideChar(CP_UTF8, 0, s.c_str(), (int)s.size(), nullptr, 0);
  std::wstring w(n, 0);
  MultiByteToWideChar(CP_UTF8, 0, s.c_str(), (int)s.size(), &w[0], n);
  return w;
}
static std::wstring Lower(std::wstring w) { for (auto& c : w) c = (wchar_t)towlower(c); return w; }


static void LoadConfig() {
  wchar_t p[MAX_PATH]; GetModuleFileNameW(g_self, p, MAX_PATH);
  wchar_t* sl = wcsrchr(p, L'\\'); if (sl) sl[1] = 0;
  wcscat_s(p, L"spoof.json");
  HANDLE h = CreateFileW(p, GENERIC_READ, FILE_SHARE_READ, nullptr, OPEN_EXISTING, 0, nullptr);
  if (h == INVALID_HANDLE_VALUE) return;
  char buf[4096] = {0}; DWORD rd = 0;
  ReadFile(h, buf, sizeof(buf) - 1, &rd, nullptr); CloseHandle(h);
  std::string cfg(buf, rd), compact;
  for (char c : cfg) if (!isspace((unsigned char)c)) compact += c;
  if (compact.find("\"proxyHide\":false") != std::string::npos) g_spoofProxy = false;
  size_t rp = cfg.find("\"reg\"");
  if (rp != std::string::npos) {
    size_t lb = cfg.find('{', rp), rb = cfg.find('}', lb);
    if (lb != std::string::npos && rb != std::string::npos) {
      std::string body = cfg.substr(lb + 1, rb - lb - 1);
      size_t i = 0;
      while ((i = body.find('"', i)) != std::string::npos) {
        size_t ke = body.find('"', i + 1); if (ke == std::string::npos) break;
        std::string k = body.substr(i + 1, ke - i - 1);
        size_t colon = body.find(':', ke); if (colon == std::string::npos) break;
        size_t vs = body.find('"', colon); if (vs == std::string::npos) break;
        size_t ve = body.find('"', vs + 1); if (ve == std::string::npos) break;
        g_regOverride[Lower(ToW(k))] = ToW(body.substr(vs + 1, ve - vs - 1));
        i = ve + 1;
      }
    }
  }
}


static void Emit(const char* fn, const std::string& extra); // fwd

static bool InjectInto(HANDLE hProc, const WCHAR* dll) {
  SIZE_T n = (wcslen(dll) + 1) * sizeof(WCHAR);
  void* remote = VirtualAllocEx(hProc, nullptr, n, MEM_COMMIT | MEM_RESERVE, PAGE_READWRITE);
  if (!remote) return false;
  if (!WriteProcessMemory(hProc, remote, (void*)dll, n, nullptr)) return false;
  HMODULE k32 = GetModuleHandleW(L"kernel32.dll");
  LPTHREAD_START_ROUTINE load = (LPTHREAD_START_ROUTINE)GetProcAddress(k32, "LoadLibraryW");
  HANDLE th = CreateRemoteThread(hProc, nullptr, 0, load, remote, 0, nullptr);
  if (!th) return false;
  WaitForSingleObject(th, 15000);
  CloseHandle(th);
  return true;
}

static std::string Utf8(const std::wstring& w) {
  if (w.empty()) return std::string();
  int n = WideCharToMultiByte(CP_UTF8, 0, w.c_str(), (int)w.size(), nullptr, 0, nullptr, nullptr);
  std::string s(n, 0);
  WideCharToMultiByte(CP_UTF8, 0, w.c_str(), (int)w.size(), &s[0], n, nullptr, nullptr);
  return s;
}
static std::string Esc(const std::string& s) {
  std::string o; o.reserve(s.size() + 8);
  for (unsigned char c : s) {
    switch (c) {
      case '"': o += "\\\""; break;
      case '\\': o += "\\\\"; break;
      case '\n': o += "\\n"; break;
      case '\r': o += "\\r"; break;
      case '\t': o += "\\t"; break;
      default:
        if (c < 0x20) { char b[8]; sprintf_s(b, "\\u%04x", c); o += b; }
        else o += (char)c;
    }
  }
  return o;
}
static void Emit(const char* fn, const std::string& fields) {
  if (!g_log[0]) return;
  char head[256];
  SYSTEMTIME st; GetLocalTime(&st);
  sprintf_s(head, "{\"t\":\"%04d-%02d-%02dT%02d:%02d:%02d.%03d\",\"pid\":%lu,\"fn\":\"%s\"",
            st.wYear, st.wMonth, st.wDay, st.wHour, st.wMinute, st.wSecond, st.wMilliseconds,
            (unsigned long)GetCurrentProcessId(), fn);
  std::string line = head;
  line += fields; line += "}\n";
  EnterCriticalSection(&g_cs);
  HANDLE h = CreateFileW(g_log, FILE_APPEND_DATA, FILE_SHARE_READ | FILE_SHARE_WRITE, nullptr, OPEN_ALWAYS, FILE_ATTRIBUTE_NORMAL, nullptr);
  if (h != INVALID_HANDLE_VALUE) { DWORD w = 0; WriteFile(h, line.data(), (DWORD)line.size(), &w, nullptr); CloseHandle(h); }
  LeaveCriticalSection(&g_cs);
}

// HKEY -> \REGISTRY\MACHINE\...
static std::wstring KeyPath(HKEY h) {
  typedef LONG (NTAPI *PFN_NtQueryKey)(HANDLE, int, PVOID, ULONG, PULONG);
  static PFN_NtQueryKey p = (PFN_NtQueryKey)GetProcAddress(GetModuleHandleW(L"ntdll.dll"), "NtQueryKey");
  if (!p) return L"?";
  std::vector<BYTE> buf(8192);
  ULONG len = 0;
  LONG st = p(h, 3, buf.data(), (ULONG)buf.size(), &len);
  if (st < 0) { buf.resize(len ? len : 16384); st = p(h, 3, buf.data(), (ULONG)buf.size(), &len); }
  if (st < 0) return L"?";
  struct KNI { ULONG NameLength; WCHAR Name[1]; };
  KNI* k = (KNI*)buf.data();
  return std::wstring(k->Name, k->NameLength / sizeof(WCHAR));
}

static bool NameIs(LPCWSTR n, const wchar_t* lit) { return n && _wcsicmp(n, lit) == 0; }

static LONG WINAPI H_RegQueryValueExW(HKEY hKey, LPCWSTR lpValueName, LPDWORD r, LPDWORD t, LPBYTE d, LPDWORD cb) {
  if (g_spoofProxy) {
    std::wstring keyPath = KeyPath(hKey);
    if (keyPath.find(L"\\Internet Settings") != std::wstring::npos) {
      const bool isDword = NameIs(lpValueName, L"ProxyEnable") || NameIs(lpValueName, L"ProxyHttp1.1") || NameIs(lpValueName, L"MigrateProxy");
      const bool isStr = NameIs(lpValueName, L"ProxyServer") || NameIs(lpValueName, L"ProxyOverride") || NameIs(lpValueName, L"AutoConfigURL");
      if (isDword || isStr) {
        LONG st = 0;
        if (isDword) {
          const DWORD need = sizeof(DWORD);
          if (!d) { if (cb) *cb = need; }
          else if (cb && *cb < need) { *cb = need; st = ERROR_MORE_DATA; }
          else { *(DWORD*)d = 0; if (cb) *cb = need; if (t) *t = REG_DWORD; }
        } else {
          st = ERROR_FILE_NOT_FOUND; if (cb) *cb = 0;
        }
        std::string f = ",\"key\":\"" + Esc(Utf8(keyPath)) + "\",\"name\":\"" + Esc(Utf8(lpValueName ? lpValueName : L"")) + "\"";
        f += ",\"ret\":" + std::to_string(st) + ",\"spoof\":true";
        f += isDword ? ",\"value\":\"0（已隐藏）\"" : ",\"value\":\"（已隐藏）\"";
        Emit("RegQueryValueExW", f);
        return st;
      }
    }
  }
  if (!g_regOverride.empty() && lpValueName) {
    auto it = g_regOverride.find(Lower(std::wstring(lpValueName)));
    if (it != g_regOverride.end()) {
      const std::wstring& v = it->second;
      const DWORD need = (DWORD)((v.size() + 1) * sizeof(wchar_t));
      LONG sr = 0;
      if (!d) { if (cb) *cb = need; }
      else if (cb && *cb < need) { *cb = need; sr = ERROR_MORE_DATA; }
      else { memcpy(d, v.c_str(), need); if (cb) *cb = need; if (t) *t = REG_SZ; }
      std::string f = ",\"key\":\"" + Esc(Utf8(KeyPath(hKey))) + "\",\"name\":\"" + Esc(Utf8(lpValueName)) + "\"";
      f += ",\"ret\":" + std::to_string(sr) + ",\"spoof\":true,\"value\":\"" + Esc(Utf8(v)) + "\"";
      Emit("RegQueryValueExW", f);
      return sr;
    }
  }
  LONG st = o_RegQueryValueExW(hKey, lpValueName, r, t, d, cb);
  std::wstring path = KeyPath(hKey);
  std::string f = ",\"key\":\"" + Esc(Utf8(path)) + "\",\"name\":\"" + Esc(Utf8(lpValueName ? lpValueName : L"")) + "\"";
  f += ",\"ret\":" + std::to_string(st);
  if (t) f += ",\"type\":" + std::to_string(*t);
  if (cb) f += ",\"size\":" + std::to_string(*cb);
  if (st == 0 && d && t && (*t == REG_SZ || *t == REG_EXPAND_SZ)) {
    std::wstring w((const wchar_t*)d, cb ? (*cb / sizeof(wchar_t)) : 0);
    while (!w.empty() && w.back() == 0) w.pop_back();
    f += ",\"value\":\"" + Esc(Utf8(w)) + "\"";
  } else if (st == 0 && d && cb && *cb > 0 && (*cb % 2) == 0) {
    std::wstring w((const wchar_t*)d, *cb / sizeof(wchar_t));
    while (!w.empty() && w.back() == 0) w.pop_back();
    bool printable = !w.empty();
    for (wchar_t c : w) { if (c < 32 || c > 0x2ff) { printable = false; break; } }
    if (printable) f += ",\"value\":\"" + Esc(Utf8(w)) + "\"";
    else if (*cb <= 32) { std::string hex; for (DWORD i = 0; i < *cb; i++) { char b[4]; sprintf_s(b, "%02x", d[i]); hex += b; } f += ",\"hex\":\"" + hex + "\""; }
  } else if (st == 0 && d && cb && *cb <= 32) {
    std::string hex;
    for (DWORD i = 0; i < *cb; i++) { char b[4]; sprintf_s(b, "%02x", d[i]); hex += b; }
    f += ",\"hex\":\"" + hex + "\"";
  }
  Emit("RegQueryValueExW", f);
  return st;
}

static UINT WINAPI H_GetSystemFirmwareTable(DWORD provider, LPCSTR table, PVOID buf, DWORD size) {
  UINT st = o_GetSystemFirmwareTable(provider, table, buf, size);
  char id[5] = { (char)((provider >> 24) & 0xff), (char)((provider >> 16) & 0xff), (char)((provider >> 8) & 0xff), (char)(provider & 0xff), 0 };
  std::string f = ",\"provider\":\"" + Esc(std::string(id)) + "\",\"returned\":" + std::to_string(st);
  if (buf && st && st <= size) {
    // 抽 ASCII 字符串（SMBIOS 里就是厂商/型号/序列号）
    std::string s((const char*)buf, st), out; int n = 0;
    std::string cur;
    for (size_t i = 0; i <= s.size(); i++) {
      unsigned char c = i < s.size() ? (unsigned char)s[i] : 0;
      if (c >= 0x20 && c < 0x7f) cur += (char)c;
      else {
        if (cur.size() >= 4) { out += (out.empty() ? "" : "|") + cur; if (++n >= 24) { cur.clear(); break; } }
        cur.clear();
      }
    }
    f += ",\"strings\":\"" + Esc(out) + "\"";
  }
  Emit("GetSystemFirmwareTable", f);
  return st;
}

static BOOL WINAPI H_GetComputerNameExW(int fmt, LPWSTR buf, LPDWORD size) {
  BOOL st = o_GetComputerNameExW(fmt, buf, size);
  std::string f = ",\"fmt\":" + std::to_string(fmt) + ",\"ret\":" + std::to_string(st);
  if (st && buf) f += ",\"value\":\"" + Esc(Utf8(buf)) + "\"";
  Emit("GetComputerNameExW", f);
  return st;
}

static void FillSysInfo(const char* fn, LPSYSTEM_INFO si) {
  char b[256];
  sprintf_s(b, ",\"processors\":%lu,\"arch\":%u,\"level\":%u,\"revision\":%u,\"pageSize\":%lu",
            si->dwNumberOfProcessors, si->wProcessorArchitecture, si->wProcessorLevel, si->wProcessorRevision, si->dwPageSize);
  Emit(fn, b);
}
static void WINAPI H_GetSystemInfo(LPSYSTEM_INFO si) { o_GetSystemInfo(si); FillSysInfo("GetSystemInfo", si); }
static void WINAPI H_GetNativeSystemInfo(LPSYSTEM_INFO si) { o_GetNativeSystemInfo(si); FillSysInfo("GetNativeSystemInfo", si); }

static BOOL WINAPI H_GetVolumeInformationW(LPCWSTR root, LPWSTR vol, DWORD vs, LPDWORD serial, LPDWORD maxLen, LPDWORD flags, LPWSTR fs, DWORD fsn) {
  BOOL st = o_GetVolumeInformationW(root, vol, vs, serial, maxLen, flags, fs, fsn);
  std::string f = ",\"root\":\"" + Esc(Utf8(root ? root : L"")) + "\",\"ret\":" + std::to_string(st);
  if (st && serial) f += ",\"serial\":" + std::to_string(*serial);
  if (st && fs) f += ",\"fs\":\"" + Esc(Utf8(fs)) + "\"";
  Emit("GetVolumeInformationW", f);
  return st;
}


static BOOL WINAPI H_CreateProcessW(LPCWSTR app, LPWSTR cmd, LPSECURITY_ATTRIBUTES pa, LPSECURITY_ATTRIBUTES ta,
                                    BOOL inherit, DWORD flags, LPVOID env, LPCWSTR dir,
                                    LPSTARTUPINFOW si, LPPROCESS_INFORMATION pi) {
  if (!o_CreateProcessW) return FALSE;
  if (flags & (DEBUG_PROCESS | DEBUG_ONLY_THIS_PROCESS))
    return o_CreateProcessW(app, cmd, pa, ta, inherit, flags, env, dir, si, pi);
  // 只对 croli-server.exe 注入；渲染/GPU 等 Electron 子进程一律不碰（否则会被打崩）
  WCHAR exe[MAX_PATH] = {0};
  if (app) { const wchar_t* b = wcsrchr(app, L'\\'); wcsncpy_s(exe, b ? b + 1 : app, _TRUNCATE); }
  else if (cmd) {
    const wchar_t* s = cmd; while (*s == L' ') ++s;
    WCHAR tmp[MAX_PATH] = {0}; int n = 0;
    if (*s == L'"') { ++s; while (*s && *s != L'"' && n < MAX_PATH - 1) tmp[n++] = *s++; }
    else { while (*s && *s != L' ' && n < MAX_PATH - 1) tmp[n++] = *s++; }
    const wchar_t* b = wcsrchr(tmp, L'\\'); wcsncpy_s(exe, b ? b + 1 : tmp, _TRUNCATE);
  }
  const bool wantChild = (_wcsicmp(exe, L"croli-server.exe") == 0);
  if (!wantChild) return o_CreateProcessW(app, cmd, pa, ta, inherit, flags, env, dir, si, pi);
  const bool callerSuspended = (flags & CREATE_SUSPENDED) != 0;
  BOOL ok = o_CreateProcessW(app, cmd, pa, ta, inherit, flags | CREATE_SUSPENDED, env, dir, si, pi);
  if (ok && pi && pi->hProcess) {
    WCHAR self[MAX_PATH]; GetModuleFileNameW(g_self, self, MAX_PATH);
    if (InjectInto(pi->hProcess, self)) {
      char num[32]; sprintf_s(num, "%lu", pi->dwProcessId);
      Emit("child", std::string(",\"exe\":\"") + Esc(Utf8(std::wstring(app ? app : L""))) + "\",\"childPid\":" + num);
    }
    if (!callerSuspended) ResumeThread(pi->hThread);
  }
  return ok;
}

static bool PatchIAT(HMODULE mod, const char* dll, const char* fn, void* hook, void** orig) {
  auto base = (PBYTE)mod;
  auto dos = (PIMAGE_DOS_HEADER)base;
  if (dos->e_magic != IMAGE_DOS_SIGNATURE) return false;
  auto nt = (PIMAGE_NT_HEADERS)(base + dos->e_lfanew);
  auto& dir = nt->OptionalHeader.DataDirectory[IMAGE_DIRECTORY_ENTRY_IMPORT];
  if (!dir.VirtualAddress) return false;
  auto imp = (PIMAGE_IMPORT_DESCRIPTOR)(base + dir.VirtualAddress);
  for (; imp->Name; ++imp) {
    if (_stricmp((char*)(base + imp->Name), dll)) continue;
    auto thunk = (PIMAGE_THUNK_DATA)(base + imp->FirstThunk);
    auto oft = (PIMAGE_THUNK_DATA)(base + (imp->OriginalFirstThunk ? imp->OriginalFirstThunk : imp->FirstThunk));
    for (; thunk->u1.Function; ++thunk, ++oft) {
      if (oft->u1.Ordinal & IMAGE_ORDINAL_FLAG) continue;
      auto ibn = (PIMAGE_IMPORT_BY_NAME)(base + oft->u1.AddressOfData);
      if (strcmp((char*)ibn->Name, fn)) continue;
      DWORD old = 0;
      if (!VirtualProtect(&thunk->u1.Function, sizeof(void*), PAGE_READWRITE, &old)) return false;
      if (orig && !*orig) *orig = (void*)thunk->u1.Function;
      thunk->u1.Function = (ULONG_PTR)hook;
      VirtualProtect(&thunk->u1.Function, sizeof(void*), old, &old);
      return true;
    }
  }
  return false;
}

static DWORD WINAPI Worker(LPVOID) {
  Sleep(150);
  HMODULE exe = GetModuleHandleW(nullptr);
  PatchIAT(exe, "kernel32.dll", "CreateProcessW", (void*)H_CreateProcessW, (void**)&o_CreateProcessW);
  PatchIAT(exe, "advapi32.dll", "RegQueryValueExW", (void*)H_RegQueryValueExW, (void**)&o_RegQueryValueExW);
  PatchIAT(exe, "kernel32.dll", "GetSystemFirmwareTable", (void*)H_GetSystemFirmwareTable, (void**)&o_GetSystemFirmwareTable);
  PatchIAT(exe, "kernelbase.dll", "GetSystemFirmwareTable", (void*)H_GetSystemFirmwareTable, (void**)&o_GetSystemFirmwareTable);
  PatchIAT(exe, "kernel32.dll", "GetComputerNameExW", (void*)H_GetComputerNameExW, (void**)&o_GetComputerNameExW);
  PatchIAT(exe, "kernel32.dll", "GetSystemInfo", (void*)H_GetSystemInfo, (void**)&o_GetSystemInfo);
  PatchIAT(exe, "kernel32.dll", "GetNativeSystemInfo", (void*)H_GetNativeSystemInfo, (void**)&o_GetNativeSystemInfo);
  PatchIAT(exe, "kernel32.dll", "GetVolumeInformationW", (void*)H_GetVolumeInformationW, (void**)&o_GetVolumeInformationW);
  Emit("attach", std::string(",\"exe\":\"") + Esc(Utf8([&]{ wchar_t p[MAX_PATH]={0}; GetModuleFileNameW(nullptr,p,MAX_PATH); return std::wstring(p); }())) + "\"");
  return 0;
}

BOOL WINAPI DllMain(HMODULE h, DWORD reason, LPVOID) {
  if (reason == DLL_PROCESS_ATTACH) {
    g_self = h;
    DisableThreadLibraryCalls(h);
    InitializeCriticalSection(&g_cs);
    wchar_t p[MAX_PATH] = {0};
    GetModuleFileNameW(h, p, MAX_PATH);
    wchar_t* slash = wcsrchr(p, L'\\');
    if (slash) *(slash + 1) = 0;
    wcscpy_s(g_log, p); wcscat_s(g_log, L"os-events.jsonl");
    LoadConfig();
    LoadConfig();
    CreateThread(nullptr, 0, Worker, nullptr, 0, nullptr);
  } else if (reason == DLL_PROCESS_DETACH) {
    DeleteCriticalSection(&g_cs);
  }
  return TRUE;
}
