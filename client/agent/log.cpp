#include "log.h"

#include "util.h"

#include <mutex>

namespace {
std::mutex g_mutex;
HANDLE g_file = INVALID_HANDLE_VALUE;
}  // namespace

namespace Log {

void Init(const std::wstring& logFile) {
  std::lock_guard<std::mutex> lock(g_mutex);
  if (g_file != INVALID_HANDLE_VALUE) {
    CloseHandle(g_file);
    g_file = INVALID_HANDLE_VALUE;
  }
  if (logFile.empty()) return;
  g_file = CreateFileW(logFile.c_str(), FILE_APPEND_DATA,
                       FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
                       nullptr, OPEN_ALWAYS, FILE_ATTRIBUTE_NORMAL, nullptr);
  if (g_file == INVALID_HANDLE_VALUE) return;
}

void Info(const std::string& message) {
  std::lock_guard<std::mutex> lock(g_mutex);
  if (g_file == INVALID_HANDLE_VALUE) return;
  std::string line = "[" + IsoFromMs(NowMs()) + "] " + message + "\n";
  DWORD written = 0;
  WriteFile(g_file, line.data(), static_cast<DWORD>(line.size()), &written, nullptr);
}

void Shutdown() {
  std::lock_guard<std::mutex> lock(g_mutex);
  if (g_file != INVALID_HANDLE_VALUE) {
    CloseHandle(g_file);
    g_file = INVALID_HANDLE_VALUE;
  }
}

}  // namespace Log
