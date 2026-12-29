#include "self_uninstall.h"

#include "uninstall_cleanup.h"

#include <windows.h>
#include <winsvc.h>

#include <tlhelp32.h>

#include <chrono>
#include <cstdio>
#include <filesystem>
#include <thread>
#include <vector>

#include <nlohmann/json.hpp>

namespace {

std::wstring CurrentExePath() {
  std::wstring buf(MAX_PATH, L'\0');
  for (;;) {
    DWORD n = GetModuleFileNameW(nullptr, buf.data(), static_cast<DWORD>(buf.size()));
    if (n == 0) return std::wstring();
    if (n < buf.size() - 1) {
      buf.resize(n);
      return buf;
    }
    buf.resize(buf.size() * 2);
  }
}

std::wstring TempDirectory() {
  wchar_t buf[MAX_PATH + 1] = {0};
  DWORD n = GetTempPathW(_countof(buf), buf);
  std::wstring path = n > 0 && n < _countof(buf) ? std::wstring(buf) : std::wstring(L".\\");
  if (!path.empty() && path.back() != L'\\' && path.back() != L'/') path.push_back(L'\\');
  return path;
}

std::wstring EnvWide(const wchar_t* name) {
  DWORD need = GetEnvironmentVariableW(name, nullptr, 0);
  if (need == 0) return std::wstring();
  std::wstring out(need, L'\0');
  DWORD got = GetEnvironmentVariableW(name, out.data(), need);
  if (got == 0) return std::wstring();
  out.resize(got);
  return out;
}

void ScheduleSelfDelete() {
  const std::wstring self = CurrentExePath();
  if (self.empty()) return;
  wchar_t comspec[MAX_PATH] = {0};
  const DWORD n = GetEnvironmentVariableW(L"ComSpec", comspec, _countof(comspec));
  std::wstring shell = n > 0 && n < _countof(comspec) ? std::wstring(comspec)
                                                      : std::wstring(L"cmd.exe");
  const std::wstring args = L"/d /s /c \"ping -n 2 127.0.0.1 >nul & del /f /q \"" + self + L"\"\"";
  std::wstring mutableArgs = args;
  STARTUPINFOW si{};
  si.cb = sizeof(si);
  PROCESS_INFORMATION pi{};
  const BOOL ok = CreateProcessW(shell.c_str(), mutableArgs.data(), nullptr, nullptr, FALSE,
                                 CREATE_NO_WINDOW, nullptr, nullptr, &si, &pi);
  if (ok) {
    CloseHandle(pi.hThread);
    CloseHandle(pi.hProcess);
  } else {
    MoveFileExW(self.c_str(), nullptr, MOVEFILE_DELAY_UNTIL_REBOOT);
  }
}

bool ReadPipeAll(HANDLE pipe, HANDLE event, char* buffer, DWORD capacity, DWORD& used,
                 DWORD timeoutMs) {
  used = 0;
  for (;;) {
    if (used >= capacity) return false;
    OVERLAPPED ov{};
    ov.hEvent = event;
    ResetEvent(event);
    DWORD got = 0;
    const BOOL ok = ReadFile(pipe, buffer + used, capacity - used, &got, &ov);
    if (!ok) {
      const DWORD err = GetLastError();
      if (err == ERROR_BROKEN_PIPE || err == ERROR_PIPE_NOT_CONNECTED) break;
      if (err != ERROR_IO_PENDING) return false;
      if (WaitForSingleObject(event, timeoutMs) != WAIT_OBJECT_0) {
        CancelIoEx(pipe, &ov);
        return false;
      }
      if (!GetOverlappedResult(pipe, &ov, &got, TRUE)) break;
    }
    if (got == 0) break;
    used += got;
    for (DWORD i = 0; i < used; ++i) {
      if (buffer[i] == '\n') return true;
    }
  }
  return used > 0;
}

bool WritePipeAll(HANDLE pipe, HANDLE event, const char* data, DWORD size, DWORD timeoutMs) {
  DWORD sent = 0;
  while (sent < size) {
    OVERLAPPED ov{};
    ov.hEvent = event;
    ResetEvent(event);
    DWORD chunk = 0;
    const BOOL ok = WriteFile(pipe, data + sent, size - sent, &chunk, &ov);
    if (!ok) {
      const DWORD err = GetLastError();
      if (err != ERROR_IO_PENDING) return false;
      if (WaitForSingleObject(event, timeoutMs) != WAIT_OBJECT_0) {
        CancelIoEx(pipe, &ov);
        return false;
      }
      if (!GetOverlappedResult(pipe, &ov, &chunk, TRUE)) return false;
    }
    if (chunk == 0) return false;
    sent += chunk;
  }
  return true;
}

}  // namespace

namespace SelfUninstall {

bool CanWriteDirectory(const std::wstring& dir) {
  if (dir.empty()) return false;
  wchar_t probe[MAX_PATH + 1] = {0};
  if (GetTempFileNameW(dir.c_str(), L"ilk", 0, probe) == 0) return false;
  DeleteFileW(probe);
  return true;
}

bool ServiceIsInstalled() {
  SC_HANDLE scm = OpenSCManagerW(nullptr, nullptr, SC_MANAGER_CONNECT);
  if (scm == nullptr) return false;
  SC_HANDLE service = OpenServiceW(scm, UninstallCleanup::kServiceName,
                                   SERVICE_QUERY_STATUS);
  const bool installed = service != nullptr;
  if (service != nullptr) CloseServiceHandle(service);
  CloseServiceHandle(scm);
  return installed;
}

bool RequestServiceUninstall(const std::string& deviceId, const std::string& deviceSecret,
                             const std::vector<std::string>& serverUrls, const std::string& token,
                             std::string& error, bool& serviceUnavailable) {
  error.clear();
  serviceUnavailable = false;
  if (token.empty()) {
    error = "missing_token";
    return false;
  }
  if (deviceId.empty() || deviceSecret.empty() || serverUrls.empty()) {
    error = "missing_device_credentials";
    return false;
  }
  nlohmann::json request;
  request["command"] = "uninstall";
  request["deviceId"] = deviceId;
  request["deviceSecret"] = deviceSecret;
  request["token"] = token;
  nlohmann::json urls = nlohmann::json::array();
  for (const std::string& url : serverUrls) {
    if (url.empty()) continue;
    urls.push_back(url);
    if (urls.size() >= 8) break;
  }
  request["serverUrls"] = urls;
  const std::string line = request.dump(-1, ' ', false) + "\n";

  if (!WaitNamedPipeW(UninstallCleanup::kServicePipeName, 2500)) {
    const DWORD err = GetLastError();
    serviceUnavailable = err == ERROR_FILE_NOT_FOUND || err == ERROR_PATH_NOT_FOUND;
    error = serviceUnavailable ? "service_unavailable" : "service_busy";
    return false;
  }
  HANDLE pipe = CreateFileW(UninstallCleanup::kServicePipeName, GENERIC_READ | GENERIC_WRITE, 0,
                            nullptr, OPEN_EXISTING, FILE_FLAG_OVERLAPPED, nullptr);
  if (pipe == INVALID_HANDLE_VALUE) {
    const DWORD err = GetLastError();
    serviceUnavailable = err == ERROR_FILE_NOT_FOUND || err == ERROR_PATH_NOT_FOUND;
    error = serviceUnavailable ? "service_unavailable" : "service_open_failed";
    return false;
  }
  HANDLE event = CreateEventW(nullptr, TRUE, FALSE, nullptr);
  if (event == nullptr) {
    CloseHandle(pipe);
    error = "event_failed";
    return false;
  }
  bool ok = WritePipeAll(pipe, event, line.data(), static_cast<DWORD>(line.size()), 15000);
  if (!ok) {
    error = "service_write_failed";
  } else {
    char buffer[4096] = {0};
    DWORD used = 0;
    if (!ReadPipeAll(pipe, event, buffer, sizeof(buffer) - 1, used, 45000)) {
      error = "service_read_failed";
    } else {
      try {
        const nlohmann::json response = nlohmann::json::parse(std::string(buffer, used));
        if (response.is_object() && response.value("ok", false)) {
          ok = true;
        } else {
          error = response.is_object() ? response.value("error", "service_rejected")
                                       : "service_rejected";
          ok = false;
        }
      } catch (...) {
        error = "service_bad_response";
        ok = false;
      }
    }
  }
  CloseHandle(event);
  CloseHandle(pipe);
  if (ok) error.clear();
  return ok;
}

bool SpawnUserCleanup(const std::wstring& installDir, std::string& error) {
  error.clear();
  const std::wstring self = CurrentExePath();
  if (self.empty()) {
    error = "missing_self_path";
    return false;
  }
  const std::wstring temp = TempDirectory();
  const std::wstring helper = temp + L"iLockCleanup-" +
                              std::to_wstring(GetCurrentProcessId()) + L"-" +
                              std::to_wstring(GetTickCount64()) + L".exe";
  if (!CopyFileW(self.c_str(), helper.c_str(), FALSE)) {
    error = "helper_copy_failed";
    return false;
  }
  std::wstring command = L"\"" + helper + L"\" --uninstall-cleanup \"" + installDir + L"\"";
  STARTUPINFOW si{};
  si.cb = sizeof(si);
  PROCESS_INFORMATION pi{};
  const BOOL ok = CreateProcessW(helper.c_str(), command.data(), nullptr, nullptr, FALSE, 0,
                                 nullptr, temp.c_str(), &si, &pi);
  if (!ok) {
    DeleteFileW(helper.c_str());
    error = "helper_start_failed";
    return false;
  }
  CloseHandle(pi.hThread);
  CloseHandle(pi.hProcess);
  return true;
}

int RunCleanupMode(const std::wstring& installDir) {
  if (installDir.empty()) return 2;
  // `installDir` is the installation root, not the per-version agent folder.
  wchar_t full[MAX_PATH * 4] = {0};
  if (GetFullPathNameW(installDir.c_str(), _countof(full), full, nullptr) == 0) return 2;
  const std::filesystem::path target(full);
  std::error_code ec;
  if (!std::filesystem::is_directory(target, ec)) return 2;
  if (!std::filesystem::exists(target / L"iLockAgent.exe", ec) &&
      !std::filesystem::exists(target / L"iLockClient.exe", ec) &&
      !std::filesystem::exists(target / L"iLockLauncher.exe", ec) &&
      !std::filesystem::is_directory(target / L"versions", ec)) {
    return 2;
  }
  if (!CanWriteDirectory(target.wstring())) return 2;

  const std::wstring temp = TempDirectory();
  SetCurrentDirectoryW(temp.c_str());
  UninstallCleanup::RestoreTaskbar();
  UninstallCleanup::KillILockProcesses();
  UninstallCleanup::RestoreTaskbar();
  UninstallCleanup::RestoreExplorerIfMissing();
  const std::wstring appData = EnvWide(L"APPDATA");
  const std::wstring localAppData = EnvWide(L"LOCALAPPDATA");
  UninstallCleanup::CleanUserData(appData, localAppData);
  UninstallCleanup::CleanCurrentUserShortcuts();
  UninstallCleanup::CleanUserHive(HKEY_CURRENT_USER);
  const bool removed = UninstallCleanup::DeleteTree(target.wstring(), 20);
  ScheduleSelfDelete();
  return removed ? 0 : 1;
}

}  // namespace SelfUninstall
