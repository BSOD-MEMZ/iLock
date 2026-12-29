#include "system_helpers.h"

#include "log.h"
#include "util.h"

#include <tlhelp32.h>

#include <algorithm>
#include <cmath>
#include <cstdio>
#include <functional>
#include <vector>

namespace {
std::vector<HWND> g_hiddenTaskbars;
// Undocumented but long-standing explorer message: cleanly exits the shell
// (the same path as the old Ctrl+Shift+right-click "Exit Explorer" menu).
// Unlike a hard kill this does not trigger Winlogon's AutoRestartShell.
constexpr UINT kExitExplorerMessage = 0x5B4;

bool ShellGuardEnabled() {
  // Development/test escape hatch: never touch explorer on a developer's
  // desktop while running the mock UI tests. Production installs leave unset.
  static const bool enabled = [] {
    const std::string value = ToLowerAscii(WideToUtf8(GetEnvWide(L"ILOCK_SHELL_GUARD")));
    return !(value == "0" || value == "off" || value == "false" || value == "no");
  }();
  return enabled;
}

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

BOOL CALLBACK FindShellWindowProc(HWND hwnd, LPARAM lParam) {
  wchar_t cls[64] = {0};
  if (GetClassNameW(hwnd, cls, _countof(cls)) == 0) return TRUE;
  if (wcscmp(cls, L"Shell_TrayWnd") != 0) return TRUE;
  *reinterpret_cast<HWND*>(lParam) = hwnd;
  return FALSE;
}

HWND FindShellWindow() {
  HWND found = nullptr;
  EnumWindows(FindShellWindowProc, reinterpret_cast<LPARAM>(&found));
  return found;
}

DWORD CurrentSessionId() {
  DWORD session = 0;
  if (!ProcessIdToSessionId(GetCurrentProcessId(), &session)) return 0;
  return session;
}

// Explorer processes in the current session only: members of another logged-in
// account are never touched.
bool ForEachExplorerInSession(const std::function<bool(DWORD)>& callback) {
  const DWORD ownSession = CurrentSessionId();
  HANDLE snapshot = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
  if (snapshot == INVALID_HANDLE_VALUE) return false;
  PROCESSENTRY32W entry{};
  entry.dwSize = sizeof(entry);
  bool found = false;
  if (Process32FirstW(snapshot, &entry)) {
    do {
      if (_wcsicmp(entry.szExeFile, L"explorer.exe") != 0) continue;
      if (entry.th32ProcessID == 0 || entry.th32ProcessID == GetCurrentProcessId()) continue;
      DWORD session = 0;
      if (!ProcessIdToSessionId(entry.th32ProcessID, &session) || session != ownSession) continue;
      found = true;
      if (!callback(entry.th32ProcessID)) break;
    } while (Process32NextW(snapshot, &entry));
  }
  CloseHandle(snapshot);
  return found;
}

void TerminateExplorerInSession() {
  ForEachExplorerInSession([](DWORD pid) {
    HANDLE process = OpenProcess(PROCESS_TERMINATE | SYNCHRONIZE, FALSE, pid);
    if (process == nullptr) return true;
    TerminateProcess(process, 1);
    WaitForSingleObject(process, 400);
    CloseHandle(process);
    return true;
  });
}

void StartExplorer() {
  wchar_t windowsDir[MAX_PATH] = {0};
  const UINT length = GetWindowsDirectoryW(windowsDir, _countof(windowsDir));
  if (length == 0 || length >= _countof(windowsDir)) return;
  const std::wstring exe = std::wstring(windowsDir) + L"\\explorer.exe";
  std::wstring command = L"\"" + exe + L"\"";
  STARTUPINFOW si{};
  si.cb = sizeof(si);
  PROCESS_INFORMATION process{};
  if (!CreateProcessW(exe.c_str(), command.data(), nullptr, nullptr, FALSE, 0, nullptr,
                      windowsDir, &si, &process)) {
    Log::Info("explorer restart failed, error=" + std::to_string(GetLastError()));
    return;
  }
  CloseHandle(process.hThread);
  CloseHandle(process.hProcess);
  Log::Info("explorer restarted");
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

void StopDesktopShell() {
  if (!ShellGuardEnabled()) return;
  const HWND tray = FindShellWindow();
  if (tray != nullptr) {
    // Ask explorer to exit cleanly first. A hard kill while the shell is
    // registered with Winlogon can be followed by an automatic restart; the
    // graceful exit path leaves the session without a shell until we start it.
    PostMessageW(tray, kExitExplorerMessage, 0, 0);
    for (int i = 0; i < 6; ++i) {
      if (FindShellWindow() == nullptr && !ForEachExplorerInSession([](DWORD) { return true; })) {
        return;
      }
      Sleep(50);
    }
  }
  if (ForEachExplorerInSession([](DWORD) { return true; })) {
    Log::Info("explorer did not exit gracefully; terminating shell");
    TerminateExplorerInSession();
  }
}

void EnsureDesktopShell() {
  if (!ShellGuardEnabled()) return;
  if (GetSystemMetrics(SM_SHUTTINGDOWN) != 0) return;
  if (FindShellWindow() != nullptr) return;
  const bool explorerAlive = ForEachExplorerInSession([](DWORD) { return true; });
  if (explorerAlive) {
    // Explorer may be in the middle of starting. Give it time to create the
    // taskbar instead of opening a second shell / File Explorer window.
    for (int i = 0; i < 20; ++i) {
      Sleep(100);
      if (FindShellWindow() != nullptr) return;
      if (!ForEachExplorerInSession([](DWORD) { return true; })) break;
    }
    if (FindShellWindow() != nullptr) return;
    if (ForEachExplorerInSession([](DWORD) { return true; })) {
      TerminateExplorerInSession();
      Sleep(200);
    }
  }
  StartExplorer();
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
