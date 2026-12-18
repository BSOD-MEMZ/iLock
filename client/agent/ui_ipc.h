#pragma once
#ifndef WIN32_LEAN_AND_MEAN
#define WIN32_LEAN_AND_MEAN
#endif
#ifndef NOMINMAX
#define NOMINMAX
#endif
#include <windows.h>
#include <atomic>
#include <cstdint>
#include <deque>
#include <mutex>
#include <string>
#include <thread>

// One-client byte-mode named pipe server for the Electron UI
// (\\.\pipe\iLockAgentUI). Uses overlapped I/O and a single connection thread
// that services both reads and the outbound line queue. The agent's main
// window receives connection state and UI message notifications by PostMessage.
// msgConnected carries the client PID in lParam; msgMessage carries a heap
// std::string* (the receiver frees it).
class UiPipe {
 public:
  UiPipe(HWND notifyWindow, UINT msgConnected, UINT msgDisconnected, UINT msgMessage);
  ~UiPipe();
  UiPipe(const UiPipe&) = delete;
  UiPipe& operator=(const UiPipe&) = delete;

  void Start();
  void Stop();
  bool IsConnected() const;
  // Queues one JSON line (a '\n' is appended automatically).
  bool SendJson(const std::string& json);

 private:
  struct QueuedLine {
    uint64_t seq = 0;
    std::string data;
  };

  void ThreadMain();
  void PostStringMessage(UINT message, std::string* payload);
  bool PumpRead(HANDLE pipe, OVERLAPPED& readOv, HANDLE readEvent, char* buffer,
                DWORD bufferSize, bool& readPending);
  void ProcessBytes(const char* data, size_t len);
  bool DrainQueue(HANDLE pipe, HANDLE writeEvent, uint64_t expectedSeq);
  bool WriteAll(HANDLE pipe, const std::string& data, HANDLE writeEvent);
  void DisconnectCleanup(HANDLE pipe, OVERLAPPED& readOv, HANDLE readEvent, bool& readPending);

  HWND hwnd_;
  UINT msgConnected_;
  UINT msgDisconnected_;
  UINT msgMessage_;

  HANDLE stopEvent_ = nullptr;
  HANDLE queueEvent_ = nullptr;
  std::thread thread_;
  bool started_ = false;

  mutable std::mutex queueMutex_;
  bool connected_ = false;
  uint64_t seq_ = 0;
  std::deque<QueuedLine> queue_;

  std::string readBuffer_;
  bool firstLine_ = true;
};
