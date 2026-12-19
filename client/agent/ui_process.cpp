#include "ui_process.h"

#include "log.h"
#include "util.h"

#include <algorithm>
#include <cstring>
#include <cwchar>
#include <filesystem>
#include <vector>

UiProcess::UiProcess(std::wstring exePath) : exePath_(std::move(exePath)) {}

UiProcess::~UiProcess() {
  if (process_ != nullptr) CloseHandle(process_);
}

bool UiProcess::IsAlive() const {
  if (process_ == nullptr) return false;
  DWORD exitCode = 0;
  if (!GetExitCodeProcess(process_, &exitCode)) return false;
  return exitCode == STILL_ACTIVE;
}

bool UiProcess::WaitForExit(DWORD milliseconds) const {
  if (process_ == nullptr) return false;
  return WaitForSingleObject(process_, milliseconds) == WAIT_OBJECT_0;
}

void UiProcess::Release() {
  if (process_ != nullptr) {
    CloseHandle(process_);
    process_ = nullptr;
  }
  pid_ = 0;
}

void UiProcess::CloseIfExited() {
  if (process_ != nullptr && !IsAlive()) Release();
}

void UiProcess::Terminate() {
  if (process_ == nullptr) return;
  if (IsAlive()) {
    TerminateProcess(process_, 1);
    WaitForSingleObject(process_, 2000);
  }
  Release();
}

bool UiProcess::Spawn() {
  if (process_ != nullptr) {
    if (IsAlive()) return true;
    Release();
  }
  if (exePath_.empty()) return false;
  std::error_code ec;
  if (!std::filesystem::exists(exePath_, ec) || ec) {
    Log::Info("ui: executable not found: " + WideToUtf8(exePath_));
    return false;
  }
  std::wstring commandLine = L"\"" + exePath_ + L"\"";
  std::vector<wchar_t> mutableCommand(commandLine.begin(), commandLine.end());
  mutableCommand.push_back(L'\0');
  std::wstring workingDir;
  std::filesystem::path p(exePath_);
  if (p.has_parent_path()) workingDir = p.parent_path().wstring();
  STARTUPINFOW si{};
  si.cb = sizeof(si);
  PROCESS_INFORMATION pi{};

  // Electron's launcher binary runs as plain Node when ELECTRON_RUN_AS_NODE
  // is inherited (for example when the agent was started from VS Code or an
  // automation shell). The executable then exits before the UI can connect to
  // our pipe, leaving lock/settings windows missing. Always strip that
  // variable from the child's environment.
  std::vector<wchar_t> envBlock;
  if (LPWCH rawEnv = GetEnvironmentStringsW()) {
    std::vector<std::wstring> entries;
    for (LPWCH p = rawEnv; *p; p += wcslen(p) + 1) {
      std::wstring entry(p);
      if (entry.rfind(L"ELECTRON_RUN_AS_NODE=", 0) == 0) continue;
      entries.push_back(std::move(entry));
    }
    FreeEnvironmentStringsW(rawEnv);
    std::sort(entries.begin(), entries.end(),
              [](const std::wstring& a, const std::wstring& b) { return _wcsicmp(a.c_str(), b.c_str()) < 0; });
    for (const auto& entry : entries) {
      envBlock.insert(envBlock.end(), entry.begin(), entry.end());
      envBlock.push_back(L'\0');
    }
    envBlock.push_back(L'\0');
  }

  const BOOL ok = CreateProcessW(
      exePath_.c_str(), mutableCommand.data(), nullptr, nullptr, FALSE,
      envBlock.empty() ? 0 : CREATE_UNICODE_ENVIRONMENT,
      envBlock.empty() ? nullptr : envBlock.data(),
      workingDir.empty() ? nullptr : workingDir.c_str(), &si, &pi);
  if (!ok) {
    Log::Info("ui: CreateProcess failed, error=" + std::to_string(GetLastError()));
    return false;
  }
  CloseHandle(pi.hThread);
  process_ = pi.hProcess;
  pid_ = pi.dwProcessId;
  return true;
}

bool UiProcess::AdoptPid(DWORD pid) {
  if (pid == 0 || exePath_.empty()) return false;
  if (process_ != nullptr) {
    if (IsAlive()) return false;
    Release();
  }
  HANDLE h = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_TERMINATE | SYNCHRONIZE,
                         FALSE, pid);
  if (h == nullptr) return false;
  wchar_t image[32768] = {0};
  DWORD size = _countof(image);
  if (!QueryFullProcessImageNameW(h, 0, image, &size) || image[0] == 0) {
    CloseHandle(h);
    return false;
  }
  // Only adopt a process that really is the configured UI executable.
  if (_wcsicmp(image, exePath_.c_str()) != 0) {
    CloseHandle(h);
    return false;
  }
  process_ = h;
  pid_ = pid;
  return true;
}
