// injector.exe <pid|进程名> <dll路径>
#include <windows.h>
#include <tlhelp32.h>
#include <cstdio>
#include <cstring>
#include <cwchar>

static DWORD FindByName(const wchar_t* name) {
  HANDLE snap = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
  if (snap == INVALID_HANDLE_VALUE) return 0;
  PROCESSENTRY32W pe{ sizeof(pe) };
  DWORD pid = 0;
  if (Process32FirstW(snap, &pe)) {
    do { if (_wcsicmp(pe.szExeFile, name) == 0) { pid = pe.th32ProcessID; break; } } while (Process32NextW(snap, &pe));
  }
  CloseHandle(snap);
  return pid;
}

int wmain(int argc, wchar_t** argv) {
  if (argc < 3) { wprintf(L"usage: injector.exe <pid|name.exe> <dll>\n"); return 2; }
  DWORD pid = 0;
  if (iswdigit(argv[1][0])) pid = (DWORD)_wtoi(argv[1]);
  else pid = FindByName(argv[1]);
  if (!pid) { wprintf(L"process not found: %s\n", argv[1]); return 3; }

  HANDLE p = OpenProcess(PROCESS_CREATE_THREAD | PROCESS_QUERY_INFORMATION | PROCESS_VM_OPERATION | PROCESS_VM_WRITE | PROCESS_VM_READ, FALSE, pid);
  if (!p) { wprintf(L"OpenProcess failed %lu (需要同权限/管理员)\n", GetLastError()); return 4; }

  size_t bytes = (wcslen(argv[2]) + 1) * sizeof(wchar_t);
  void* mem = VirtualAllocEx(p, nullptr, bytes, MEM_COMMIT | MEM_RESERVE, PAGE_READWRITE);
  if (!mem) { wprintf(L"VirtualAllocEx failed %lu\n", GetLastError()); return 5; }
  WriteProcessMemory(p, mem, argv[2], bytes, nullptr);

  HMODULE k32 = GetModuleHandleW(L"kernel32.dll");
  auto load = (LPTHREAD_START_ROUTINE)GetProcAddress(k32, "LoadLibraryW");
  HANDLE t = CreateRemoteThread(p, nullptr, 0, load, mem, 0, nullptr);
  if (!t) { wprintf(L"CreateRemoteThread failed %lu\n", GetLastError()); return 6; }
  WaitForSingleObject(t, 8000);
  DWORD code = 0; GetExitCodeThread(t, &code);
  wprintf(L"injected pid=%lu dll=%s remote-hmodule=0x%llx\n", pid, argv[2], (unsigned long long)code);
  return code ? 0 : 7;
}
