#include "tray.h"

#include "resource.h"

#include <shellapi.h>

#include <cwchar>

namespace {
constexpr UINT kMenuOpenSettings = 101;
constexpr UINT kMenuAlwaysOnTop = 102;
constexpr UINT kMenuKeepFocus = 103;
constexpr UINT kMenuExit = 104;

void CopyTip(wchar_t (&dst)[128], const std::wstring& tip) {
  const size_t maxLen = 127;
  const size_t n = tip.size() < maxLen ? tip.size() : maxLen;
  if (n > 0) std::wmemcpy(dst, tip.c_str(), n);
  dst[n] = L'\0';
}
}  // namespace

TrayIcon::TrayIcon(HWND hwnd, UINT callbackMessage) : hwnd_(hwnd), callbackMessage_(callbackMessage) {
  const int cx = GetSystemMetrics(SM_CXSMICON);
  const int cy = GetSystemMetrics(SM_CYSMICON);
  HICON loaded = static_cast<HICON>(LoadImageW(GetModuleHandleW(nullptr), MAKEINTRESOURCEW(IDI_APP),
                                              IMAGE_ICON, cx, cy, LR_DEFAULTCOLOR));
  if (loaded != nullptr) {
    icon_ = loaded;
    iconOwned_ = true;
  } else {
    icon_ = LoadIconW(nullptr, IDI_APPLICATION);
    iconOwned_ = false;
  }
  nid_.cbSize = sizeof(nid_);
  nid_.hWnd = hwnd_;
  nid_.uID = 1;
  nid_.uCallbackMessage = callbackMessage_;
  nid_.hIcon = icon_;
  nid_.uFlags = NIF_ICON | NIF_MESSAGE | NIF_TIP;
  nid_.szTip[0] = L'\0';
}

TrayIcon::~TrayIcon() {
  Remove();
  if (iconOwned_ && icon_ != nullptr) DestroyIcon(icon_);
}

bool TrayIcon::Add() {
  nid_.uFlags = NIF_ICON | NIF_MESSAGE | NIF_TIP;
  nid_.hIcon = icon_;
  added_ = Shell_NotifyIconW(NIM_ADD, &nid_) != FALSE;
  return added_;
}

void TrayIcon::Remove() {
  if (added_) {
    Shell_NotifyIconW(NIM_DELETE, &nid_);
    added_ = false;
  }
}

void TrayIcon::SetTip(const std::wstring& tip) {
  CopyTip(nid_.szTip, tip);
  if (added_) {
    nid_.uFlags = NIF_TIP;
    Shell_NotifyIconW(NIM_MODIFY, &nid_);
    nid_.uFlags = NIF_ICON | NIF_MESSAGE | NIF_TIP;
  }
}

void TrayIcon::OnCallback(WPARAM /*wParam*/, LPARAM lParam) {
  const UINT event = static_cast<UINT>(lParam);
  if (event == WM_LBUTTONUP) {
    if (onOpenSettings) onOpenSettings();
    return;
  }
  if (event == WM_RBUTTONUP || event == WM_CONTEXTMENU) {
    ShowContextMenu();
  }
}

void TrayIcon::ShowContextMenu() {
  const bool locked = isLocked ? isLocked() : false;
  const bool alwaysOnTop = getAlwaysOnTop ? getAlwaysOnTop() : false;
  const bool keepFocus = getKeepFocus ? getKeepFocus() : true;
  std::wstring title = getTitle ? getTitle() : std::wstring();
  if (title.empty()) title = L"iLock 学生端";

  HMENU menu = CreatePopupMenu();
  if (menu == nullptr) return;
  AppendMenuW(menu, MF_STRING | MF_GRAYED, 0, title.c_str());
  AppendMenuW(menu, MF_STRING, kMenuOpenSettings, L"打开设置");
  AppendMenuW(menu, MF_STRING | (alwaysOnTop ? MF_CHECKED : 0) | (locked ? MF_GRAYED : 0),
              kMenuAlwaysOnTop, L"锁屏时置顶");
  AppendMenuW(menu, MF_STRING | (keepFocus ? MF_CHECKED : 0), kMenuKeepFocus, L"保持锁屏焦点");
  AppendMenuW(menu, MF_SEPARATOR, 0, nullptr);
  // Password confirmation happens in the Electron UI (the agent has no
  // window), so the item is always clickable, including while locked.
  AppendMenuW(menu, MF_STRING, kMenuExit, L"退出 iLock");

  POINT pt{};
  GetCursorPos(&pt);
  SetForegroundWindow(hwnd_);
  const UINT command = TrackPopupMenu(menu, TPM_RIGHTBUTTON | TPM_RETURNCMD | TPM_NONOTIFY, pt.x,
                                      pt.y, 0, hwnd_, nullptr);
  PostMessageW(hwnd_, WM_NULL, 0, 0);
  DestroyMenu(menu);

  switch (command) {
    case kMenuOpenSettings:
      if (onOpenSettings) onOpenSettings();
      break;
    case kMenuAlwaysOnTop:
      if (!locked && onToggleAlwaysOnTop) onToggleAlwaysOnTop(!alwaysOnTop);
      break;
    case kMenuKeepFocus:
      if (onToggleKeepFocus) onToggleKeepFocus(!keepFocus);
      break;
    case kMenuExit:
      if (onExit) onExit();
      break;
    default:
      break;
  }
}
