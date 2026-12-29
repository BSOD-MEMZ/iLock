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

// Hide/show the Windows taskbars while the screen is locked. Electron's
// borderless lock window intentionally stays non-topmost so ClassIsland-like
// tools can float above it; hiding the taskbar is what keeps the desktop
// chrome out of sight in that mode. `restoreAll` is used on agent startup to
// repair a taskbar left hidden by a previous crash; normal unlock only
// restores the windows this process hid.
void SetTaskbarHidden(bool hidden, bool restoreAll = false);

// Terminate explorer.exe in this interactive session while the lock screen is
// usable. This removes the Start menu, taskbar, action center and other shell
// surfaces that touchscreen edge gestures can open over (or instead of) the
// lock window. Only the current user session is touched. Safe to call
// repeatedly; no-op when no shell is running.
void StopDesktopShell();

// Bring explorer.exe back if no shell is running. Called on unlock, when the
// lock UI falls back to the desktop, and when the agent exits. Never starts a
// second shell when one already exists, and does nothing during shutdown.
void EnsureDesktopShell();
