#include "system_helpers.h"

#include "util.h"

#include <algorithm>
#include <cmath>
#include <cstdio>
#include <vector>

namespace {
std::vector<HWND> g_hiddenTaskbars;

bool IsTaskbarClass(const wchar_t* cls) {
  return wcscmp(cls, L"Shell_TrayWnd") == 0 || wcscmp(cls, L"Shell_SecondaryTrayWnd") == 0;
}

BOOL CALLBACK HideTaskbarProc(HWND hwnd, LPARAM lParam) {
  wchar_t cls[64] = {0};
  if (GetClassNameW(hwnd, cls, _countof(cls)) == 0 || !IsTaskbarClass(cls)) return TRUE;
  if (!IsWindowVisible(hwnd)) return TRUE;
  ShowWindowAsync(hwnd, SW_HIDE);
  if (lParam != 0) {
    if (std::find(g_hiddenTaskbars.begin(), g_hiddenTaskbars.end(), hwnd) == g_hiddenTaskbars.end()) {
      g_hiddenTaskbars.push_back(hwnd);
    }
  }
  return TRUE;
}

BOOL CALLBACK ShowTaskbarProc(HWND hwnd, LPARAM lParam) {
  wchar_t cls[64] = {0};
  if (GetClassNameW(hwnd, cls, _countof(cls)) == 0 || !IsTaskbarClass(cls)) return TRUE;
  ShowWindowAsync(hwnd, SW_SHOWNOACTIVATE);
  return TRUE;
}
}  // namespace

HostInfo GetHostInfo() {
  HostInfo info;
  {
    wchar_t buf[256] = {0};
    DWORD size = _countof(buf);
    if (!GetComputerNameExW(ComputerNameDnsHostname, buf, &size)) {
      size = _countof(buf);
      if (!GetComputerNameW(buf, &size)) buf[0] = 0;
    }
    info.hostname = WideToUtf8(buf);
  }
  {
    wchar_t buf[256] = {0};
    DWORD size = _countof(buf);
    if (!GetUserNameW(buf, &size)) buf[0] = 0;
    info.username = WideToUtf8(buf);
  }
  return info;
}

std::string WindowsVersionString() {
  DWORD major = 10, minor = 0, build = 0;
  using RtlGetVersionFn = LONG(WINAPI*)(OSVERSIONINFOW*);
  HMODULE ntdll = GetModuleHandleW(L"ntdll.dll");
  if (ntdll != nullptr) {
    auto fn = reinterpret_cast<RtlGetVersionFn>(GetProcAddress(ntdll, "RtlGetVersion"));
    if (fn != nullptr) {
      OSVERSIONINFOW version{};
      version.dwOSVersionInfoSize = sizeof(version);
      if (fn(&version) == 0) {
        major = version.dwMajorVersion;
        minor = version.dwMinorVersion;
        build = version.dwBuildNumber;
      }
    }
  }
  char buf[128];
  const char* arch = sizeof(void*) == 8 ? "x64" : "ia32";
  std::snprintf(buf, sizeof(buf), "Windows %lu.%lu.%lu (%s)",
                static_cast<unsigned long>(major), static_cast<unsigned long>(minor),
                static_cast<unsigned long>(build), arch);
  return std::string(buf);
}

int PrimaryScreenCount() {
  const int count = GetSystemMetrics(SM_CMONITORS);
  return std::max(1, count);
}

double PrimaryScaleFactor(HWND hwnd) {
  UINT dpi = 0;
  using GetDpiForWindowFn = UINT(WINAPI*)(HWND);
  using GetDpiForSystemFn = UINT(WINAPI*)();
  HMODULE user32 = GetModuleHandleW(L"user32.dll");
  if (user32 != nullptr) {
    auto getWindow = reinterpret_cast<GetDpiForWindowFn>(GetProcAddress(user32, "GetDpiForWindow"));
    if (getWindow != nullptr && hwnd != nullptr) dpi = getWindow(hwnd);
    if (dpi == 0) {
      auto getSystem = reinterpret_cast<GetDpiForSystemFn>(GetProcAddress(user32, "GetDpiForSystem"));
      if (getSystem != nullptr) dpi = getSystem();
    }
  }
  if (dpi == 0) {
    HDC dc = GetDC(nullptr);
    if (dc != nullptr) {
      dpi = static_cast<UINT>(GetDeviceCaps(dc, LOGPIXELSX));
      ReleaseDC(nullptr, dc);
    }
  }
  if (dpi == 0) dpi = 96;
  return static_cast<double>(dpi) / 96.0;
}

void GetMemoryUsageMb(uint64_t& freeMb, uint64_t& totalMb) {
  MEMORYSTATUSEX status{};
  status.dwLength = sizeof(status);
  if (GlobalMemoryStatusEx(&status)) {
    totalMb = static_cast<uint64_t>(std::llround(static_cast<double>(status.ullTotalPhys) / 1048576.0));
    freeMb = static_cast<uint64_t>(std::llround(static_cast<double>(status.ullAvailPhys) / 1048576.0));
  } else {
    freeMb = 0;
    totalMb = 0;
  }
}

nlohmann::json BuildInfoObject(HWND hwnd, const HostInfo& host) {
  uint64_t freeMb = 0, totalMb = 0;
  GetMemoryUsageMb(freeMb, totalMb);
  const double scale = PrimaryScaleFactor(hwnd);
  nlohmann::json info = nlohmann::json::object();
  info["screens"] = PrimaryScreenCount();
  info["platform"] = "win32";
  info["userName"] = host.username;
  info["scaleFactor"] = scale;
  info["freeMemMb"] = freeMb;
  info["totalMemMb"] = totalMb;
  return info;
}

void SetTaskbarHidden(bool hidden, bool restoreAll) {
  if (hidden) {
    // Remember only taskbars that were actually visible so a taskbar the user
    // had auto-hidden is not forced visible again on unlock.
    EnumWindows(HideTaskbarProc, 1);
    return;
  }
  if (restoreAll) {
    g_hiddenTaskbars.clear();
    EnumWindows(ShowTaskbarProc, 0);
    return;
  }
  for (HWND hwnd : g_hiddenTaskbars) {
    if (IsWindow(hwnd)) ShowWindowAsync(hwnd, SW_SHOWNOACTIVATE);
  }
  g_hiddenTaskbars.clear();
}

PowerResult RunShutdownCommand(bool restart) {
  PowerResult result;
  wchar_t systemDir[MAX_PATH] = {0};
  const UINT n = GetSystemDirectoryW(systemDir, _countof(systemDir));
  std::wstring shutdownExe;
  if (n > 0 && n < _countof(systemDir)) {
    shutdownExe = std::wstring(systemDir) + L"\\shutdown.exe";
  } else {
    shutdownExe = L"shutdown.exe";
  }
  std::wstring commandLine = L"\"" + shutdownExe + L"\" " + (restart ? L"/r" : L"/s") +
                             L" /t 1 /f";
  STARTUPINFOW si{};
  si.cb = sizeof(si);
  si.dwFlags = STARTF_USESHOWWINDOW;
  si.wShowWindow = SW_HIDE;
  PROCESS_INFORMATION pi{};
  std::vector<wchar_t> mutableCommand(commandLine.begin(), commandLine.end());
  mutableCommand.push_back(L'\0');
  if (!CreateProcessW(shutdownExe.c_str(), mutableCommand.data(), nullptr, nullptr, FALSE,
                      CREATE_NO_WINDOW, nullptr, nullptr, &si, &pi)) {
    result.ok = false;
    result.error = "shutdown 失败";
    return result;
  }
  DWORD wait = WaitForSingleObject(pi.hProcess, 15000);
  DWORD exitCode = 1;
  if (wait == WAIT_OBJECT_0) {
    GetExitCodeProcess(pi.hProcess, &exitCode);
  } else {
    TerminateProcess(pi.hProcess, 1);
    exitCode = 1;
  }
  CloseHandle(pi.hThread);
  CloseHandle(pi.hProcess);
  if (exitCode == 0) {
    result.ok = true;
  } else {
    result.ok = false;
    result.error = "shutdown 失败";
  }
  return result;
}
