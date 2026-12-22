// iLockUpdater: waits for the old agent to exit, hands the verified package to
// the privileged iLockService helper (or installs it directly for per-user
// installs), starts the new release through iLockLauncher and rolls back when
// the new agent does not reconnect to the server.

#include "../agent/uninstall_cleanup.h"

#include <windows.h>
#include <shellapi.h>

#include <chrono>
#include <cstdlib>
#include <cwchar>
#include <filesystem>
#include <fstream>
#include <sstream>
#include <string>
#include <thread>
#include <vector>

#include <nlohmann/json.hpp>

namespace {

namespace fs = std::filesystem;
using json = nlohmann::json;

constexpr DWORD kServiceTimeoutMs = 300000;
constexpr DWORD kAgentStartTimeoutMs = 90000;
constexpr const wchar_t* kServicePipe = L"\\\\.\\pipe\\iLockService";

DWORD AgentStartTimeoutMs() {
  wchar_t value[32] = {0};
  const DWORD length = GetEnvironmentVariableW(L"ILOCK_UPDATE_HEALTH_TIMEOUT_MS", value, _countof(value));
  if (length == 0 || length >= _countof(value)) return kAgentStartTimeoutMs;
  const long long parsed = _wtoi64(value);
  if (parsed < 2000) return 2000;
  if (parsed > 300000) return 300000;
  return static_cast<DWORD>(parsed);
}

struct Options {
  std::wstring version;
  std::wstring package;
  std::wstring sha256;
  std::wstring token;
  std::wstring installDir;
  std::wstring dataDir;
  std::wstring stateFile;
  std::wstring statusFile;
  std::wstring resultFile;
  long long size = 0;
  DWORD waitPid = 0;
  bool valid = false;
  std::string error;
};

std::wstring Utf8ToWide(const std::string& value) {
  if (value.empty()) return std::wstring();
  const int size = MultiByteToWideChar(CP_UTF8, 0, value.data(), static_cast<int>(value.size()), nullptr, 0);
  if (size <= 0) return std::wstring();
  std::wstring out(static_cast<size_t>(size), L'\0');
  MultiByteToWideChar(CP_UTF8, 0, value.data(), static_cast<int>(value.size()), out.data(), size);
  return out;
}

std::string Narrow(const std::wstring& value) {
  if (value.empty()) return std::string();
  const int size = WideCharToMultiByte(CP_UTF8, 0, value.data(), static_cast<int>(value.size()),
                                       nullptr, 0, nullptr, nullptr);
  if (size <= 0) return std::string();
  std::string out(static_cast<size_t>(size), '\0');
  WideCharToMultiByte(CP_UTF8, 0, value.data(), static_cast<int>(value.size()), out.data(), size,
                      nullptr, nullptr);
  return out;
}

std::wstring IsoNow() {
  SYSTEMTIME st{};
  GetSystemTime(&st);
  wchar_t buffer[64] = {0};
  swprintf_s(buffer, L"%04u-%02u-%02uT%02u:%02u:%02u.%03uZ", st.wYear, st.wMonth, st.wDay,
             st.wHour, st.wMinute, st.wSecond, st.wMilliseconds);
  return buffer;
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

bool ValidVersion(const std::string& value) {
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

bool ReadJson(const fs::path& path, json& out) {
  std::ifstream file(path, std::ios::binary);
  if (!file) return false;
  std::stringstream buffer;
  buffer << file.rdbuf();
  if (buffer.str().size() > 2 * 1024 * 1024) return false;
  try {
    out = json::parse(buffer.str());
  } catch (...) {
    return false;
  }
  return out.is_object();
}

bool WriteJsonAtomic(const fs::path& path, const json& value) {
  std::error_code ec;
  if (path.has_parent_path()) fs::create_directories(path.parent_path(), ec);
  const fs::path temp = fs::path(path) += L".tmp";
  {
    std::ofstream file(temp, std::ios::binary | std::ios::trunc);
    if (!file) return false;
    const std::string text = value.dump(2, ' ', false);
    file.write(text.data(), static_cast<std::streamsize>(text.size()));
    file.flush();
    if (!file) return false;
  }
  return MoveFileExW(temp.c_str(), path.c_str(), MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH) != 0;
}

Options ParseArgs() {
  Options out;
  int argc = 0;
  LPWSTR* argv = CommandLineToArgvW(GetCommandLineW(), &argc);
  if (argv == nullptr) {
    out.error = "argument_parse_failed";
    return out;
  }
  auto next = [&](int& i) -> std::wstring {
    if (i + 1 < argc) return argv[++i];
    return std::wstring();
  };
  for (int i = 1; i < argc; ++i) {
    const std::wstring arg = argv[i];
    if (arg == L"--version") out.version = next(i);
    else if (arg == L"--package") out.package = next(i);
    else if (arg == L"--sha256") out.sha256 = next(i);
    else if (arg == L"--size") out.size = _wtoi64(next(i).c_str());
    else if (arg == L"--token") out.token = next(i);
    else if (arg == L"--wait-pid") out.waitPid = static_cast<DWORD>(_wtoi(next(i).c_str()));
    else if (arg == L"--install-dir") out.installDir = next(i);
    else if (arg == L"--data-dir") out.dataDir = next(i);
    else if (arg == L"--state-file") out.stateFile = next(i);
    else if (arg == L"--status-file") out.statusFile = next(i);
    else if (arg == L"--result-file") out.resultFile = next(i);
  }
  LocalFree(argv);
  if (!ValidVersion(Narrow(out.version))) out.error = "invalid_version";
  else if (!ValidSha256(Narrow(out.sha256))) out.error = "invalid_sha256";
  else if (out.package.empty() || !fs::is_regular_file(out.package)) out.error = "package_missing";
  else if (out.size <= 0) out.error = "invalid_size";
  else if (out.token.size() < 16 || out.token.size() > 512) out.error = "invalid_token";
  else if (out.installDir.empty() || out.resultFile.empty()) out.error = "missing_paths";
  else out.valid = true;
  return out;
}

void Log(const Options& options, const std::string& message) {
  if (options.dataDir.empty()) return;
  std::error_code ec;
  fs::create_directories(options.dataDir, ec);
  const fs::path path = fs::path(options.dataDir) / L"updater.log";
  std::ofstream file(path, std::ios::binary | std::ios::app);
  if (!file) return;
  file << "[" << Narrow(IsoNow()) << "] " << message << "\r\n";
}

void WriteResult(const Options& options, const std::string& state, const std::string& error,
                 const std::string& previous) {
  json result = json::object();
  result["state"] = state;
  result["version"] = Narrow(options.version);
  result["previous"] = previous;
  result["error"] = error;
  result["updatedAt"] = Narrow(IsoNow());
  WriteJsonAtomic(fs::path(options.resultFile), result);
  Log(options, "result state=" + state + " version=" + Narrow(options.version) +
                   " previous=" + previous + (error.empty() ? std::string() : " error=" + error));
}

bool WaitForProcessExit(DWORD pid, DWORD timeoutMs, std::string& error) {
  error.clear();
  if (pid == 0) return true;
  HANDLE process = OpenProcess(SYNCHRONIZE, FALSE, pid);
  if (process == nullptr) {
    const DWORD openError = GetLastError();
    if (openError == ERROR_INVALID_PARAMETER) return true;
    error = "process_open_failed";
    return false;
  }
  const DWORD wait = WaitForSingleObject(process, timeoutMs);
  CloseHandle(process);
  if (wait != WAIT_OBJECT_0) {
    error = "agent_exit_timeout";
    return false;
  }
  return true;
}

bool WritePipeAll(HANDLE pipe, HANDLE event, const std::string& data, DWORD timeoutMs) {
  size_t sent = 0;
  while (sent < data.size()) {
    OVERLAPPED ov{};
    ov.hEvent = event;
    ResetEvent(event);
    DWORD chunk = 0;
    const BOOL ok = WriteFile(pipe, data.data() + sent, static_cast<DWORD>(data.size() - sent), &chunk, &ov);
    if (!ok) {
      const DWORD error = GetLastError();
      if (error != ERROR_IO_PENDING) return false;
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
    char buffer[4096];
    OVERLAPPED ov{};
    ov.hEvent = event;
    ResetEvent(event);
    DWORD got = 0;
    const BOOL ok = ReadFile(pipe, buffer, sizeof(buffer), &got, &ov);
    if (!ok) {
      const DWORD error = GetLastError();
      if (error == ERROR_BROKEN_PIPE || error == ERROR_PIPE_NOT_CONNECTED) return !line.empty();
      if (error != ERROR_IO_PENDING) return !line.empty();
      if (WaitForSingleObject(event, timeoutMs) != WAIT_OBJECT_0) {
        CancelIoEx(pipe, &ov);
        return false;
      }
      if (!GetOverlappedResult(pipe, &ov, &got, TRUE)) {
        const DWORD doneError = GetLastError();
        if (doneError == ERROR_BROKEN_PIPE || doneError == ERROR_PIPE_NOT_CONNECTED) return !line.empty();
        return false;
      }
    }
    if (got == 0) return !line.empty();
    line.append(buffer, got);
    if (line.size() > 65536) return false;
    const size_t newline = line.find('\n');
    if (newline != std::string::npos) {
      line.resize(newline);
      return true;
    }
  }
}

// Returns false when the service is not installed/available; `serviceUnavailable`
// distinguishes that from a command failure.
bool ServiceRequest(const json& request, json& response, std::string& error, bool& serviceUnavailable) {
  error.clear();
  serviceUnavailable = false;
  response = nullptr;
  if (!WaitNamedPipeW(kServicePipe, 2500)) {
    const DWORD waitError = GetLastError();
    serviceUnavailable = waitError == ERROR_FILE_NOT_FOUND || waitError == ERROR_PATH_NOT_FOUND;
    error = serviceUnavailable ? "service_unavailable" : "service_busy";
    return false;
  }
  HANDLE pipe = CreateFileW(kServicePipe, GENERIC_READ | GENERIC_WRITE, 0, nullptr, OPEN_EXISTING,
                            FILE_FLAG_OVERLAPPED, nullptr);
  if (pipe == INVALID_HANDLE_VALUE) {
    const DWORD openError = GetLastError();
    serviceUnavailable = openError == ERROR_FILE_NOT_FOUND || openError == ERROR_PATH_NOT_FOUND;
    error = serviceUnavailable ? "service_unavailable" : "service_open_failed";
    return false;
  }
  HANDLE event = CreateEventW(nullptr, TRUE, FALSE, nullptr);
  if (event == nullptr) {
    CloseHandle(pipe);
    error = "event_failed";
    return false;
  }
  const std::string line = request.dump(-1, ' ', false) + "\n";
  bool ok = WritePipeAll(pipe, event, line, 15000);
  if (!ok) {
    error = "service_write_failed";
  } else {
    std::string reply;
    if (!ReadPipeLine(pipe, event, reply, kServiceTimeoutMs)) {
      error = "service_read_failed";
      ok = false;
    } else {
      try {
        response = json::parse(reply);
        if (response.is_object() && response.value("ok", false)) {
          ok = true;
        } else {
          error = response.is_object() ? response.value("error", "service_rejected") : "service_rejected";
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
  return ok;
}

void LoadStateCredentials(const Options& options, json& request, std::string& error) {
  json state;
  if (!ReadJson(fs::path(options.stateFile), state)) {
    error = "state_unreadable";
    return;
  }
  const std::string deviceId = state.value("deviceId", "");
  const std::string deviceSecret = state.value("deviceSecret", "");
  const json urls = state.contains("serverUrls") && state["serverUrls"].is_array()
                        ? state["serverUrls"]
                        : json::array();
  if (deviceId.empty() || deviceSecret.empty() || urls.empty()) {
    error = "device_credentials_missing";
    return;
  }
  request["deviceId"] = deviceId;
  request["deviceSecret"] = deviceSecret;
  request["serverUrls"] = urls;
}

bool RunPowerShellScript(const Options& options, const std::wstring& mode, DWORD& exitCode,
                         std::string& error) {
  exitCode = 1;
  error.clear();
  wchar_t windowsDir[MAX_PATH] = {0};
  if (GetWindowsDirectoryW(windowsDir, _countof(windowsDir)) == 0) {
    error = "powershell_missing";
    return false;
  }
  const std::wstring powershell = std::wstring(windowsDir) + L"\\System32\\WindowsPowerShell\\v1.0\\powershell.exe";
  const std::wstring script = fs::path(options.installDir) / L"iLockUpdater.ps1";
  if (GetFileAttributesW(script.c_str()) == INVALID_FILE_ATTRIBUTES) {
    error = "updater_script_missing";
    return false;
  }
  std::wstring args = L"-NoProfile -NonInteractive -ExecutionPolicy Bypass -File " + QuoteArg(script) +
                      L" -Mode " + mode + L" -InstallDir " + QuoteArg(options.installDir) +
                      L" -Version " + QuoteArg(options.version);
  if (mode == L"Install") {
    args += L" -Package " + QuoteArg(options.package) + L" -Sha256 " + QuoteArg(options.sha256);
  }
  std::wstring command = QuoteArg(powershell) + L" " + args;
  STARTUPINFOW si{};
  si.cb = sizeof(si);
  si.dwFlags = STARTF_USESHOWWINDOW;
  si.wShowWindow = SW_HIDE;
  PROCESS_INFORMATION process{};
  if (!CreateProcessW(powershell.c_str(), command.data(), nullptr, nullptr, FALSE, CREATE_NO_WINDOW,
                      nullptr, options.installDir.c_str(), &si, &process)) {
    error = "powershell_start_failed";
    return false;
  }
  const DWORD wait = WaitForSingleObject(process.hProcess, 300000);
  if (wait != WAIT_OBJECT_0) {
    TerminateProcess(process.hProcess, 1);
    WaitForSingleObject(process.hProcess, 5000);
    CloseHandle(process.hThread);
    CloseHandle(process.hProcess);
    error = "script_timeout";
    return false;
  }
  GetExitCodeProcess(process.hProcess, &exitCode);
  CloseHandle(process.hThread);
  CloseHandle(process.hProcess);
  if (exitCode == 0) return true;
  error = "updater_failed_" + std::to_string(exitCode);
  return false;
}

bool StartAgent(const Options& options, const std::wstring& versionHint) {
  const fs::path install(options.installDir);
  const fs::path launcher = install / L"iLockLauncher.exe";
  std::wstring exe;
  if (fs::is_regular_file(launcher)) {
    exe = launcher.wstring();
  } else {
    json active;
    std::string version = Narrow(versionHint);
    if (ReadJson(install / L"active.json", active)) version = active.value("version", version);
    if (!ValidVersion(version)) return false;
    const fs::path agent = install / L"versions" / Utf8ToWide(version) / L"iLockAgent.exe";
    if (!fs::is_regular_file(agent)) return false;
    exe = agent.wstring();
  }
  std::wstring command = QuoteArg(exe);
  STARTUPINFOW si{};
  si.cb = sizeof(si);
  PROCESS_INFORMATION process{};
  if (!CreateProcessW(exe.c_str(), command.data(), nullptr, nullptr, FALSE, 0, nullptr,
                      options.installDir.c_str(), &si, &process)) {
    return false;
  }
  CloseHandle(process.hThread);
  CloseHandle(process.hProcess);
  return true;
}

bool AgentConnected(const Options& options, const std::wstring& version) {
  json status;
  if (!ReadJson(fs::path(options.statusFile), status)) return false;
  return status.value("version", std::string()) == Narrow(version) &&
         status.value("connected", false);
}

bool WaitForAgent(const Options& options, const std::wstring& version) {
  const auto deadline = std::chrono::steady_clock::now() +
                        std::chrono::milliseconds(AgentStartTimeoutMs());
  while (std::chrono::steady_clock::now() < deadline) {
    if (AgentConnected(options, version)) return true;
    std::this_thread::sleep_for(std::chrono::milliseconds(500));
  }
  return AgentConnected(options, version);
}

struct ActiveInfo {
  std::string version;
  std::string previous;
};

ActiveInfo ReadActiveInfo(const Options& options) {
  ActiveInfo out;
  json active;
  if (!ReadJson(fs::path(options.installDir) / L"active.json", active)) return out;
  out.version = active.value("version", "");
  out.previous = active.value("previous", "");
  return out;
}

bool Rollback(const Options& options, const ActiveInfo& active, std::string& error) {
  error.clear();
  if (active.previous.empty() || !ValidVersion(active.previous)) {
    error = "no_rollback_target";
    return false;
  }
  json request = json::object();
  request["command"] = "update";
  request["action"] = "rollback";
  request["version"] = Narrow(options.version);
  request["previous"] = active.previous;
  json response;
  bool serviceUnavailable = false;
  std::string serviceError;
  if (ServiceRequest(request, response, serviceError, serviceUnavailable)) {
    return true;
  }
  if (!serviceUnavailable) {
    error = serviceError;
    return false;
  }
  DWORD exitCode = 1;
  if (RunPowerShellScript(options, L"Rollback", exitCode, error)) return true;
  return false;
}

}  // namespace

int WINAPI wWinMain(HINSTANCE /*instance*/, HINSTANCE /*previous*/, PWSTR /*commandLine*/,
                    int /*show*/) {
  const Options options = ParseArgs();
  if (!options.valid) {
    if (!options.resultFile.empty()) WriteResult(options, "failed", options.error, "");
    return 2;
  }
  Log(options, "starting update to " + Narrow(options.version));
  std::string error;
  if (!WaitForProcessExit(options.waitPid, 60000, error)) {
    WriteResult(options, "failed", error, "");
    return 1;
  }

  // Prefer the privileged service. For per-user installs (no service) run the
  // same install script as the current user; Program Files remains protected.
  json request = json::object();
  request["command"] = "update";
  request["action"] = "install";
  request["version"] = Narrow(options.version);
  request["packagePath"] = Narrow(options.package);
  request["sha256"] = Narrow(options.sha256);
  request["size"] = options.size;
  request["token"] = Narrow(options.token);
  std::string credError;
  LoadStateCredentials(options, request, credError);
  json response;
  bool serviceUnavailable = false;
  std::string serviceError;
  bool installed = false;
  if (!credError.empty()) {
    // Per-user installs have no service credentials requirement. Try the
    // direct path; Program Files users will fail with "not writable".
    DWORD exitCode = 1;
    installed = RunPowerShellScript(options, L"Install", exitCode, error);
  } else if (ServiceRequest(request, response, serviceError, serviceUnavailable)) {
    installed = true;
  } else if (serviceUnavailable) {
    DWORD exitCode = 1;
    installed = RunPowerShellScript(options, L"Install", exitCode, error);
  } else {
    error = serviceError;
  }

  if (!installed) {
    if (error.empty()) error = "update_failed";
    Log(options, "install failed: " + error);
    const ActiveInfo active = ReadActiveInfo(options);
    const std::string previous = active.version != Narrow(options.version) ? active.version : "";
    WriteResult(options, "failed", error, previous);
    StartAgent(options, Utf8ToWide(active.version));
    return 1;
  }
  Log(options, "package installed");

  std::error_code ec;
  fs::remove(fs::path(options.statusFile), ec);
  // Do not let the new agent consume a stale result from an earlier attempt.
  fs::remove(fs::path(options.resultFile), ec);
  if (!StartAgent(options, options.version)) {
    error = "launcher_start_failed";
    Log(options, error);
  } else {
    Log(options, "waiting for new agent to reconnect");
    if (WaitForAgent(options, options.version)) {
      WriteResult(options, "success", "", "");
      fs::remove(fs::path(options.package), ec);
      Log(options, "update succeeded");
      return 0;
    }
    error = "health_check_failed";
    Log(options, error);
  }

  ActiveInfo active = ReadActiveInfo(options);
  if (active.version == Narrow(options.version)) {
    std::string rollbackError;
    if (Rollback(options, active, rollbackError)) {
      WriteResult(options, "rolled-back", error, active.previous);
      Log(options, "rolled back to " + active.previous);
      StartAgent(options, Utf8ToWide(active.previous));
      return 0;
    }
    error += "; rollback_failed:" + rollbackError;
  }
  WriteResult(options, "failed", error, active.version == Narrow(options.version) ? active.previous : active.version);
  StartAgent(options, Utf8ToWide(ReadActiveInfo(options).version));
  return 1;
}
