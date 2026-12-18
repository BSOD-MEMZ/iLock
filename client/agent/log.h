#pragma once
#include <string>

// Append-only logger for %APPDATA%\iLockClient\client.log. Safe to call from
// any agent thread.
namespace Log {
void Init(const std::wstring& logFile);
void Info(const std::string& message);
// Closes the log file. Called after worker threads have been joined.
void Shutdown();
}  // namespace Log
