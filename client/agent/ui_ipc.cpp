#include "ui_ipc.h"

#include "log.h"

#include <algorithm>
#include <cstdio>
#include <memory>

namespace {
constexpr wchar_t kPipeName[] = L"\\\\.\\pipe\\iLockAgentUI";
constexpr DWORD kPipeOutBuffer = 512 * 1024;
constexpr DWORD kPipeInBuffer = 64 * 1024;
constexpr size_t kMaxReadBuffer = 8 * 1024 * 1024;
}  // namespace

UiPipe::UiPipe(HWND notifyWindow, UINT msgConnected, UINT msgDisconnected, UINT msgMessage)
    : hwnd_(notifyWindow),
      msgConnected_(msgConnected),
      msgDisconnected_(msgDisconnected),
      msgMessage_(msgMessage) {
  stopEvent_ = CreateEventW(nullptr, TRUE, FALSE, nullptr);
  queueEvent_ = CreateEventW(nullptr, TRUE, FALSE, nullptr);
}

UiPipe::~UiPipe() {
  Stop();
  if (stopEvent_ != nullptr) CloseHandle(stopEvent_);
  if (queueEvent_ != nullptr) CloseHandle(queueEvent_);
}

void UiPipe::Start() {
  if (started_) return;
  started_ = true;
  thread_ = std::thread([this] { ThreadMain(); });
}

void UiPipe::Stop() {
  if (stopEvent_ != nullptr) SetEvent(stopEvent_);
  if (thread_.joinable()) thread_.join();
  std::lock_guard<std::mutex> lock(queueMutex_);
  connected_ = false;
  queue_.clear();
  if (queueEvent_ != nullptr) ResetEvent(queueEvent_);
}

bool UiPipe::IsConnected() const {
  std::lock_guard<std::mutex> lock(queueMutex_);
  return connected_;
}

bool UiPipe::SendJson(const std::string& json) {
  std::lock_guard<std::mutex> lock(queueMutex_);
  if (!connected_ || json.empty()) return false;
  std::string line = json;
  line.push_back('\n');
  queue_.push_back(QueuedLine{seq_, std::move(line)});
  SetEvent(queueEvent_);
  return true;
}

void UiPipe::PostStringMessage(UINT message, std::string* payload) {
  if (payload == nullptr) return;
  if (!PostMessageW(hwnd_, message, 0, reinterpret_cast<LPARAM>(payload))) delete payload;
}

void UiPipe::ProcessBytes(const char* data, size_t len) {
  readBuffer_.append(data, len);
  if (readBuffer_.size() > kMaxReadBuffer) {
    // Malformed or abusive client: drop the partial data and resynchronise on
    // the next newline.
    readBuffer_.clear();
    firstLine_ = false;
    return;
  }
  for (;;) {
    const size_t newline = readBuffer_.find('\n');
    if (newline == std::string::npos) break;
    std::string line = readBuffer_.substr(0, newline);
    readBuffer_.erase(0, newline + 1);
    if (!line.empty() && line.back() == '\r') line.pop_back();
    if (firstLine_) {
      firstLine_ = false;
      if (line.size() >= 3 && static_cast<unsigned char>(line[0]) == 0xEF &&
          static_cast<unsigned char>(line[1]) == 0xBB && static_cast<unsigned char>(line[2]) == 0xBF) {
        line.erase(0, 3);
      }
    }
    if (line.empty()) continue;
    PostStringMessage(msgMessage_, new std::string(std::move(line)));
  }
}

bool UiPipe::PumpRead(HANDLE pipe, OVERLAPPED& readOv, HANDLE readEvent, char* buffer,
                      DWORD bufferSize, bool& readPending) {
  for (;;) {
    ResetEvent(readEvent);
    readPending = false;
    readOv = OVERLAPPED{};
    readOv.hEvent = readEvent;
    BOOL ok = ReadFile(pipe, buffer, bufferSize, nullptr, &readOv);
    if (ok) {
      DWORD bytes = 0;
      if (!GetOverlappedResult(pipe, &readOv, &bytes, FALSE)) return false;
      if (bytes == 0) return false;
      ProcessBytes(buffer, bytes);
      continue;
    }
    const DWORD err = GetLastError();
    if (err == ERROR_IO_PENDING) {
      readPending = true;
      return true;
    }
    return false;
  }
}

bool UiPipe::WriteAll(HANDLE pipe, const std::string& data, HANDLE writeEvent) {
  size_t offset = 0;
  while (offset < data.size()) {
    if (WaitForSingleObject(stopEvent_, 0) == WAIT_OBJECT_0) return false;
    const size_t remaining = data.size() - offset;
    const DWORD chunk = static_cast<DWORD>(std::min<size_t>(remaining, 128 * 1024));
    ResetEvent(writeEvent);
    OVERLAPPED ov{};
    ov.hEvent = writeEvent;
    BOOL ok = WriteFile(pipe, data.data() + offset, chunk, nullptr, &ov);
    if (ok) {
      DWORD written = 0;
      if (!GetOverlappedResult(pipe, &ov, &written, TRUE) || written == 0) return false;
      offset += written;
      continue;
    }
    const DWORD err = GetLastError();
    if (err != ERROR_IO_PENDING) return false;
    HANDLE waits[2] = {writeEvent, stopEvent_};
    const DWORD w = WaitForMultipleObjects(2, waits, FALSE, 5000);
    if (w != WAIT_OBJECT_0) {
      CancelIoEx(pipe, &ov);
      WaitForSingleObject(writeEvent, 1000);
      return false;
    }
    DWORD written = 0;
    if (!GetOverlappedResult(pipe, &ov, &written, FALSE) || written == 0) return false;
    offset += written;
  }
  return true;
}

bool UiPipe::DrainQueue(HANDLE pipe, HANDLE writeEvent, uint64_t expectedSeq) {
  for (;;) {
    if (WaitForSingleObject(stopEvent_, 0) == WAIT_OBJECT_0) return false;
    std::string line;
    {
      std::lock_guard<std::mutex> lock(queueMutex_);
      if (!connected_ || seq_ != expectedSeq) return false;
      while (!queue_.empty() && queue_.front().seq != expectedSeq) queue_.pop_front();
      if (queue_.empty()) {
        ResetEvent(queueEvent_);
        return true;
      }
      line = std::move(queue_.front().data);
      queue_.pop_front();
      if (queue_.empty()) ResetEvent(queueEvent_);
    }
    if (!WriteAll(pipe, line, writeEvent)) return false;
  }
}

void UiPipe::ThreadMain() {
  for (;;) {
    if (WaitForSingleObject(stopEvent_, 0) == WAIT_OBJECT_0) break;

    HANDLE pipe = CreateNamedPipeW(
        kPipeName, PIPE_ACCESS_DUPLEX | FILE_FLAG_OVERLAPPED,
        PIPE_TYPE_BYTE | PIPE_READMODE_BYTE | PIPE_WAIT | PIPE_REJECT_REMOTE_CLIENTS, 1,
        kPipeOutBuffer, kPipeInBuffer, 0, nullptr);
    if (pipe == INVALID_HANDLE_VALUE) {
      // Another instance may still be tearing down. Wait a moment and retry.
      WaitForSingleObject(stopEvent_, 250);
      continue;
    }

    HANDLE connectEvent = CreateEventW(nullptr, TRUE, FALSE, nullptr);
    bool connected = false;
    if (connectEvent != nullptr) {
      OVERLAPPED connectOv{};
      connectOv.hEvent = connectEvent;
      ResetEvent(connectEvent);
      BOOL ok = ConnectNamedPipe(pipe, &connectOv);
      if (ok) {
        connected = true;
      } else {
        const DWORD err = GetLastError();
        if (err == ERROR_PIPE_CONNECTED) {
          connected = true;
        } else if (err == ERROR_IO_PENDING) {
          HANDLE waits[2] = {connectEvent, stopEvent_};
          const DWORD w = WaitForMultipleObjects(2, waits, FALSE, INFINITE);
          if (w == WAIT_OBJECT_0) {
            DWORD bytes = 0;
            if (GetOverlappedResult(pipe, &connectOv, &bytes, FALSE)) connected = true;
            else if (GetLastError() == ERROR_PIPE_CONNECTED) connected = true;
          } else {
            CancelIoEx(pipe, &connectOv);
            WaitForSingleObject(connectEvent, 1000);
            CloseHandle(connectEvent);
            CloseHandle(pipe);
            break;
          }
        }
      }
      CloseHandle(connectEvent);
    }
    if (!connected) {
      CloseHandle(pipe);
      WaitForSingleObject(stopEvent_, 100);
      continue;
    }

    uint64_t mySeq = 0;
    {
      std::lock_guard<std::mutex> lock(queueMutex_);
      connected_ = true;
      mySeq = ++seq_;
      queue_.clear();
      ResetEvent(queueEvent_);
    }
    firstLine_ = true;
    readBuffer_.clear();
    // The connect notification carries the client PID in lParam so the agent
    // can adopt an externally started iLockClient.exe (after verifying its
    // image path) and terminate it later if it ignores quit.
    DWORD clientPid = 0;
    GetNamedPipeClientProcessId(pipe, &clientPid);
    PostMessageW(hwnd_, msgConnected_, 0, static_cast<LPARAM>(clientPid));

    HANDLE readEvent = CreateEventW(nullptr, TRUE, FALSE, nullptr);
    HANDLE writeEvent = CreateEventW(nullptr, TRUE, FALSE, nullptr);
    std::unique_ptr<char[]> readBuf(new char[16 * 1024]);
    OVERLAPPED readOv{};
    readOv.hEvent = readEvent;
    bool readPending = false;
    bool alive = (readEvent != nullptr && writeEvent != nullptr);
    if (alive) {
      alive = PumpRead(pipe, readOv, readEvent, readBuf.get(), 16 * 1024, readPending);
    }
    while (alive) {
      if (!readPending) {
        alive = false;
        break;
      }
      HANDLE waits[3] = {queueEvent_, readEvent, stopEvent_};
      const DWORD w = WaitForMultipleObjects(3, waits, FALSE, INFINITE);
      if (w == WAIT_OBJECT_0) {
        if (!DrainQueue(pipe, writeEvent, mySeq)) alive = false;
        continue;
      }
      if (w == WAIT_OBJECT_0 + 1) {
        DWORD bytes = 0;
        const BOOL rok = GetOverlappedResult(pipe, &readOv, &bytes, FALSE);
        ResetEvent(readEvent);
        readPending = false;
        if (!rok || bytes == 0) {
          alive = false;
          break;
        }
        ProcessBytes(readBuf.get(), bytes);
        alive = PumpRead(pipe, readOv, readEvent, readBuf.get(), 16 * 1024, readPending);
        continue;
      }
      if (w == WAIT_OBJECT_0 + 2) {
        alive = false;
        break;
      }
      alive = false;
      break;
    }

    if (readPending) {
      CancelIoEx(pipe, &readOv);
      WaitForSingleObject(readEvent, 1000);
    }
    if (readEvent != nullptr) CloseHandle(readEvent);
    if (writeEvent != nullptr) CloseHandle(writeEvent);
    readBuf.reset();
    {
      std::lock_guard<std::mutex> lock(queueMutex_);
      if (seq_ == mySeq) {
        connected_ = false;
        queue_.clear();
        if (queueEvent_ != nullptr) ResetEvent(queueEvent_);
      }
    }
    CloseHandle(pipe);
    PostMessageW(hwnd_, msgDisconnected_, 0, 0);
  }
}
