#pragma once
#ifndef WIN32_LEAN_AND_MEAN
#define WIN32_LEAN_AND_MEAN
#endif
#ifndef NOMINMAX
#define NOMINMAX
#endif
#include <windows.h>
#include <shellapi.h>
#include <functional>
#include <string>

// Tray icon and context menu. The menu is rebuilt for every right-click so
// checkbox state and the disabled-while-locked rules always use fresh data.
class TrayIcon {
 public:
  TrayIcon(HWND hwnd, UINT callbackMessage);
  ~TrayIcon();
  TrayIcon(const TrayIcon&) = delete;
  TrayIcon& operator=(const TrayIcon&) = delete;

  bool Add();
  void Remove();
  bool IsAdded() const { return added_; }
  void SetTip(const std::wstring& tip);
  // Called from the window procedure for the tray callback message.
  void OnCallback(WPARAM wParam, LPARAM lParam);

  // Menu data / actions supplied by the agent.
  std::function<std::wstring()> getTitle;
  std::function<bool()> isLocked;
  std::function<bool()> getAlwaysOnTop;
  std::function<bool()> getKeepFocus;
  std::function<void()> onOpenSettings;
  std::function<void(bool)> onToggleAlwaysOnTop;
  std::function<void(bool)> onToggleKeepFocus;
  std::function<void()> onExit;

 private:
  void ShowContextMenu();

  HWND hwnd_;
  UINT callbackMessage_;
  HICON icon_ = nullptr;
  bool iconOwned_ = false;
  bool added_ = false;
  NOTIFYICONDATAW nid_{};
};
