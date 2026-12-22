// iLockServerLauncher: the stable server supervisor. It runs the Python server
// as a LocalSystem Windows service, launches the active release from
// ``releases\<version>\app`` (with the legacy ``app`` directory as a fallback),
// applies staged server updates requested through ``data\update\apply.json``
// and rolls back when the new release fails its /api/health check.

#include <windows.h>
#include <winsvc.h>
#include <shellapi.h>
#include <winhttp.h>

#include <algorithm>
#include <atomic>
#include <chrono>
#include <cwchar>
#include <filesystem>
#include <fstream>
#include <string>
#include <vector>

#include <nlohmann/json.hpp>

namespace {

namespace fs = std::filesystem;
using json = nlohmann::json;

constexpr wchar_t kServiceName[] = L"iLockServer";
constexpr wchar_t kDisplayName[] = L"iLock 服务端";
constexpr wchar_t kDescription[] =
    L"iLock 教室一体机管理服务端：管理版本目录并自动切换/回滚服务端更新。";
constexpr wchar_t kRuntimeRelative[] = L"runtime\\python.exe";
constexpr wchar_t kLegacyAppRelative[] = L"app";
constexpr wchar_t kReleasesRelative[] = L"releases";
constexpr wchar_t kActiveFile[] = L"active.json";
constexpr wchar_t kDataRelative[] = L"data";
constexpr wchar_t kDownloadsRelative[] = L"data\\downloads";
constexpr wchar_t kUpdateRelative[] = L"data\\update";
constexpr wchar_t kApplyFile[] = L"apply.json";
constexpr wchar_t kResultFile[] = L"result.json";
constexpr wchar_t kLauncherStateFile[] = L"launcher-state.json";
constexpr wchar_t kStdoutLogRelative[] = L"data\\server.out.log";
constexpr wchar_t kStderrLogRelative[] = L"data\\server.err.log";
constexpr wchar_t kServiceLogRelative[] = L"data\\service.log";
constexpr unsigned short kServerPort = 8000;
constexpr DWORD kStartupHealthTimeoutMs = 45000;
constexpr DWORD kPollIntervalMs = 1000;

SERVICE_STATUS g_status{};
SERVICE_STATUS_HANDLE g_statusHandle = nullptr;
HANDLE g_stopEvent = nullptr;
std::atomic<bool> g_stopping{false};
std::wstring g_exePath;
std::wstring g_installDir;

struct ActiveInfo {
  std::string version;
  std::string previous;
  std::string sha256;
  bool verified = true;
  bool valid = false;
};

struct ApplyRequest {
  std::string version;
  std::string previous;
  std::string sha256;
  bool valid = false;
  std::string error;
};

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

std::string Narrow(const std::wstring& value) {
  if (value.empty()) return std::string();
  int size = WideCharToMultiByte(CP_UTF8, 0, value.data(), static_cast<int>(value.size()),
                                 nullptr, 0, nullptr, nullptr);
  if (size <= 0) return std::string();
  std::string out(static_cast<size_t>(size), '\0');
  WideCharToMultiByte(CP_UTF8, 0, value.data(), static_cast<int>(value.size()), out.data(), size,
                      nullptr, nullptr);
  return out;
}

std::wstring Widen(const std::string& value) {
  if (value.empty()) return std::wstring();
  int size = MultiByteToWideChar(CP_UTF8, 0, value.data(), static_cast<int>(value.size()),
                                 nullptr, 0);
  if (size <= 0) return std::wstring();
  std::wstring out(static_cast<size_t>(size), L'\0');
  MultiByteToWideChar(CP_UTF8, 0, value.data(), static_cast<int>(value.size()), out.data(), size);
  return out;
}

std::wstring IsoNow() {
  SYSTEMTIME st{};
  GetSystemTime(&st);
  wchar_t buf[64] = {0};
  swprintf_s(buf, L"%04u-%02u-%02uT%02u:%02u:%02u.%03uZ", st.wYear, st.wMonth, st.wDay,
             st.wHour, st.wMinute, st.wSecond, st.wMilliseconds);
  return buf;
}

void AppendLog(const std::wstring& name, const std::string& text) {
  std::wstring path = g_installDir.empty() ? name : (g_installDir + L"\\" + name);
  HANDLE file = CreateFileW(path.c_str(), FILE_APPEND_DATA, FILE_SHARE_READ | FILE_SHARE_WRITE,
                            nullptr, OPEN_ALWAYS, FILE_ATTRIBUTE_NORMAL, nullptr);
  if (file == INVALID_HANDLE_VALUE) return;
  const std::string line = "[" + Narrow(IsoNow()) + "] " + text + "\r\n";
  DWORD written = 0;
  WriteFile(file, line.data(), static_cast<DWORD>(line.size()), &written, nullptr);
  CloseHandle(file);
}

void Log(const std::string& text) { AppendLog(kServiceLogRelative, text); }

bool ReadTextFile(const fs::path& path, std::string& out) {
  std::ifstream file(path, std::ios::binary);
  if (!file) return false;
  file.seekg(0, std::ios::end);
  std::streamoff size = file.tellg();
  if (size < 0 || size > 8 * 1024 * 1024) return false;
  file.seekg(0, std::ios::beg);
  out.resize(static_cast<size_t>(size));
  if (size > 0) file.read(out.data(), size);
  return file.good() || file.eof();
}

bool ReadJsonFile(const fs::path& path, json& out) {
  std::string text;
  if (!ReadTextFile(path, text)) return false;
  try {
    out = json::parse(text);
  } catch (...) {
    return false;
  }
  return out.is_object();
}

bool WriteFileAtomic(const fs::path& path, const std::string& data) {
  std::error_code ec;
  if (path.has_parent_path()) fs::create_directories(path.parent_path(), ec);
  fs::path tmp = path;
  tmp += L".tmp-" + std::to_wstring(GetCurrentProcessId());
  {
    std::ofstream file(tmp, std::ios::binary | std::ios::trunc);
    if (!file) return false;
    file.write(data.data(), static_cast<std::streamsize>(data.size()));
    file.flush();
    if (!file) {
      file.close();
      fs::remove(tmp, ec);
      return false;
    }
  }
  if (!MoveFileExW(tmp.c_str(), path.c_str(),
                   MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH)) {
    fs::remove(tmp, ec);
    return false;
  }
  return true;
}

void WriteJsonAtomic(const fs::path& path, const json& value) {
  const std::string text = value.dump(2, ' ', false);
  if (!WriteFileAtomic(path, text)) {
    Log("failed to write " + Narrow(path.wstring()));
  }
}

fs::path InstallRoot() { return fs::path(g_installDir); }
fs::path DataDir() { return InstallRoot() / kDataRelative; }
fs::path UpdateDir() { return InstallRoot() / kUpdateRelative; }
fs::path ReleasesDir() { return InstallRoot() / kReleasesRelative; }
fs::path ActivePath() { return InstallRoot() / kActiveFile; }
fs::path ApplyPath() { return UpdateDir() / kApplyFile; }
fs::path ResultPath() { return UpdateDir() / kResultFile; }
fs::path LauncherStatePath() { return UpdateDir() / kLauncherStateFile; }

bool IsValidVersion(const std::string& value) {
  if (value.empty() || value.size() > 24) return false;
  int parts = 0;
  size_t start = 0;
  while (start <= value.size()) {
    size_t dot = value.find('.', start);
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

std::vector<unsigned> VersionKey(const std::string& value) {
  std::vector<unsigned> out;
  size_t start = 0;
  while (start <= value.size() && out.size() < 4) {
    size_t dot = value.find('.', start);
    const size_t end = dot == std::string::npos ? value.size() : dot;
    unsigned part = 0;
    for (size_t i = start; i < end; ++i) part = part * 10 + static_cast<unsigned>(value[i] - '0');
    out.push_back(part);
    if (dot == std::string::npos) break;
    start = dot + 1;
  }
  while (out.size() < 4) out.push_back(0);
  return out;
}

bool VersionLess(const std::string& a, const std::string& b) {
  return VersionKey(a) < VersionKey(b);
}

fs::path AppDirFor(const std::string& version) {
  if (version.empty()) return InstallRoot() / kLegacyAppRelative;
  return ReleasesDir() / Widen(version) / L"app";
}

bool LegacyAppValid() {
  std::error_code ec;
  return fs::is_regular_file(AppDirFor("") / L"ilock_server" / L"__main__.py", ec);
}

bool ReleaseAppValid(const std::string& version, std::string* error = nullptr) {
  if (!IsValidVersion(version)) {
    if (error) *error = "invalid_version";
    return false;
  }
  const fs::path app = AppDirFor(version);
  std::error_code ec;
  if (!fs::is_regular_file(app / L"ilock_server" / L"__main__.py", ec) ||
      !fs::is_regular_file(app / L"ilock_server" / L"api.py", ec)) {
    if (error) *error = "missing_app";
    return false;
  }
  json meta;
  if (!ReadJsonFile(app / L"release.json", meta)) {
    if (error) *error = "missing_release_metadata";
    return false;
  }
  if (meta.value("version", std::string()) != version) {
    if (error) *error = "release_version_mismatch";
    return false;
  }
  return true;
}

ActiveInfo ReadActive() {
  ActiveInfo out;
  json data;
  if (!ReadJsonFile(ActivePath(), data)) return out;
  out.version = data.value("version", std::string());
  out.previous = data.value("previous", std::string());
  out.sha256 = data.value("sha256", std::string());
  out.verified = data.value("verified", true);
  out.valid = IsValidVersion(out.version);
  return out;
}

json ActiveJson(const std::string& version, const std::string& previous,
                const std::string& sha256, bool verified) {
  json out = json::object();
  out["version"] = version;
  out["previous"] = previous;
  out["sha256"] = sha256;
  out["verified"] = verified;
  out["updatedAt"] = Narrow(IsoNow());
  return out;
}

void WriteActive(const std::string& version, const std::string& previous,
                 const std::string& sha256, bool verified) {
  WriteJsonAtomic(ActivePath(), ActiveJson(version, previous, sha256, verified));
}

std::string HighestRelease() {
  std::string best;
  std::error_code ec;
  const fs::path releases = ReleasesDir();
  if (!fs::is_directory(releases, ec)) return best;
  for (const auto& entry : fs::directory_iterator(releases, ec)) {
    if (!entry.is_directory(ec)) continue;
    const std::string version = Narrow(entry.path().filename().wstring());
    if (!IsValidVersion(version)) continue;
    if (!ReleaseAppValid(version)) continue;
    if (best.empty() || VersionLess(best, version)) best = version;
  }
  return best;
}

void WriteLauncherState(const std::string& state, const std::string& version, DWORD pid,
                        const std::string& message) {
  json out = json::object();
  out["state"] = state;
  out["version"] = version;
  out["pid"] = pid;
  out["message"] = message;
  out["at"] = Narrow(IsoNow());
  WriteJsonAtomic(LauncherStatePath(), out);
}

void WriteResult(const std::string& status, const std::string& version,
                 const std::string& previous, const std::string& message) {
  json out = json::object();
  out["status"] = status;
  out["version"] = version;
  out["previous"] = previous;
  out["message"] = message;
  out["at"] = Narrow(IsoNow());
  WriteJsonAtomic(ResultPath(), out);
  Log("update result: " + status + " version=" + version + " previous=" + previous +
      (message.empty() ? std::string() : " message=" + message));
}

bool ApplyRequestPresent() {
  std::error_code ec;
  return fs::is_regular_file(ApplyPath(), ec);
}

ApplyRequest ReadApplyRequest() {
  ApplyRequest out;
  json data;
  if (!ReadJsonFile(ApplyPath(), data)) {
    out.error = "apply request is not valid JSON";
    return out;
  }
  out.version = data.value("version", std::string());
  out.previous = data.value("previous", std::string());
  out.sha256 = data.value("sha256", std::string());
  if (!IsValidVersion(out.version)) {
    out.error = "apply request has an invalid version";
    return out;
  }
  if (out.previous == out.version) out.previous.clear();
  out.valid = true;
  return out;
}

void RemoveApplyRequest() {
  std::error_code ec;
  fs::remove(ApplyPath(), ec);
}

bool ServerChildStart(const std::string& version, PROCESS_INFORMATION& process,
                      std::wstring& command, std::string& error) {
  const fs::path app = AppDirFor(version);
  const fs::path python = InstallRoot() / kRuntimeRelative;
  const fs::path data = DataDir();
  const fs::path downloads = InstallRoot() / kDownloadsRelative;
  std::error_code ec;
  fs::create_directories(data, ec);
  fs::create_directories(downloads, ec);
  if (!fs::is_regular_file(python, ec)) {
    error = "python runtime missing";
    return false;
  }
  if (!fs::is_directory(app, ec)) {
    error = "app directory missing for version " + (version.empty() ? "legacy" : version);
    return false;
  }

  command = L"\"" + python.wstring() + L"\" -m ilock_server --host 0.0.0.0 --port " +
            std::to_wstring(kServerPort) + L" --data-dir \"" + data.wstring() +
            L"\" --downloads-dir \"" + downloads.wstring() + L"\"";

  STARTUPINFOW si{};
  si.cb = sizeof(si);
  si.dwFlags = STARTF_USESHOWWINDOW | STARTF_USESTDHANDLES;
  si.wShowWindow = SW_HIDE;
  SECURITY_ATTRIBUTES inheritable{};
  inheritable.nLength = sizeof(inheritable);
  inheritable.bInheritHandle = TRUE;
  HANDLE nul = CreateFileW(L"NUL", GENERIC_READ, FILE_SHARE_READ | FILE_SHARE_WRITE, &inheritable,
                           OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, nullptr);
  HANDLE out = CreateFileW((InstallRoot() / kStdoutLogRelative).c_str(), FILE_APPEND_DATA,
                           FILE_SHARE_READ | FILE_SHARE_WRITE, &inheritable, OPEN_ALWAYS,
                           FILE_ATTRIBUTE_NORMAL, nullptr);
  HANDLE err = CreateFileW((InstallRoot() / kStderrLogRelative).c_str(), FILE_APPEND_DATA,
                           FILE_SHARE_READ | FILE_SHARE_WRITE, &inheritable, OPEN_ALWAYS,
                           FILE_ATTRIBUTE_NORMAL, nullptr);
  si.hStdInput = nul;
  si.hStdOutput = out;
  si.hStdError = err;

  std::wstring mutableCommand = command;
  const BOOL started = CreateProcessW(
      python.c_str(), mutableCommand.data(), nullptr, nullptr, TRUE, CREATE_NO_WINDOW,
      nullptr, app.c_str(), &si, &process);
  const DWORD lastError = started ? 0 : GetLastError();
  if (nul != INVALID_HANDLE_VALUE) CloseHandle(nul);
  if (out != INVALID_HANDLE_VALUE) CloseHandle(out);
  if (err != INVALID_HANDLE_VALUE) CloseHandle(err);
  if (!started) {
    error = "CreateProcess failed for " + Narrow(app.wstring()) + ": " +
            std::to_string(lastError);
    return false;
  }
  return true;
}

void StopServerProcess(PROCESS_INFORMATION& process) {
  if (process.hProcess == nullptr) return;
  TerminateProcess(process.hProcess, 0);
  WaitForSingleObject(process.hProcess, 10000);
  CloseHandle(process.hProcess);
  CloseHandle(process.hThread);
  process = PROCESS_INFORMATION{};
}

bool HttpHealth(const std::string& expectedVersion) {
  HINTERNET session = WinHttpOpen(L"iLockServerLauncher/0.2.0", WINHTTP_ACCESS_TYPE_NO_PROXY,
                                  WINHTTP_NO_PROXY_NAME, WINHTTP_NO_PROXY_BYPASS, 0);
  if (session == nullptr) return false;
  WinHttpSetTimeouts(session, 800, 1000, 1000, 1500);
  HINTERNET connect = WinHttpConnect(session, L"127.0.0.1", kServerPort, 0);
  HINTERNET request = nullptr;
  if (connect != nullptr) {
    request = WinHttpOpenRequest(connect, L"GET", L"/api/health", nullptr, WINHTTP_NO_REFERER,
                                 WINHTTP_DEFAULT_ACCEPT_TYPES, 0);
  }
  bool healthy = false;
  if (request != nullptr) {
    if (WinHttpSendRequest(request, WINHTTP_NO_ADDITIONAL_HEADERS, 0, nullptr, 0, 0, 0) &&
        WinHttpReceiveResponse(request, nullptr)) {
      DWORD rawStatus = 0;
      DWORD rawStatusSize = sizeof(rawStatus);
      if (WinHttpQueryHeaders(request, WINHTTP_QUERY_STATUS_CODE | WINHTTP_QUERY_FLAG_NUMBER,
                              WINHTTP_HEADER_NAME_BY_INDEX, &rawStatus, &rawStatusSize,
                              WINHTTP_NO_HEADER_INDEX) &&
          rawStatus == 200) {
        std::string body;
        for (;;) {
          DWORD available = 0;
          if (!WinHttpQueryDataAvailable(request, &available) || available == 0) break;
          if (body.size() + available > 65536) break;
          std::vector<char> chunk(available);
          DWORD read = 0;
          if (!WinHttpReadData(request, chunk.data(), available, &read) || read == 0) break;
          body.append(chunk.data(), read);
        }
        try {
          const json parsed = json::parse(body);
          if (parsed.value("ok", false)) {
            const std::string version = parsed.value("version", std::string());
            healthy = expectedVersion.empty() ? true : version == expectedVersion;
          }
        } catch (...) {
        }
      }
    }
  }
  if (request != nullptr) WinHttpCloseHandle(request);
  if (connect != nullptr) WinHttpCloseHandle(connect);
  WinHttpCloseHandle(session);
  return healthy;
}

bool WaitForHealthy(PROCESS_INFORMATION& process, const std::string& version, DWORD timeoutMs) {
  const auto deadline = std::chrono::steady_clock::now() + std::chrono::milliseconds(timeoutMs);
  while (!g_stopping.load() && std::chrono::steady_clock::now() < deadline) {
    if (WaitForSingleObject(process.hProcess, 0) == WAIT_OBJECT_0) return false;
    if (HttpHealth(version)) {
      return WaitForSingleObject(process.hProcess, 0) != WAIT_OBJECT_0;
    }
    for (int i = 0; i < 5 && !g_stopping.load(); ++i) Sleep(100);
  }
  return false;
}

std::string ChooseVersion(const ActiveInfo& active) {
  if (active.valid && ReleaseAppValid(active.version)) return active.version;
  const std::string highest = HighestRelease();
  if (!highest.empty()) return highest;
  if (LegacyAppValid()) return std::string();
  return std::string();
}

bool HasUsableVersion(const ActiveInfo& active) {
  return (active.valid && ReleaseAppValid(active.version)) || !HighestRelease().empty() ||
         LegacyAppValid();
}

// Switch active.json to a staged release, or fail with a result file. The
// caller stops the current child and loops again; the new release is then
// health-checked by the normal startup path (verified=false).
void ApplyStagedRelease(const ActiveInfo& active) {
  ApplyRequest request = ReadApplyRequest();
  if (!request.valid) {
    WriteResult("failed", "", active.version, request.error);
    RemoveApplyRequest();
    return;
  }
  std::string error;
  if (!ReleaseAppValid(request.version, &error)) {
    WriteResult("failed", request.version, active.version,
                "staged release is not usable: " + error);
    RemoveApplyRequest();
    return;
  }
  if (request.version == active.version) {
    WriteResult("failed", request.version, active.version, "release is already active");
    RemoveApplyRequest();
    return;
  }
  std::string previous;
  if (active.valid && ReleaseAppValid(active.version)) {
    previous = active.version;
  } else if (IsValidVersion(request.previous) && request.previous != request.version &&
             ReleaseAppValid(request.previous)) {
    previous = request.previous;
  }
  // Never delete/overwrite the running release; the staged version has its own
  // directory. Write the pointer atomically after the request is understood.
  WriteActive(request.version, previous, request.sha256, false);
  RemoveApplyRequest();
  Log("switching active release to " + request.version + " (previous=" +
      (previous.empty() ? std::string("-") : previous) + ")");
}

void RollbackFailedRelease(const ActiveInfo& active) {
  std::string previous = active.previous;
  if (previous.empty() || previous == active.version || !ReleaseAppValid(previous)) {
    previous = HighestRelease();
    if (previous == active.version) previous.clear();
  }
  if (!previous.empty() && ReleaseAppValid(previous)) {
    WriteActive(previous, "", "", true);
    WriteResult("rolled-back", active.version, previous,
                "new release did not become healthy; restored previous release");
    Log("rolled back to " + previous);
    return;
  }
  if (LegacyAppValid() && !active.version.empty()) {
    WriteActive("", "", "", true);
    WriteResult("rolled-back", active.version, "",
                "new release did not become healthy; restored legacy app");
    Log("rolled back to legacy app");
    return;
  }
  WriteResult("failed", active.version, "", "new release did not become healthy and no rollback target exists");
  // Keep the pointer but mark it verified so the supervisor keeps retrying
  // without writing a new failed result on every cycle.
  WriteActive(active.version, active.previous, active.sha256, true);
}

void SupervisorLoop() {
  SetEnvironmentVariableW(L"ILOCK_INSTALL_ROOT", g_installDir.c_str());
  SetEnvironmentVariableW(L"ILOCK_LAUNCHER", L"1");
  Log("launcher starting; installDir=" + Narrow(g_installDir));

  while (!g_stopping.load()) {
    const ActiveInfo active = ReadActive();
    if (!HasUsableVersion(active)) {
      WriteLauncherState("error", active.version, 0, "no usable server release");
      Log("no usable server release found");
      for (int i = 0; i < 30 && !g_stopping.load(); ++i) Sleep(100);
      continue;
    }
    std::string version;
    if (active.valid && ReleaseAppValid(active.version)) {
      version = active.version;
    } else {
      version = ChooseVersion(active);
    }
    const bool justApplied = active.valid && !active.verified && version == active.version;
    if (!active.valid && !version.empty()) {
      // Repair a missing/legacy pointer so later restarts use the same release.
      WriteActive(version, "", "", true);
    }

    PROCESS_INFORMATION child{};
    std::wstring command;
    std::string startError;
    if (!ServerChildStart(version, child, command, startError)) {
      Log("failed to start release " + (version.empty() ? "legacy" : version) + ": " + startError);
      WriteLauncherState("error", version, 0, startError);
      for (int i = 0; i < 30 && !g_stopping.load(); ++i) Sleep(100);
      if (justApplied) RollbackFailedRelease(active);
      continue;
    }

    WriteLauncherState("starting", version, child.dwProcessId, "");
    Log("started release " + (version.empty() ? "legacy" : version) + " pid=" +
        std::to_string(child.dwProcessId));
    const bool healthy = WaitForHealthy(child, version, kStartupHealthTimeoutMs);
    if (!healthy) {
      const bool stopped = g_stopping.load();
      StopServerProcess(child);
      if (stopped) break;
      Log("release " + (version.empty() ? "legacy" : version) +
          " failed the startup health check");
      WriteLauncherState("error", version, 0, "startup health check failed");
      if (justApplied) {
        RollbackFailedRelease(active);
      } else if (!version.empty() && !active.previous.empty() &&
                 active.previous != version && ReleaseAppValid(active.previous)) {
        RollbackFailedRelease(active);
      } else {
        for (int i = 0; i < 30 && !g_stopping.load(); ++i) Sleep(100);
      }
      continue;
    }

    if (justApplied) {
      WriteActive(version, active.previous, active.sha256, true);
      WriteResult("succeeded", version, active.previous,
                  "new release passed the startup health check");
    } else if (active.version.empty() && !version.empty()) {
      WriteActive(version, "", "", true);
    }
    WriteLauncherState("running", version, child.dwProcessId, "");

    bool apply = false;
    while (!g_stopping.load()) {
      HANDLE waits[2] = {child.hProcess, g_stopEvent};
      const DWORD wait = WaitForMultipleObjects(2, waits, FALSE, kPollIntervalMs);
      if (wait == WAIT_OBJECT_0 + 1) break;
      if (wait == WAIT_OBJECT_0) {
        DWORD code = 0;
        GetExitCodeProcess(child.hProcess, &code);
        Log("server child exited with code " + std::to_string(code));
        break;
      }
      if (ApplyRequestPresent()) {
        apply = true;
        break;
      }
    }
    if (g_stopping.load()) {
      StopServerProcess(child);
      break;
    }
    if (apply) {
      StopServerProcess(child);
      ApplyStagedRelease(ReadActive());
      continue;
    }
    if (WaitForSingleObject(child.hProcess, 0) == WAIT_OBJECT_0) {
      CloseHandle(child.hProcess);
      CloseHandle(child.hThread);
      child = PROCESS_INFORMATION{};
      for (int i = 0; i < 30 && !g_stopping.load(); ++i) Sleep(100);
    }
  }
  WriteLauncherState("stopped", "", 0, "");
  Log("launcher stopped");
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
        ReportStatus(SERVICE_STOP_PENDING, 0, 15000);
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

bool StopAndDeleteService() {
  SC_HANDLE scm = OpenSCManagerW(nullptr, nullptr, SC_MANAGER_CONNECT);
  if (scm == nullptr) return false;
  SC_HANDLE service = OpenServiceW(scm, kServiceName,
                                   SERVICE_STOP | SERVICE_QUERY_STATUS | DELETE);
  bool ok = true;
  if (service == nullptr) {
    const DWORD err = GetLastError();
    ok = err == ERROR_SERVICE_DOES_NOT_EXIST;
  } else {
    SERVICE_STATUS status{};
    if (QueryServiceStatus(service, &status) && status.dwCurrentState != SERVICE_STOPPED) {
      ControlService(service, SERVICE_CONTROL_STOP, &status);
      for (int i = 0; i < 100; ++i) {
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
      scm, kServiceName, kDisplayName, SERVICE_ALL_ACCESS, SERVICE_WIN32_OWN_PROCESS,
      SERVICE_AUTO_START, SERVICE_ERROR_NORMAL, command.c_str(), nullptr, nullptr, nullptr,
      nullptr, nullptr);
  bool ok = service != nullptr;
  if (service != nullptr) {
    SERVICE_DESCRIPTIONW description{};
    description.lpDescription = const_cast<LPWSTR>(kDescription);
    ChangeServiceConfig2W(service, SERVICE_CONFIG_DESCRIPTION, &description);

    SC_ACTION actions[3] = {
        {SC_ACTION_RESTART, 5000},
        {SC_ACTION_RESTART, 15000},
        {SC_ACTION_RESTART, 60000},
    };
    SERVICE_FAILURE_ACTIONSW failure{};
    failure.dwResetPeriod = 86400;
    failure.cActions = 3;
    failure.lpsaActions = actions;
    ChangeServiceConfig2W(service, SERVICE_CONFIG_FAILURE_ACTIONS, &failure);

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

VOID WINAPI ServiceMain(DWORD argc, LPWSTR* argv);

int WINAPI wWinMain(HINSTANCE /*instance*/, HINSTANCE /*previous*/, PWSTR /*cmdLine*/, int /*show*/) {
  int argc = 0;
  LPWSTR* argv = CommandLineToArgvW(GetCommandLineW(), &argc);
  bool install = false;
  bool uninstall = false;
  bool console = false;
  if (argv != nullptr) {
    for (int i = 1; i < argc; ++i) {
      if (_wcsicmp(argv[i], L"--install") == 0) install = true;
      if (_wcsicmp(argv[i], L"--uninstall") == 0) uninstall = true;
      if (_wcsicmp(argv[i], L"--console") == 0) console = true;
    }
    LocalFree(argv);
  }
  if (install) return InstallAndStartService() ? 0 : 1;
  if (uninstall) return StopAndDeleteService() ? 0 : 1;
  if (console) {
    g_exePath = CurrentExePath();
    g_installDir = fs::path(g_exePath).parent_path().wstring();
    g_stopEvent = CreateEventW(nullptr, TRUE, FALSE, nullptr);
    SupervisorLoop();
    if (g_stopEvent != nullptr) CloseHandle(g_stopEvent);
    return 0;
  }

  SERVICE_TABLE_ENTRYW table[] = {
      {const_cast<LPWSTR>(kServiceName), ServiceMain},
      {nullptr, nullptr},
  };
  if (!StartServiceCtrlDispatcherW(table)) return 1;
  return 0;
}

VOID WINAPI ServiceMain(DWORD /*argc*/, LPWSTR* /*argv*/) {
  g_statusHandle = RegisterServiceCtrlHandlerW(kServiceName, ServiceCtrlHandler);
  if (g_statusHandle == nullptr) return;
  ReportStatus(SERVICE_START_PENDING, 0, 20000);
  g_stopEvent = CreateEventW(nullptr, TRUE, FALSE, nullptr);
  if (g_stopEvent == nullptr) {
    ReportStatus(SERVICE_STOPPED, GetLastError());
    return;
  }
  g_exePath = CurrentExePath();
  g_installDir = fs::path(g_exePath).parent_path().wstring();
  ReportStatus(SERVICE_RUNNING);
  SupervisorLoop();
  ReportStatus(SERVICE_STOPPED);
  CloseHandle(g_stopEvent);
  g_stopEvent = nullptr;
}
