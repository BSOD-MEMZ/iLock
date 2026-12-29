// iLockLauncher: the stable login/autostart entry. It reads active.json and
// starts the matching versions\<version>\iLockAgent.exe, forwarding every
// argument. Updates only replace version directories and active.json, so this
// small executable (and the shortcuts pointing at it) never need to change.

#include <windows.h>
#include <shellapi.h>
#include <tlhelp32.h>

#include <algorithm>
#include <cstdlib>
#include <cwchar>
#include <filesystem>
#include <fstream>
#include <sstream>
#include <string>
#include <vector>

#include <nlohmann/json.hpp>

namespace {

namespace fs = std::filesystem;

std::wstring ExecutableDirectory() {
  std::wstring buffer(MAX_PATH, L'\0');
  for (;;) {
    const DWORD length = GetModuleFileNameW(nullptr, buffer.data(), static_cast<DWORD>(buffer.size()));
    if (length == 0) return std::wstring();
    if (length < buffer.size() - 1) {
      buffer.resize(length);
      break;
    }
    buffer.resize(buffer.size() * 2);
  }
  const size_t slash = buffer.find_last_of(L"\\/");
  return slash == std::wstring::npos ? std::wstring() : buffer.substr(0, slash);
}

std::wstring Utf8ToWide(const std::string& text) {
  if (text.empty()) return std::wstring();
  const int size = MultiByteToWideChar(CP_UTF8, 0, text.data(), static_cast<int>(text.size()),
                                       nullptr, 0);
  if (size <= 0) return std::wstring();
  std::wstring out(static_cast<size_t>(size), L'\0');
  MultiByteToWideChar(CP_UTF8, 0, text.data(), static_cast<int>(text.size()), out.data(), size);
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

std::vector<unsigned> VersionKey(const std::string& value) {
  std::vector<unsigned> out;
  size_t start = 0;
  while (start <= value.size() && out.size() < 4) {
    const size_t dot = value.find('.', start);
    const size_t end = dot == std::string::npos ? value.size() : dot;
    unsigned part = 0;
    for (size_t i = start; i < end; ++i) part = part * 10 + static_cast<unsigned>(value[i] - '0');
    out.push_back(part);
    if (dot == std::string::npos) break;
    start = dot + 1;
  }
  return out;
}

bool VersionLess(const std::string& a, const std::string& b) { return VersionKey(a) < VersionKey(b); }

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

void Log(const std::wstring& root, const std::string& message) {
  wchar_t localAppData[MAX_PATH] = {0};
  const DWORD length = GetEnvironmentVariableW(L"LOCALAPPDATA", localAppData, _countof(localAppData));
  std::wstring dir = length > 0 && length < _countof(localAppData)
                         ? std::wstring(localAppData) + L"\\iLockClient"
                         : root;
  std::error_code ec;
  fs::create_directories(dir, ec);
  const std::wstring path = dir + L"\\launcher.log";
  std::ofstream file(fs::path(path), std::ios::binary | std::ios::app);
  if (!file) return;
  file << message << "\r\n";
}

std::string ActiveVersion(const std::wstring& root, const std::filesystem::path& active) {
  std::ifstream file(active, std::ios::binary);
  if (!file) return std::string();
  std::stringstream buffer;
  buffer << file.rdbuf();
  try {
    const nlohmann::json data = nlohmann::json::parse(buffer.str());
    const std::string version = data.value("version", std::string());
    if (ValidVersion(version)) return version;
  } catch (...) {
  }
  return std::string();
}

std::string HighestVersion(const std::filesystem::path& root) {
  std::string best;
  std::error_code ec;
  const std::filesystem::path releases = root / L"versions";
  if (!std::filesystem::is_directory(releases, ec)) return best;
  for (const auto& entry : std::filesystem::directory_iterator(releases, ec)) {
    if (!entry.is_directory(ec)) continue;
    const std::string version = std::string(entry.path().filename().string());
    if (!ValidVersion(version)) continue;
    if (!std::filesystem::is_regular_file(entry.path() / L"iLockAgent.exe", ec)) continue;
    if (best.empty() || VersionLess(best, version)) best = version;
  }
  return best;
}

std::wstring BuildArguments() {
  int argc = 0;
  LPWSTR* argv = CommandLineToArgvW(GetCommandLineW(), &argc);
  std::wstring out;
  if (argv != nullptr) {
    for (int i = 1; i < argc; ++i) {
      if (!out.empty()) out.push_back(L' ');
      out += QuoteArg(argv[i]);
    }
    LocalFree(argv);
  }
  return out;
}

BOOL CALLBACK ShowTaskbarProc(HWND hwnd, LPARAM) {
  wchar_t cls[64] = {0};
  if (GetClassNameW(hwnd, cls, _countof(cls)) == 0) return TRUE;
  if (_wcsicmp(cls, L"Shell_TrayWnd") != 0 &&
      _wcsicmp(cls, L"Shell_SecondaryTrayWnd") != 0) {
    return TRUE;
  }
  ShowWindowAsync(hwnd, SW_SHOWNOACTIVATE);
  return TRUE;
}

void RestoreTaskbar() {
  EnumWindows(ShowTaskbarProc, 0);
}

BOOL CALLBACK FindShellWindowProc(HWND hwnd, LPARAM lParam) {
  wchar_t cls[64] = {0};
  if (GetClassNameW(hwnd, cls, _countof(cls)) == 0) return TRUE;
  if (_wcsicmp(cls, L"Shell_TrayWnd") != 0) return TRUE;
  *reinterpret_cast<HWND*>(lParam) = hwnd;
  return FALSE;
}

bool ShellWindowExists() {
  HWND found = nullptr;
  EnumWindows(FindShellWindowProc, reinterpret_cast<LPARAM>(&found));
  return found != nullptr;
}

// The agent kills explorer while locking. If it dies while locked, the lock
// UI is gone too; start the shell again so the student gets a usable desktop
// instead of a black screen.
void StartExplorerIfMissing() {
  if (ShellWindowExists()) return;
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

// The agent is gone, so any surviving lock window is orphaned. A hung UI would
// otherwise keep covering the taskbar we are about to restore.
void KillUiProcesses() {
  HANDLE snapshot = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
  if (snapshot == INVALID_HANDLE_VALUE) return;
  PROCESSENTRY32W entry{};
  entry.dwSize = sizeof(entry);
  if (Process32FirstW(snapshot, &entry)) {
    do {
      if (_wcsicmp(entry.szExeFile, L"iLockClient.exe") != 0) continue;
      HANDLE process = OpenProcess(PROCESS_TERMINATE, FALSE, entry.th32ProcessID);
      if (process == nullptr) continue;
      TerminateProcess(process, 1);
      CloseHandle(process);
    } while (Process32NextW(snapshot, &entry));
  }
  CloseHandle(snapshot);
}

// The agent hides the shell taskbar while the lock screen is active. This tiny
// guard waits for that agent process and puts the taskbar back if the agent
// disappears without being able to restore it (crash, OOM, forced kill).
int RunTaskbarGuard(const wchar_t* pidText) {
  const DWORD pid = static_cast<DWORD>(wcstoul(pidText, nullptr, 10));
  if (pid == 0) return 1;
  HANDLE process = OpenProcess(SYNCHRONIZE, FALSE, pid);
  if (process != nullptr) {
    WaitForSingleObject(process, INFINITE);
    CloseHandle(process);
  }
  KillUiProcesses();
  RestoreTaskbar();
  StartExplorerIfMissing();
  Sleep(250);
  RestoreTaskbar();
  return 0;
}

}  // namespace

int WINAPI wWinMain(HINSTANCE /*instance*/, HINSTANCE /*previous*/, PWSTR /*commandLine*/,
                    int /*show*/) {
  {
    int argc = 0;
    LPWSTR* argv = CommandLineToArgvW(GetCommandLineW(), &argc);
    if (argv != nullptr) {
      const bool guard = argc >= 3 && _wcsicmp(argv[1], L"--taskbar-guard") == 0;
      const int result = guard ? RunTaskbarGuard(argv[2]) : -1;
      LocalFree(argv);
      if (guard) return result;
    }
  }
  const std::wstring root = ExecutableDirectory();
  if (root.empty()) return 1;
  const fs::path rootPath(root);
  const fs::path activePath = rootPath / L"active.json";
  std::string version = ActiveVersion(root, activePath);
  fs::path target = version.empty() ? fs::path() : rootPath / L"versions" / Utf8ToWide(version) / L"iLockAgent.exe";
  std::error_code ec;
  if (version.empty() || !fs::is_regular_file(target, ec)) {
    const std::string fallback = HighestVersion(rootPath);
    if (!fallback.empty()) {
      version = fallback;
      target = rootPath / L"versions" / Utf8ToWide(version) / L"iLockAgent.exe";
    } else {
      Log(root, "launcher: no installed version and active.json is missing or invalid");
      return 1;
    }
  }
  if (!fs::is_regular_file(target, ec)) {
    Log(root, "launcher: agent executable not found for " + version);
    return 1;
  }

  std::wstring command = QuoteArg(target.wstring());
  const std::wstring args = BuildArguments();
  if (!args.empty()) command += L" " + args;
  std::wstring mutableCommand = command;
  STARTUPINFOW si{};
  si.cb = sizeof(si);
  PROCESS_INFORMATION process{};
  const std::wstring directory = target.parent_path().wstring();
  if (!CreateProcessW(target.c_str(), mutableCommand.data(), nullptr, nullptr, FALSE, 0, nullptr,
                      directory.c_str(), &si, &process)) {
    Log(root, "launcher: CreateProcess failed error=" + std::to_string(GetLastError()));
    return 1;
  }
  CloseHandle(process.hThread);
  CloseHandle(process.hProcess);
  return 0;
}
