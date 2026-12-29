// iLockService: a small LocalSystem helper installed by the per-machine
// installer. It validates a server-issued one-time token and then performs a
// complete uninstall. The student agent forwards the token; the privileged
// service never exposes a general-purpose "run this program" interface.

#include "../agent/uninstall_cleanup.h"

#include <windows.h>
#include <winsvc.h>
#include <winhttp.h>
#include <shellapi.h>
#include <sddl.h>

#include <atomic>
#include <chrono>
#include <cwchar>
#include <filesystem>
#include <fstream>
#include <string>
#include <thread>
#include <vector>

#include <nlohmann/json.hpp>

namespace {

constexpr wchar_t kServiceDisplayName[] = L"iLock 学生端服务";
constexpr wchar_t kServiceDescription[] = L"为 iLock 学生端执行受服务器授权的远程卸载。";
constexpr wchar_t kUninstallerName[] = L"unins000.exe";
constexpr DWORD kPipeBufferBytes = 8192;

SERVICE_STATUS g_status{};
SERVICE_STATUS_HANDLE g_statusHandle = nullptr;
HANDLE g_stopEvent = nullptr;
std::atomic<bool> g_stopping{false};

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

std::wstring CurrentExeDirectory() {
  std::filesystem::path p(CurrentExePath());
  return p.parent_path().wstring();
}

void ReportStatus(DWORD state, DWORD exitCode = 0, DWORD waitHint = 0) {
  if (g_statusHandle == nullptr) return;
  g_status.dwServiceType = SERVICE_WIN32_OWN_PROCESS;
  g_status.dwCurrentState = state;
  g_status.dwWin32ExitCode = exitCode;
  g_status.dwWaitHint = waitHint;
  g_status.dwControlsAccepted = state == SERVICE_RUNNING
                                    ? (SERVICE_ACCEPT_STOP | SERVICE_ACCEPT_SHUTDOWN)
                                    : 0;
  static DWORD checkpoint = 1;
  g_status.dwCheckPoint = (state == SERVICE_START_PENDING || state == SERVICE_STOP_PENDING)
                              ? checkpoint++
                              : 0;
  SetServiceStatus(g_statusHandle, &g_status);
}

void WINAPI ServiceCtrlHandler(DWORD control) {
  switch (control) {
    case SERVICE_CONTROL_STOP:
    case SERVICE_CONTROL_SHUTDOWN:
      if (!g_stopping.exchange(true)) {
        ReportStatus(SERVICE_STOP_PENDING, 0, 10000);
        if (g_stopEvent != nullptr) SetEvent(g_stopEvent);
      }
      break;
    case SERVICE_CONTROL_INTERROGATE:
      ReportStatus(g_status.dwCurrentState);
      break;
    default:
      break;
  }
}

bool WritePipeAll(HANDLE pipe, HANDLE event, const std::string& data, DWORD timeoutMs) {
  size_t sent = 0;
  while (sent < data.size()) {
    OVERLAPPED ov{};
    ov.hEvent = event;
    ResetEvent(event);
    DWORD chunk = 0;
    const BOOL ok = WriteFile(pipe, data.data() + sent, static_cast<DWORD>(data.size() - sent),
                              &chunk, &ov);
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
  FlushFileBuffers(pipe);
  return true;
}

bool ReadPipeLine(HANDLE pipe, HANDLE event, std::string& line, DWORD timeoutMs) {
  line.clear();
  for (;;) {
    char buffer[2048];
    OVERLAPPED ov{};
    ov.hEvent = event;
    ResetEvent(event);
    DWORD got = 0;
    const BOOL ok = ReadFile(pipe, buffer, sizeof(buffer), &got, &ov);
    if (!ok) {
      const DWORD err = GetLastError();
      if (err == ERROR_BROKEN_PIPE || err == ERROR_PIPE_NOT_CONNECTED) return !line.empty();
      if (err != ERROR_IO_PENDING) return !line.empty();
      if (WaitForSingleObject(event, timeoutMs) != WAIT_OBJECT_0) {
        CancelIoEx(pipe, &ov);
        return false;
      }
      if (!GetOverlappedResult(pipe, &ov, &got, TRUE)) {
        const DWORD doneErr = GetLastError();
        if (doneErr == ERROR_BROKEN_PIPE || doneErr == ERROR_PIPE_NOT_CONNECTED) return !line.empty();
        return false;
      }
    }
    if (got == 0) return !line.empty();
    line.append(buffer, got);
    if (line.size() > 16384) return false;
    const size_t newline = line.find('\n');
    if (newline != std::string::npos) {
      line.resize(newline);
      return true;
    }
  }
}

bool ParseHttpBase(const std::string& url, std::wstring& host, INTERNET_PORT& port, bool& secure) {
  if (url.empty()) return false;
  std::wstring wurl;
  wurl.resize(url.size() * 2);
  int n = MultiByteToWideChar(CP_UTF8, 0, url.data(), static_cast<int>(url.size()), wurl.data(),
                              static_cast<int>(wurl.size()));
  if (n <= 0) return false;
  wurl.resize(static_cast<size_t>(n));
  wchar_t scheme[32] = {0};
  wchar_t hostName[512] = {0};
  wchar_t path[2048] = {0};
  wchar_t extra[1024] = {0};
  URL_COMPONENTS uc{};
  uc.dwStructSize = sizeof(uc);
  uc.lpszScheme = scheme;
  uc.dwSchemeLength = _countof(scheme);
  uc.lpszHostName = hostName;
  uc.dwHostNameLength = _countof(hostName);
  uc.lpszUrlPath = path;
  uc.dwUrlPathLength = _countof(path);
  uc.lpszExtraInfo = extra;
  uc.dwExtraInfoLength = _countof(extra);
  if (!WinHttpCrackUrl(wurl.c_str(), static_cast<DWORD>(wurl.size()), 0, &uc)) return false;
  if (uc.nScheme != INTERNET_SCHEME_HTTP && uc.nScheme != INTERNET_SCHEME_HTTPS) return false;
  if (hostName[0] == 0) return false;
  secure = uc.nScheme == INTERNET_SCHEME_HTTPS;
  host = hostName;
  port = uc.nPort;
  if (port == 0) port = secure ? INTERNET_DEFAULT_HTTPS_PORT : INTERNET_DEFAULT_HTTP_PORT;
  return true;
}

// Returns the HTTP status code, or 0 when the server could not be reached.
int PostJson(const std::string& baseUrl, const std::string& path, const std::string& body,
             std::string& response) {
  response.clear();
  std::wstring host;
  INTERNET_PORT port = 0;
  bool secure = false;
  if (!ParseHttpBase(baseUrl, host, port, secure)) return 0;
  HINTERNET session = WinHttpOpen(L"iLockService/0.1.0", WINHTTP_ACCESS_TYPE_NO_PROXY,
                                  WINHTTP_NO_PROXY_NAME, WINHTTP_NO_PROXY_BYPASS, 0);
  if (session == nullptr) return 0;
  WinHttpSetTimeouts(session, 1200, 1500, 2000, 2500);
  HINTERNET connect = WinHttpConnect(session, host.c_str(), port, 0);
  HINTERNET request = nullptr;
  if (connect != nullptr) {
    const std::wstring wpath(path.begin(), path.end());
    request = WinHttpOpenRequest(connect, L"POST", wpath.c_str(), nullptr, WINHTTP_NO_REFERER,
                                 WINHTTP_DEFAULT_ACCEPT_TYPES,
                                 secure ? WINHTTP_FLAG_SECURE : 0);
  }
  int status = 0;
  if (request != nullptr) {
    const wchar_t* headers = L"Content-Type: application/json\r\nAccept: application/json\r\n";
    std::vector<char> mutableBody(body.begin(), body.end());
    if (WinHttpSendRequest(request, headers, static_cast<DWORD>(-1L), mutableBody.data(),
                           static_cast<DWORD>(mutableBody.size()),
                           static_cast<DWORD>(mutableBody.size()), 0) &&
        WinHttpReceiveResponse(request, nullptr)) {
      DWORD rawStatus = 0;
      DWORD rawStatusSize = sizeof(rawStatus);
      if (WinHttpQueryHeaders(request, WINHTTP_QUERY_STATUS_CODE | WINHTTP_QUERY_FLAG_NUMBER,
                              WINHTTP_HEADER_NAME_BY_INDEX, &rawStatus, &rawStatusSize,
                              WINHTTP_NO_HEADER_INDEX)) {
        status = static_cast<int>(rawStatus);
      }
      for (;;) {
        DWORD available = 0;
        if (!WinHttpQueryDataAvailable(request, &available) || available == 0) break;
        if (response.size() + available > 65536) break;
        std::vector<char> chunk(available);
        DWORD read = 0;
        if (!WinHttpReadData(request, chunk.data(), available, &read) || read == 0) break;
        response.append(chunk.data(), read);
      }
    }
  }
  if (request != nullptr) WinHttpCloseHandle(request);
  if (connect != nullptr) WinHttpCloseHandle(connect);
  WinHttpCloseHandle(session);
  return status;
}

bool ValidateToken(const nlohmann::json& request, std::string& error) {
  if (!request.contains("serverUrls") || !request["serverUrls"].is_array()) {
    error = "bad_request";
    return false;
  }
  const std::string deviceId = request.value("deviceId", "");
  const std::string deviceSecret = request.value("deviceSecret", "");
  const std::string token = request.value("token", "");
  if (deviceId.empty() || deviceId.size() > 80 || deviceSecret.empty() ||
      deviceSecret.size() > 512 || token.empty() || token.size() > 256) {
    error = "bad_request";
    return false;
  }
  nlohmann::json body;
  body["deviceId"] = deviceId;
  body["deviceSecret"] = deviceSecret;
  body["token"] = token;
  const std::string payload = body.dump(-1, ' ', false);
  bool rejected = false;
  size_t tried = 0;
  for (const auto& item : request["serverUrls"]) {
    if (tried >= 4) break;
    if (!item.is_string()) continue;
    const std::string url = item.get<std::string>();
    if (url.empty() || url.size() > 2048) continue;
    tried++;
    std::string response;
    const int status = PostJson(url, "/api/client/uninstall/authorize", payload, response);
    if (status == 200) {
      try {
        const nlohmann::json parsed = nlohmann::json::parse(response);
        if (parsed.is_object() && parsed.value("ok", false)) {
          error.clear();
          return true;
        }
      } catch (...) {
      }
      rejected = true;
    } else if (status == 400 || status == 401 || status == 403) {
      rejected = true;
    }
  }
  error = rejected ? "invalid_token" : "server_unreachable";
  return false;
}

bool SendResponse(HANDLE pipe, HANDLE event, bool ok, const std::string& error = std::string()) {
  nlohmann::json response;
  response["ok"] = ok;
  if (!ok) response["error"] = error.empty() ? std::string("failed") : error;
  return WritePipeAll(pipe, event, response.dump(-1, ' ', false) + "\n", 5000);
}

bool UninstallerExists() {
  return GetFileAttributesW((CurrentExeDirectory() + L"\\" + kUninstallerName).c_str()) !=
         INVALID_FILE_ATTRIBUTES;
}

// Only installed iLock binaries may request privileged work. The pipe itself
// is reachable by any authenticated user, so checking the caller image keeps
// arbitrary local processes from driving the service. Versioned installs run
// the real agent from `versions\<version>\iLockAgent.exe`; the stable updater
// lives next to the service.
bool IsTrustedClient(HANDLE pipe) {
  ULONG pid = 0;
  if (!GetNamedPipeClientProcessId(pipe, &pid) || pid == 0) return false;
  HANDLE process = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, FALSE, pid);
  if (process == nullptr) return false;
  wchar_t image[32768] = {0};
  DWORD size = _countof(image);
  const bool named = QueryFullProcessImageNameW(process, 0, image, &size) != FALSE;
  CloseHandle(process);
  if (!named) return false;
  const std::wstring root = CurrentExeDirectory();
  if (_wcsicmp(image, (root + L"\\iLockAgent.exe").c_str()) == 0) return true;
  if (_wcsicmp(image, (root + L"\\iLockUpdater.exe").c_str()) == 0) return true;
  const std::wstring prefix = root + L"\\versions\\";
  const std::wstring imagePath(image);
  if (imagePath.size() <= prefix.size() + 16 ||
      _wcsnicmp(imagePath.c_str(), prefix.c_str(), prefix.size()) != 0) {
    return false;
  }
  const std::wstring rest = imagePath.substr(prefix.size());
  const size_t slash = rest.find(L'\\');
  if (slash == std::wstring::npos || slash == 0 || slash > 32) return false;
  const std::wstring version = rest.substr(0, slash);
  const std::wstring leaf = rest.substr(slash + 1);
  if (version.find(L"..") != std::wstring::npos || leaf.find(L'\\') != std::wstring::npos) {
    return false;
  }
  return _wcsicmp(leaf.c_str(), L"iLockAgent.exe") == 0;
}

bool StartUninstallerSuspended(PROCESS_INFORMATION& process, std::string& error) {
  error.clear();
  const std::wstring exe = CurrentExeDirectory() + L"\\" + kUninstallerName;
  if (GetFileAttributesW(exe.c_str()) == INVALID_FILE_ATTRIBUTES) {
    error = "uninstaller_missing";
    return false;
  }
  std::wstring command = L"\"" + exe + L"\" /VERYSILENT /SUPPRESSMSGBOXES /NORESTART";
  STARTUPINFOW si{};
  si.cb = sizeof(si);
  si.wShowWindow = SW_HIDE;
  const std::wstring dir = CurrentExeDirectory();
  if (!CreateProcessW(exe.c_str(), command.data(), nullptr, nullptr, FALSE, CREATE_SUSPENDED,
                      nullptr, dir.c_str(), &si, &process)) {
    error = "uninstaller_start_failed";
    return false;
  }
  return true;
}

void CleanupBeforeUninstall() {
  UninstallCleanup::RestoreTaskbar();
  UninstallCleanup::KillILockProcesses();
  UninstallCleanup::RestoreTaskbar();
  UninstallCleanup::RestoreExplorerIfMissing();
  for (const std::wstring& profile : UninstallCleanup::ProfileDirectories()) {
    UninstallCleanup::CleanProfile(profile, true);
  }
  UninstallCleanup::CleanLoadedUserHives();
  UninstallCleanup::CleanPublicShortcuts();
}

// ------------------------------------------------------------------ updates
std::wstring Utf8ToWideLocal(const std::string& value) {
  if (value.empty()) return std::wstring();
  int size = MultiByteToWideChar(CP_UTF8, 0, value.data(), static_cast<int>(value.size()),
                                 nullptr, 0);
  if (size <= 0) return std::wstring();
  std::wstring out(static_cast<size_t>(size), L'\0');
  MultiByteToWideChar(CP_UTF8, 0, value.data(), static_cast<int>(value.size()), out.data(), size);
  return out;
}

std::wstring QuoteArg(const std::wstring& value) {
  if (value.empty()) return L"\"\"";
  std::wstring out = L"\"";
  size_t backslashes = 0;
  for (wchar_t c : value) {
    if (c == L'\\') {
      ++backslashes;
      continue;
    }
    if (c == L'"') {
      out.append(backslashes * 2 + 1, L'\\');
      out.push_back(L'"');
      backslashes = 0;
      continue;
    }
    out.append(backslashes, L'\\');
    backslashes = 0;
    out.push_back(c);
  }
  out.append(backslashes * 2, L'\\');
  out.push_back(L'"');
  return out;
}

bool ValidUpdateVersion(const std::string& value) {
  if (value.empty() || value.size() > 24) return false;
  int parts = 0;
  size_t start = 0;
  while (start <= value.size()) {
    const size_t dot = value.find('.', start);
    const size_t end = dot == std::string::npos ? value.size() : dot;
    if (end == start || end - start > 6) return false;
    for (size_t i = start; i < end; ++i) {
      if (value[i] < '0' || value[i] > '9') return false;
    }
    if (++parts > 4) return false;
    if (dot == std::string::npos) break;
    start = dot + 1;
  }
  return parts >= 1;
}

bool ValidSha256(const std::string& value) {
  if (value.size() != 64) return false;
  for (char c : value) {
    if (!((c >= '0' && c <= '9') || (c >= 'a' && c <= 'f') || (c >= 'A' && c <= 'F'))) return false;
  }
  return true;
}

bool ReadJsonFile(const std::wstring& path, nlohmann::json& out) {
  std::ifstream file(std::filesystem::path(path), std::ios::binary);
  if (!file) return false;
  std::string text((std::istreambuf_iterator<char>(file)), std::istreambuf_iterator<char>());
  if (text.size() > 64 * 1024) return false;
  try {
    out = nlohmann::json::parse(text);
  } catch (...) {
    return false;
  }
  return out.is_object();
}

bool RunProcessHidden(const std::wstring& exe, const std::wstring& args, DWORD timeoutMs,
                      DWORD& exitCode, std::string& error) {
  error.clear();
  exitCode = 1;
  std::wstring command = QuoteArg(exe) + L" " + args;
  STARTUPINFOW si{};
  si.cb = sizeof(si);
  si.dwFlags = STARTF_USESHOWWINDOW;
  si.wShowWindow = SW_HIDE;
  PROCESS_INFORMATION process{};
  const std::wstring cwd = CurrentExeDirectory();
  if (!CreateProcessW(exe.c_str(), command.data(), nullptr, nullptr, FALSE, CREATE_NO_WINDOW,
                      nullptr, cwd.c_str(), &si, &process)) {
    error = "process_start_failed";
    return false;
  }
  const DWORD wait = WaitForSingleObject(process.hProcess, timeoutMs);
  if (wait != WAIT_OBJECT_0) {
    TerminateProcess(process.hProcess, 1);
    WaitForSingleObject(process.hProcess, 5000);
    CloseHandle(process.hThread);
    CloseHandle(process.hProcess);
    error = "process_timeout";
    return false;
  }
  GetExitCodeProcess(process.hProcess, &exitCode);
  CloseHandle(process.hThread);
  CloseHandle(process.hProcess);
  return exitCode == 0;
}

bool RunUpdaterScript(const std::wstring& mode, const std::string& version,
                      const std::wstring& package, const std::string& sha256,
                      std::string& error) {
  error.clear();
  const std::wstring script = CurrentExeDirectory() + L"\\iLockUpdater.ps1";
  if (GetFileAttributesW(script.c_str()) == INVALID_FILE_ATTRIBUTES) {
    error = "updater_missing";
    return false;
  }
  wchar_t windowsDir[MAX_PATH] = {0};
  if (GetWindowsDirectoryW(windowsDir, _countof(windowsDir)) == 0) {
    error = "powershell_missing";
    return false;
  }
  const std::wstring powershell =
      std::wstring(windowsDir) + L"\\System32\\WindowsPowerShell\\v1.0\\powershell.exe";
  std::wstring args = L"-NoProfile -NonInteractive -ExecutionPolicy Bypass -File " +
                      QuoteArg(script) + L" -Mode " + mode + L" -InstallDir " +
                      QuoteArg(CurrentExeDirectory()) + L" -Version " + QuoteArg(Utf8ToWideLocal(version));
  if (mode == L"Install") {
    args += L" -Package " + QuoteArg(package) + L" -Sha256 " + QuoteArg(Utf8ToWideLocal(sha256));
  }
  DWORD exitCode = 1;
  if (!RunProcessHidden(powershell, args, 300000, exitCode, error)) {
    if (error == "process_start_failed" || error == "process_timeout") return false;
    error = "updater_failed_" + std::to_string(exitCode);
    return false;
  }
  return true;
}

bool AuthorizeUpdateOnServer(const nlohmann::json& request, std::string& expectedSha,
                            long long& expectedSize, std::string& error) {
  expectedSha.clear();
  expectedSize = 0;
  error.clear();
  const std::string deviceId = request.value("deviceId", "");
  const std::string deviceSecret = request.value("deviceSecret", "");
  const std::string token = request.value("token", "");
  const std::string version = request.value("version", "");
  nlohmann::json body;
  body["deviceId"] = deviceId;
  body["deviceSecret"] = deviceSecret;
  body["token"] = token;
  body["version"] = version;
  const std::string payload = body.dump(-1, ' ', false);
  bool rejected = false;
  size_t tried = 0;
  for (const auto& item : request["serverUrls"]) {
    if (tried >= 4) break;
    if (!item.is_string()) continue;
    const std::string url = item.get<std::string>();
    if (url.empty() || url.size() > 2048) continue;
    tried++;
    std::string response;
    const int status = PostJson(url, "/api/client/update/authorize", payload, response);
    if (status == 200) {
      try {
        const nlohmann::json parsed = nlohmann::json::parse(response);
        if (parsed.is_object() && parsed.value("ok", false) &&
            parsed.value("version", std::string()) == version &&
            parsed.contains("sha256") && parsed["sha256"].is_string() &&
            parsed.contains("size") && parsed["size"].is_number_integer()) {
          expectedSha = parsed["sha256"].get<std::string>();
          expectedSize = parsed["size"].get<long long>();
          if (ValidSha256(expectedSha) && expectedSize > 0 &&
              expectedSize <= 512LL * 1024 * 1024 && expectedSize == request.value("size", -1LL)) {
            return true;
          }
          error = "update_metadata_mismatch";
          return false;
        }
      } catch (...) {
      }
      rejected = true;
    } else if (status == 400 || status == 401 || status == 403) {
      rejected = true;
    }
  }
  error = rejected ? "update_rejected" : "server_unreachable";
  return false;
}

void HandleUpdate(HANDLE pipe, HANDLE ioEvent, const nlohmann::json& request) {
  std::string action;
  std::string version;
  std::string error;
  try {
    action = request.value("action", "");
    version = request.value("version", "");
  } catch (...) {
    SendResponse(pipe, ioEvent, false, "bad_request");
    return;
  }
  if (!ValidUpdateVersion(version) || (action != "install" && action != "rollback")) {
    SendResponse(pipe, ioEvent, false, "bad_request");
    return;
  }

  if (action == "rollback") {
    // Restoring the immediately previous release must work even when the new
    // release cannot reach the server. The request is only accepted from the
    // installed updater and must match active.json exactly.
    nlohmann::json active;
    if (!ReadJsonFile(CurrentExeDirectory() + L"\\active.json", active)) {
      SendResponse(pipe, ioEvent, false, "active_state_missing");
      return;
    }
    const std::string activeVersion = active.value("version", "");
    const std::string previous = active.value("previous", "");
    const std::string requestedPrevious = request.value("previous", "");
    if (activeVersion != version || previous.empty() || previous != requestedPrevious ||
        !ValidUpdateVersion(previous)) {
      SendResponse(pipe, ioEvent, false, "rollback_state_mismatch");
      return;
    }
    const bool ok = RunUpdaterScript(L"Rollback", version, L"", "", error);
    SendResponse(pipe, ioEvent, ok, ok ? std::string() : error);
    return;
  }

  const std::string sha256 = request.value("sha256", "");
  const std::string token = request.value("token", "");
  const std::string deviceId = request.value("deviceId", "");
  const std::string deviceSecret = request.value("deviceSecret", "");
  const std::string package = request.value("packagePath", "");
  if (!ValidSha256(sha256) || token.empty() || token.size() > 256 || deviceId.empty() ||
      deviceId.size() > 80 || deviceSecret.empty() || deviceSecret.size() > 512 ||
      package.empty() || package.size() > 2048 ||
      !request.contains("serverUrls") || !request["serverUrls"].is_array() ||
      !request.contains("size") || !request["size"].is_number_integer()) {
    SendResponse(pipe, ioEvent, false, "bad_request");
    return;
  }
  std::string expectedSha;
  long long expectedSize = 0;
  if (!AuthorizeUpdateOnServer(request, expectedSha, expectedSize, error)) {
    SendResponse(pipe, ioEvent, false, error.empty() ? "update_rejected" : error);
    return;
  }
  if (_stricmp(expectedSha.c_str(), sha256.c_str()) != 0) {
    SendResponse(pipe, ioEvent, false, "update_hash_mismatch");
    return;
  }
  std::wstring packagePath = Utf8ToWideLocal(package);
  wchar_t fullPath[4096] = {0};
  if (GetFullPathNameW(packagePath.c_str(), _countof(fullPath), fullPath, nullptr) == 0) {
    SendResponse(pipe, ioEvent, false, "package_path_invalid");
    return;
  }
  packagePath = fullPath;
  WIN32_FILE_ATTRIBUTE_DATA data{};
  if (!GetFileAttributesExW(packagePath.c_str(), GetFileExInfoStandard, &data) ||
      (data.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY)) {
    SendResponse(pipe, ioEvent, false, "package_missing");
    return;
  }
  const long long fileSize =
      (static_cast<long long>(data.nFileSizeHigh) << 32) | static_cast<long long>(data.nFileSizeLow);
  if (fileSize != expectedSize) {
    SendResponse(pipe, ioEvent, false, "package_size_mismatch");
    return;
  }
  const bool ok = RunUpdaterScript(L"Install", version, packagePath, expectedSha, error);
  SendResponse(pipe, ioEvent, ok, ok ? std::string() : error);
}

void HandleClient(HANDLE pipe, HANDLE ioEvent) {
  if (!IsTrustedClient(pipe)) {
    SendResponse(pipe, ioEvent, false, "bad_client");
    return;
  }
  std::string line;
  if (!ReadPipeLine(pipe, ioEvent, line, 5000) || line.empty()) {
    SendResponse(pipe, ioEvent, false, "bad_request");
    return;
  }
  nlohmann::json request;
  try {
    request = nlohmann::json::parse(line);
  } catch (...) {
    SendResponse(pipe, ioEvent, false, "bad_request");
    return;
  }
  if (!request.is_object()) {
    SendResponse(pipe, ioEvent, false, "bad_request");
    return;
  }
  const std::string command = request.value("command", "");
  if (command == "update") {
    HandleUpdate(pipe, ioEvent, request);
    return;
  }
  if (command != "uninstall") {
    SendResponse(pipe, ioEvent, false, "bad_request");
    return;
  }
  if (!UninstallerExists()) {
    SendResponse(pipe, ioEvent, false, "uninstaller_missing");
    return;
  }
  std::string error;
  if (!ValidateToken(request, error)) {
    SendResponse(pipe, ioEvent, false, error);
    return;
  }
  PROCESS_INFORMATION uninstaller{};
  if (!StartUninstallerSuspended(uninstaller, error)) {
    SendResponse(pipe, ioEvent, false, error);
    return;
  }
  if (!SendResponse(pipe, ioEvent, true)) {
    // The agent may have disappeared; still finish the authorized uninstall.
  }
  CleanupBeforeUninstall();
  ResumeThread(uninstaller.hThread);
  CloseHandle(uninstaller.hThread);
  CloseHandle(uninstaller.hProcess);
}

void PipeServerLoop() {
  PSECURITY_DESCRIPTOR descriptor = nullptr;
  ConvertStringSecurityDescriptorToSecurityDescriptorW(
      L"D:(A;;GA;;;SY)(A;;GA;;;BA)(A;;GA;;;AU)", SDDL_REVISION_1, &descriptor, nullptr);
  SECURITY_ATTRIBUTES sa{};
  sa.nLength = sizeof(sa);
  sa.lpSecurityDescriptor = descriptor;
  sa.bInheritHandle = FALSE;

  while (!g_stopping.load()) {
    HANDLE pipe = CreateNamedPipeW(
        UninstallCleanup::kServicePipeName, PIPE_ACCESS_DUPLEX | FILE_FLAG_OVERLAPPED,
        PIPE_TYPE_BYTE | PIPE_READMODE_BYTE | PIPE_WAIT, 1, kPipeBufferBytes, kPipeBufferBytes, 0,
        descriptor != nullptr ? &sa : nullptr);
    if (pipe == INVALID_HANDLE_VALUE) {
      Sleep(500);
      continue;
    }
    HANDLE ioEvent = CreateEventW(nullptr, TRUE, FALSE, nullptr);
    if (ioEvent == nullptr) {
      CloseHandle(pipe);
      Sleep(250);
      continue;
    }
    OVERLAPPED ov{};
    ov.hEvent = ioEvent;
    BOOL connected = FALSE;
    if (ConnectNamedPipe(pipe, &ov)) {
      connected = TRUE;
    } else {
      const DWORD err = GetLastError();
      if (err == ERROR_PIPE_CONNECTED) {
        connected = TRUE;
      } else if (err == ERROR_IO_PENDING) {
        HANDLE waits[2] = {ioEvent, g_stopEvent};
        const DWORD wait = WaitForMultipleObjects(2, waits, FALSE, INFINITE);
        if (wait == WAIT_OBJECT_0) {
          DWORD ignored = 0;
          connected = GetOverlappedResult(pipe, &ov, &ignored, TRUE) ? TRUE : FALSE;
        } else if (wait == WAIT_OBJECT_0 + 1) {
          CancelIoEx(pipe, &ov);
        }
      }
    }
    if (connected) {
      HandleClient(pipe, ioEvent);
      DisconnectNamedPipe(pipe);
    }
    CloseHandle(ioEvent);
    CloseHandle(pipe);
  }
  if (descriptor != nullptr) LocalFree(descriptor);
}

VOID WINAPI ServiceMain(DWORD /*argc*/, LPWSTR* /*argv*/) {
  g_statusHandle = RegisterServiceCtrlHandlerW(UninstallCleanup::kServiceName, ServiceCtrlHandler);
  if (g_statusHandle == nullptr) return;
  ReportStatus(SERVICE_START_PENDING, 0, 10000);
  g_stopEvent = CreateEventW(nullptr, TRUE, FALSE, nullptr);
  if (g_stopEvent == nullptr) {
    ReportStatus(SERVICE_STOPPED, GetLastError());
    return;
  }
  ReportStatus(SERVICE_RUNNING);
  PipeServerLoop();
  g_stopping.store(true);
  SetEvent(g_stopEvent);
  ReportStatus(SERVICE_STOPPED);
  CloseHandle(g_stopEvent);
  g_stopEvent = nullptr;
}

bool StopAndDeleteService() {
  SC_HANDLE scm = OpenSCManagerW(nullptr, nullptr, SC_MANAGER_CONNECT);
  if (scm == nullptr) return false;
  SC_HANDLE service = OpenServiceW(scm, UninstallCleanup::kServiceName,
                                   SERVICE_STOP | SERVICE_QUERY_STATUS | DELETE);
  bool ok = true;
  if (service == nullptr) {
    const DWORD err = GetLastError();
    ok = err == ERROR_SERVICE_DOES_NOT_EXIST;
  } else {
    SERVICE_STATUS status{};
    if (QueryServiceStatus(service, &status) && status.dwCurrentState != SERVICE_STOPPED) {
      ControlService(service, SERVICE_CONTROL_STOP, &status);
      for (int i = 0; i < 80; ++i) {
        if (!QueryServiceStatus(service, &status) || status.dwCurrentState == SERVICE_STOPPED) break;
        Sleep(200);
      }
    }
    if (!DeleteService(service)) {
      const DWORD err = GetLastError();
      if (err != ERROR_SERVICE_MARKED_FOR_DELETE) ok = false;
    }
    CloseServiceHandle(service);
  }
  CloseServiceHandle(scm);
  return ok;
}

bool InstallAndStartService() {
  if (!StopAndDeleteService()) return false;
  const std::wstring exe = CurrentExePath();
  if (exe.empty()) return false;
  const std::wstring command = L"\"" + exe + L"\"";
  SC_HANDLE scm = OpenSCManagerW(nullptr, nullptr, SC_MANAGER_CREATE_SERVICE);
  if (scm == nullptr) return false;
  SC_HANDLE service = CreateServiceW(
      scm, UninstallCleanup::kServiceName, kServiceDisplayName, SERVICE_ALL_ACCESS,
      SERVICE_WIN32_OWN_PROCESS, SERVICE_AUTO_START, SERVICE_ERROR_NORMAL, command.c_str(),
      nullptr, nullptr, nullptr, nullptr, nullptr);
  bool ok = service != nullptr;
  if (service != nullptr) {
    SERVICE_DESCRIPTIONW description{};
    description.lpDescription = const_cast<LPWSTR>(kServiceDescription);
    ChangeServiceConfig2W(service, SERVICE_CONFIG_DESCRIPTION, &description);
    if (!StartServiceW(service, 0, nullptr)) {
      const DWORD err = GetLastError();
      ok = err == ERROR_SERVICE_ALREADY_RUNNING;
    }
    CloseServiceHandle(service);
  }
  CloseServiceHandle(scm);
  return ok;
}

}  // namespace

int WINAPI wWinMain(HINSTANCE /*instance*/, HINSTANCE /*previous*/, PWSTR /*cmdLine*/, int /*show*/) {
  int argc = 0;
  LPWSTR* argv = CommandLineToArgvW(GetCommandLineW(), &argc);
  bool install = false;
  bool uninstall = false;
  if (argv != nullptr) {
    for (int i = 1; i < argc; ++i) {
      if (_wcsicmp(argv[i], L"--install") == 0) install = true;
      if (_wcsicmp(argv[i], L"--uninstall") == 0) uninstall = true;
    }
    LocalFree(argv);
  }
  if (install) return InstallAndStartService() ? 0 : 1;
  if (uninstall) return StopAndDeleteService() ? 0 : 1;

  SERVICE_TABLE_ENTRYW table[] = {
      {const_cast<LPWSTR>(UninstallCleanup::kServiceName), ServiceMain},
      {nullptr, nullptr},
  };
  if (!StartServiceCtrlDispatcherW(table)) return 1;
  return 0;
}
