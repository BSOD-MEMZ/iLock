#pragma once
#ifndef WIN32_LEAN_AND_MEAN
#define WIN32_LEAN_AND_MEAN
#endif
#ifndef NOMINMAX
#define NOMINMAX
#endif
#include <windows.h>
#include <cstdint>
#include <string>
#include <nlohmann/json.hpp>

struct HostInfo {
  std::string hostname;
  std::string username;
};

HostInfo GetHostInfo();
std::string WindowsVersionString();
int PrimaryScreenCount();
double PrimaryScaleFactor(HWND hwnd);
void GetMemoryUsageMb(uint64_t& freeMb, uint64_t& totalMb);
// The `info` object sent in the WebSocket hello, matching the old client:
// {screens, platform, userName, scaleFactor, freeMemMb, totalMemMb}.
nlohmann::json BuildInfoObject(HWND hwnd, const HostInfo& host);

struct PowerResult {
  bool ok = false;
  std::string error;
};

// Blocking helper that runs `shutdown.exe /s|/r /t 1 /f` hidden and waits for
// it to finish (15s timeout). Call from a worker thread, never from the UI loop.
PowerResult RunShutdownCommand(bool restart);
