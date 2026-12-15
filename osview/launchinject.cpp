// launchinject.cpp — 以挂起方式启动目标进程，先注入 DLL，再放行
#include <windows.h>
#include <cstdio>
int wmain(int argc, wchar_t** argv) {
  if (argc < 2) { wprintf(L"usage: launchinject.exe <exe> [dll] [args...]\n"); return 2; }
  const wchar_t* exe = argv[1];
  static wchar_t dllBuf[MAX_PATH];
  const wchar_t* dll;
  int argStart = 3;
  if (argc >= 3) { dll = argv[2]; }
  else {
    GetModuleFileNameW(nullptr, dllBuf, MAX_PATH);
    wchar_t* slash = wcsrchr(dllBuf, L'\\'); if (slash) slash[1] = 0; else dllBuf[0] = 0;
    wcscat_s(dllBuf, L"devicehook4.dll");
    dll = dllBuf; argStart = 2;
  }
  wchar_t cmd[4096]; cmd[0] = 0; wcscat_s(cmd, L"\""); wcscat_s(cmd, exe); wcscat_s(cmd, L"\"");
  for (int i = argStart; i < argc; i++) { wcscat_s(cmd, L" "); wcscat_s(cmd, argv[i]); }
  STARTUPINFOW si{}; si.cb = sizeof(si); PROCESS_INFORMATION pi{};
  if (!CreateProcessW(exe, cmd, nullptr, nullptr, FALSE, CREATE_SUSPENDED, nullptr, nullptr, &si, &pi)) {
    wprintf(L"CreateProcess failed %lu\n", GetLastError()); return 3;
  }
  SIZE_T n = (wcslen(dll) + 1) * sizeof(wchar_t);
  void* remote = VirtualAllocEx(pi.hProcess, nullptr, n, MEM_COMMIT | MEM_RESERVE, PAGE_READWRITE);
  if (!remote || !WriteProcessMemory(pi.hProcess, remote, dll, n, nullptr)) { wprintf(L"write failed %lu\n", GetLastError()); TerminateProcess(pi.hProcess, 1); return 4; }
  HMODULE k32 = GetModuleHandleW(L"kernel32.dll");
  LPTHREAD_START_ROUTINE load = (LPTHREAD_START_ROUTINE)GetProcAddress(k32, "LoadLibraryW");
  HANDLE th = CreateRemoteThread(pi.hProcess, nullptr, 0, load, remote, 0, nullptr);
  if (!th) { wprintf(L"remote thread failed %lu\n", GetLastError()); TerminateProcess(pi.hProcess, 1); return 5; }
  WaitForSingleObject(th, 15000);
  DWORD code = 0; GetExitCodeThread(th, &code);
  ResumeThread(pi.hThread);
  wprintf(L"launched pid=%lu dll=%ls hmodule=0x%llx\n", pi.dwProcessId, dll, (unsigned long long)code);
  CloseHandle(th); CloseHandle(pi.hThread); CloseHandle(pi.hProcess);
  return 0;
}
