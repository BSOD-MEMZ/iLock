#include "uninstall_cleanup.h"

#include <windows.h>
#include <shlobj.h>
#include <tlhelp32.h>

#include <algorithm>
#include <chrono>
#include <cwchar>
#include <filesystem>
#include <thread>
#include <vector>

namespace {

bool EqualsNoCase(const std::wstring& value, const wchar_t* expected) {
  return _wcsicmp(value.c_str(), expected) == 0;
}

std::wstring ExpandEnvironmentPath(const std::wstring& raw) {
  if (raw.empty()) return raw;
  std::wstring buf(MAX_PATH, L'\0');
  for (;;) {
    DWORD n = ExpandEnvironmentStringsW(raw.c_str(), buf.data(), static_cast<DWORD>(buf.size()));
    if (n == 0) return raw;
    if (n <= buf.size()) {
      buf.resize(n > 0 ? n - 1 : 0);
      return buf;
    }
    buf.resize(n + 1);
  }
}

bool IsRealUserProfile(const std::wstring& path) {
  if (path.empty()) return false;
  std::filesystem::path p(path);
  const std::wstring leaf = p.filename().wstring();
  if (EqualsNoCase(leaf, L"Default") || EqualsNoCase(leaf, L"Default User") ||
      EqualsNoCase(leaf, L"Public") || EqualsNoCase(leaf, L"All Users")) {
    return false;
  }
  if (_wcsicmp(leaf.c_str(), L"systemprofile") == 0 ||
      _wcsicmp(leaf.c_str(), L"LocalService") == 0 ||
      _wcsicmp(leaf.c_str(), L"NetworkService") == 0) {
    return false;
  }
  wchar_t windir[MAX_PATH] = {0};
  const UINT n = GetWindowsDirectoryW(windir, _countof(windir));
  if (n > 0 && n < _countof(windir)) {
    const std::wstring prefix = std::wstring(windir) + L"\\";
    if (path.size() >= prefix.size() &&
        _wcsnicmp(path.c_str(), prefix.c_str(), prefix.size()) == 0) {
      return false;
    }
  }
  return true;
}

void DeleteRunValues(HKEY root) {
  HKEY run = nullptr;
  if (RegOpenKeyExW(root, L"Software\\Microsoft\\Windows\\CurrentVersion\\Run", 0,
                    KEY_SET_VALUE, &run) != ERROR_SUCCESS) {
    return;
  }
  RegDeleteValueW(run, L"iLockAgent");
  RegDeleteValueW(run, L"iLockClient");
  RegCloseKey(run);
}

void DeleteUninstallKeys(HKEY root) {
  const wchar_t* keys[] = {
      L"Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\iLockClient",
      L"Software\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\iLockClient",
      L"Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\{EAAD68C0-4683-4FAB-BD18-280A1618E41F}_is1",
      L"Software\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\{EAAD68C0-4683-4FAB-BD18-280A1618E41F}_is1",
  };
  for (const wchar_t* key : keys) RegDeleteTreeW(root, key);
}

void DeleteShortcutFile(const std::wstring& path) {
  UninstallCleanup::DeleteFileRetry(path, 6);
}

}  // namespace

namespace UninstallCleanup {

bool DeleteTree(const std::wstring& path, int attempts) {
  if (path.empty()) return true;
  std::error_code ec;
  for (int i = 0; i < attempts; ++i) {
    std::filesystem::remove_all(std::filesystem::path(path), ec);
    ec.clear();
    if (!std::filesystem::exists(std::filesystem::path(path), ec)) return true;
    std::this_thread::sleep_for(std::chrono::milliseconds(250));
  }
  return !std::filesystem::exists(std::filesystem::path(path), ec);
}

bool DeleteFileRetry(const std::wstring& path, int attempts) {
  if (path.empty()) return true;
  for (int i = 0; i < attempts; ++i) {
    if (DeleteFileW(path.c_str())) return true;
    if (GetLastError() == ERROR_FILE_NOT_FOUND || GetLastError() == ERROR_PATH_NOT_FOUND) return true;
    std::this_thread::sleep_for(std::chrono::milliseconds(150));
  }
  return GetLastError() == ERROR_FILE_NOT_FOUND || GetLastError() == ERROR_PATH_NOT_FOUND;
}

void RestoreTaskbar() {
  EnumWindows(
      [](HWND hwnd, LPARAM) -> BOOL {
        wchar_t cls[64] = {0};
        if (GetClassNameW(hwnd, cls, _countof(cls)) == 0) return TRUE;
        if (_wcsicmp(cls, L"Shell_TrayWnd") == 0 ||
            _wcsicmp(cls, L"Shell_SecondaryTrayWnd") == 0) {
          ShowWindowAsync(hwnd, SW_SHOWNOACTIVATE);
        }
        return TRUE;
      },
      0);
}

void RestoreExplorerIfMissing() {
  if (GetSystemMetrics(SM_SHUTTINGDOWN) != 0) return;
  DWORD session = 0;
  if (!ProcessIdToSessionId(GetCurrentProcessId(), &session)) return;
  // The LocalSystem service lives in session 0; explorer started there would
  // be invisible. Only the interactive console session can restore its shell.
  if (session != WTSGetActiveConsoleSessionId()) return;
  if (GetShellWindow() != nullptr) return;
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
    return;
  }
  CloseHandle(process.hThread);
  CloseHandle(process.hProcess);
}

void KillILockProcesses() {
  const DWORD self = GetCurrentProcessId();
  HANDLE snapshot = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
  if (snapshot == INVALID_HANDLE_VALUE) return;
  PROCESSENTRY32W entry{};
  entry.dwSize = sizeof(entry);
  if (Process32FirstW(snapshot, &entry)) {
    do {
      if (entry.th32ProcessID == self || entry.th32ProcessID == 0) continue;
      if (_wcsicmp(entry.szExeFile, L"iLockAgent.exe") != 0 &&
          _wcsicmp(entry.szExeFile, L"iLockClient.exe") != 0 &&
          _wcsicmp(entry.szExeFile, L"iLockLauncher.exe") != 0) {
        continue;
      }
      HANDLE process = OpenProcess(PROCESS_TERMINATE, FALSE, entry.th32ProcessID);
      if (process == nullptr) continue;
      TerminateProcess(process, 1);
      CloseHandle(process);
    } while (Process32NextW(snapshot, &entry));
  }
  CloseHandle(snapshot);
  std::this_thread::sleep_for(std::chrono::milliseconds(250));
}

std::vector<std::wstring> ProfileDirectories() {
  std::vector<std::wstring> out;
  HKEY profiles = nullptr;
  const wchar_t* listPath = L"SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion\\ProfileList";
  if (RegOpenKeyExW(HKEY_LOCAL_MACHINE, listPath, 0, KEY_READ | KEY_WOW64_64KEY, &profiles) !=
      ERROR_SUCCESS) {
    wchar_t profile[MAX_PATH] = {0};
    DWORD n = GetEnvironmentVariableW(L"USERPROFILE", profile, _countof(profile));
    if (n > 0 && n < _countof(profile)) out.emplace_back(profile);
    return out;
  }
  for (DWORD index = 0;; ++index) {
    wchar_t name[256] = {0};
    DWORD nameLen = _countof(name);
    const LONG rc = RegEnumKeyExW(profiles, index, name, &nameLen, nullptr, nullptr, nullptr, nullptr);
    if (rc == ERROR_NO_MORE_ITEMS) break;
    if (rc != ERROR_SUCCESS) continue;
    HKEY item = nullptr;
    if (RegOpenKeyExW(profiles, name, 0, KEY_READ, &item) != ERROR_SUCCESS) continue;
    wchar_t raw[1024] = {0};
    DWORD size = sizeof(raw);
    DWORD type = 0;
    const LONG valueRc = RegQueryValueExW(item, L"ProfileImagePath", nullptr, &type,
                                          reinterpret_cast<LPBYTE>(raw), &size);
    RegCloseKey(item);
    if (valueRc != ERROR_SUCCESS || (type != REG_SZ && type != REG_EXPAND_SZ)) continue;
    std::wstring path = type == REG_EXPAND_SZ ? ExpandEnvironmentPath(raw) : std::wstring(raw);
    while (!path.empty() && (path.back() == L'\\' || path.back() == L'/')) path.pop_back();
    if (!IsRealUserProfile(path)) continue;
    if (std::find_if(out.begin(), out.end(), [&](const std::wstring& existing) {
          return _wcsicmp(existing.c_str(), path.c_str()) == 0;
        }) == out.end()) {
      out.push_back(std::move(path));
    }
  }
  RegCloseKey(profiles);
  if (out.empty()) {
    wchar_t profile[MAX_PATH] = {0};
    DWORD n = GetEnvironmentVariableW(L"USERPROFILE", profile, _countof(profile));
    if (n > 0 && n < _countof(profile)) out.emplace_back(profile);
  }
  return out;
}

void CleanUserData(const std::wstring& appDataDir, const std::wstring& localAppDataDir) {
  if (!appDataDir.empty()) DeleteTree(appDataDir + L"\\iLockClient");
  if (!localAppDataDir.empty()) DeleteTree(localAppDataDir + L"\\iLockClient");
}

void CleanProfile(const std::wstring& profileDir, bool removePerUserPrograms) {
  if (profileDir.empty()) return;
  DeleteTree(profileDir + L"\\AppData\\Roaming\\iLockClient");
  DeleteTree(profileDir + L"\\AppData\\Local\\iLockClient");
  if (removePerUserPrograms) DeleteTree(profileDir + L"\\AppData\\Local\\Programs\\iLockClient");
  DeleteShortcutFile(profileDir + L"\\Desktop\\iLock 学生端.lnk");
  DeleteShortcutFile(profileDir + L"\\AppData\\Roaming\\Microsoft\\Windows\\Start Menu\\Programs\\iLock 学生端.lnk");
}

void CleanUserHive(HKEY root) {
  if (root == nullptr) return;
  DeleteRunValues(root);
  DeleteUninstallKeys(root);
}

void CleanLoadedUserHives() {
  CleanUserHive(HKEY_CURRENT_USER);
  HKEY users = nullptr;
  if (RegOpenKeyExW(HKEY_USERS, nullptr, 0, KEY_READ, &users) != ERROR_SUCCESS) return;
  for (DWORD index = 0;; ++index) {
    wchar_t name[256] = {0};
    DWORD nameLen = _countof(name);
    const LONG rc = RegEnumKeyExW(users, index, name, &nameLen, nullptr, nullptr, nullptr, nullptr);
    if (rc == ERROR_NO_MORE_ITEMS) break;
    if (rc != ERROR_SUCCESS) continue;
    HKEY hive = nullptr;
    if (RegOpenKeyExW(users, name, 0, KEY_ALL_ACCESS, &hive) != ERROR_SUCCESS) continue;
    CleanUserHive(hive);
    RegCloseKey(hive);
  }
  RegCloseKey(users);
}

void CleanPublicShortcuts() {
  wchar_t path[MAX_PATH] = {0};
  if (SUCCEEDED(SHGetFolderPathW(nullptr, CSIDL_COMMON_DESKTOPDIRECTORY, nullptr,
                                 SHGFP_TYPE_CURRENT, path))) {
    DeleteShortcutFile(std::wstring(path) + L"\\iLock 学生端.lnk");
  }
  path[0] = L'\0';
  if (SUCCEEDED(SHGetFolderPathW(nullptr, CSIDL_COMMON_PROGRAMS, nullptr,
                                 SHGFP_TYPE_CURRENT, path))) {
    DeleteShortcutFile(std::wstring(path) + L"\\iLock 学生端.lnk");
  }
}

void CleanCurrentUserShortcuts() {
  wchar_t path[MAX_PATH] = {0};
  if (SUCCEEDED(SHGetFolderPathW(nullptr, CSIDL_DESKTOPDIRECTORY, nullptr,
                                 SHGFP_TYPE_CURRENT, path))) {
    DeleteShortcutFile(std::wstring(path) + L"\\iLock 学生端.lnk");
  }
  path[0] = L'\0';
  if (SUCCEEDED(SHGetFolderPathW(nullptr, CSIDL_PROGRAMS, nullptr,
                                 SHGFP_TYPE_CURRENT, path))) {
    DeleteShortcutFile(std::wstring(path) + L"\\iLock 学生端.lnk");
  }
}

}  // namespace UninstallCleanup
