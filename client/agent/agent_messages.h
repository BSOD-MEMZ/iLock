#pragma once
#include <windows.h>

// Shared constants between main.cpp, AgentApp and the tray.
constexpr wchar_t kAgentWindowClass[] = L"iLockAgentTrayWindow";
constexpr wchar_t kAgentWindowTitle[] = L"iLockAgent";
constexpr wchar_t kSingleInstanceMutexName[] = L"Local\\iLockAgent.SingleInstance.v1";
constexpr ULONG_PTR kCopyDataMagic = 0x494C4F4B;  // "ILOK"
constexpr char kAgentVersion[] = "0.2.3";

enum AgentAppMessage : UINT {
  WM_APP_TRAY = WM_APP + 1,
  WM_APP_CONN_STATE = WM_APP + 2,
  WM_APP_SERVER_MESSAGE = WM_APP + 3,
  WM_APP_UI_CONNECTED = WM_APP + 4,
  WM_APP_UI_DISCONNECTED = WM_APP + 5,
  WM_APP_UI_MESSAGE = WM_APP + 6,
  WM_APP_POWER_RESULT = WM_APP + 7,
  WM_APP_NETWORK_CHANGED = WM_APP + 8,
  WM_APP_DISCOVERY_RESULT = WM_APP + 9,
  WM_APP_WEB_SCAN_RESULT = WM_APP + 10,
  WM_APP_UPDATE_DOWNLOAD_RESULT = WM_APP + 11,
};

enum AgentTimer : UINT_PTR {
  TIMER_LOCK_PERIODIC = 1,
  TIMER_LOCK_NEXT,
  TIMER_REPORT,
  TIMER_REPORT_RETRY,
  TIMER_ACCIDENT_TIMEOUT,
  TIMER_ACCIDENT_RETRY,
  TIMER_UNLOCK_TIMEOUT,
  TIMER_UNLOCK_REQUEST_TIMEOUT,
  TIMER_VERIFY_TIMEOUT,
  TIMER_ACTION_TIMEOUT,
  TIMER_EXIT_AFTER_CONFIRM,
  TIMER_UI_WATCH,
  TIMER_UI_EXIT_GRACE,
  TIMER_UI_FORCE_KILL,
  TIMER_UI_DISCONNECT_GRACE,
  TIMER_NETWORK_RECONNECT,
  TIMER_DISCOVERY_RETRY,
  TIMER_WEB_SCAN,
  TIMER_UPDATE_APPLY,
  TIMER_SHELL_GUARD,
};
