// procwatch.cpp — 50ms 轮询，新出现的 Croli 进程立刻注入 DLL（零依赖，无管理员）
#include <windows.h>
#include <tlhelp32.h>
#include <set>
#include <cstdio>
#include <string>

static std::set<DWORD> injected;

static bool Inject(DWORD pid, const wchar_t* dll) {
  HANDLE hp = OpenProcess(PROCESS_CREATE_THREAD | PROCESS_QUERY_INFORMATION | PROCESS_VM_OPERATION | PROCESS_VM_WRITE | PROCESS_VM_READ, FALSE, pid);
  if (!hp) return false;
  SIZE_T n = (wcslen(dll) + 1) * sizeof(wchar_t);
  void* remote = VirtualAllocEx(hp, nullptr, n, MEM_COMMIT | MEM_RESERVE, PAGE_READWRITE);
  bool ok = false;
  if (remote && WriteProcessMemory(hp, remote, (void*)dll, n, nullptr)) {
    HMODULE k32 = GetModuleHandleW(L"kernel32.dll");
    LPTHREAD_START_ROUTINE load = (LPTHREAD_START_ROUTINE)GetProcAddress(k32, "LoadLibraryW");
    HANDLE th = CreateRemoteThread(hp, nullptr, 0, load, remote, 0, nullptr);
    if (th) { WaitForSingleObject(th, 8000); ok = true; CloseHandle(th); }
  }
  CloseHandle(hp);
  return ok;
}

int wmain(int argc, wchar_t** argv) {
  wchar_t dll[MAX_PATH];
  if (argc >= 2) wcscpy_s(dll, argv[1]);
  else { GetModuleFileNameW(nullptr, dll, MAX_PATH); wchar_t* s = wcsrchr(dll, L'\\'); if (s) s[1] = 0; wcscat_s(dll, L"devicehook4.dll"); }
  wprintf(L"procwatch dll=%ls interval=50ms\n", dll);
  for (;;) {
    HANDLE snap = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
    if (snap != INVALID_HANDLE_VALUE) {
      PROCESSENTRY32W pe{}; pe.dwSize = sizeof(pe);
      if (Process32FirstW(snap, &pe)) do {
        const bool isServer = _wcsicmp(pe.szExeFile, L"croli-server.exe") == 0;
        const bool isCroli = _wcsicmp(pe.szExeFile, L"Croli.exe") == 0;
        if (isCroli) {
          // 只注入根进程（父进程不是 Croli.exe），渲染/GPU/utility 子进程不碰
          bool parentIsCroli = false;
          if (pe.th32ParentProcessID) {
            HANDLE ps = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, FALSE, pe.th32ParentProcessID);
            if (ps) { WCHAR pn[MAX_PATH]; DWORD sz = MAX_PATH; if (QueryFullProcessImageNameW(ps, 0, pn, &sz)) { const WCHAR* b = wcsrchr(pn, L'\\'); if (b && _wcsicmp(b + 1, L"Croli.exe") == 0) parentIsCroli = true; } CloseHandle(ps); }
          }
          if (parentIsCroli) continue;
        }
        if (isServer || isCroli) {
          DWORD pid = pe.th32ProcessID;
          if (!injected.count(pid)) {
            if (Inject(pid, dll)) { injected.insert(pid); wprintf(L"[hook] %ls pid=%lu\n", pe.szExeFile, pid); fflush(stdout); }
          }
        }
      } while (Process32NextW(snap, &pe));
      CloseHandle(snap);
    }
    Sleep(50);
  }
}
