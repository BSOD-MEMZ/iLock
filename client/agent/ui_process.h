#pragma once
#include <windows.h>
#include <string>

// Owns the handle of the Electron UI process. A UI process is either spawned
// by the agent (or, after verifying its image path, adopted from the pipe
// client PID). Only owned processes are ever terminated by the agent.
class UiProcess {
 public:
  explicit UiProcess(std::wstring exePath);
  ~UiProcess();

  bool Spawn();
  bool AdoptPid(DWORD pid);
  bool IsAlive() const;
  bool WaitForExit(DWORD milliseconds) const;
  bool HasProcess() const { return process_ != nullptr; }
  DWORD Pid() const { return pid_; }
  void Terminate();
  void Release();
  void CloseIfExited();
  const std::wstring& ExePath() const { return exePath_; }

 private:
  std::wstring exePath_;
  HANDLE process_ = nullptr;
  DWORD pid_ = 0;
};
