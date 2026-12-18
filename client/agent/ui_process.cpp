#include "ui_process.h"

#include "log.h"
#include "util.h"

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
  const BOOL ok = CreateProcessW(exePath_.c_str(), mutableCommand.data(), nullptr, nullptr, FALSE,
                                 0, nullptr, workingDir.empty() ? nullptr : workingDir.c_str(), &si, &pi);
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
