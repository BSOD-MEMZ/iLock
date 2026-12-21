#include "agent_app.h"
#include "agent_messages.h"
#include "self_uninstall.h"

#include <objbase.h>
#include <shellapi.h>
#include <cwchar>

namespace {

bool SignalExistingAgent() {
  // The first instance may still be creating its hidden window.
  for (int attempt = 0; attempt < 30; ++attempt) {
    HWND hwnd = FindWindowW(kAgentWindowClass, nullptr);
    if (hwnd != nullptr) {
      const wchar_t payload[] = L"open-settings";
      COPYDATASTRUCT cds{};
      cds.dwData = kCopyDataMagic;
      cds.cbData = static_cast<DWORD>(sizeof(payload));
      cds.lpData = const_cast<wchar_t*>(payload);
      DWORD_PTR result = 0;
      SendMessageTimeoutW(hwnd, WM_COPYDATA, 0, reinterpret_cast<LPARAM>(&cds),
                          SMTO_ABORTIFHUNG | SMTO_BLOCK, 2000, &result);
      return true;
    }
    Sleep(100);
  }
  return false;
}

bool HasArg(const wchar_t* wanted) {
  int argc = 0;
  LPWSTR* argv = CommandLineToArgvW(GetCommandLineW(), &argc);
  if (argv == nullptr) return false;
  bool found = false;
  for (int i = 1; i < argc; ++i) {
    if (argv[i] != nullptr && _wcsicmp(argv[i], wanted) == 0) {
      found = true;
      break;
    }
  }
  LocalFree(argv);
  return found;
}

}  // namespace

int WINAPI wWinMain(HINSTANCE instance, HINSTANCE /*previous*/, PWSTR /*cmdLine*/, int /*show*/) {
  // The copied temporary cleanup helper runs before any agent initialization:
  // it must not touch the single-instance mutex or claim the tray window.
  {
    int argc = 0;
    LPWSTR* argv = CommandLineToArgvW(GetCommandLineW(), &argc);
    if (argv != nullptr) {
      if (argc >= 3 && _wcsicmp(argv[1], L"--uninstall-cleanup") == 0) {
        const int result = SelfUninstall::RunCleanupMode(argv[2]);
        LocalFree(argv);
        return result;
      }
      LocalFree(argv);
    }
  }

  using SetDpiFn = BOOL(WINAPI*)(DPI_AWARENESS_CONTEXT);
  if (HMODULE user32 = GetModuleHandleW(L"user32.dll")) {
    auto setDpi = reinterpret_cast<SetDpiFn>(GetProcAddress(user32, "SetProcessDpiAwarenessContext"));
    if (setDpi != nullptr) setDpi(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
  }

  HANDLE mutex = CreateMutexW(nullptr, FALSE, kSingleInstanceMutexName);
  const bool alreadyRunning = (mutex != nullptr && GetLastError() == ERROR_ALREADY_EXISTS);
  if (alreadyRunning) {
    CloseHandle(mutex);
    SignalExistingAgent();
    return 0;
  }

  const bool requestSettings = HasArg(L"--settings");
  const HRESULT comInit = CoInitializeEx(nullptr, COINIT_MULTITHREADED);

  AgentApp app;
  if (!app.Initialize(instance, requestSettings)) {
    if (mutex != nullptr) CloseHandle(mutex);
    if (SUCCEEDED(comInit)) CoUninitialize();
    return 1;
  }

  MSG msg{};
  int result = 0;
  while (GetMessageW(&msg, nullptr, 0, 0) > 0) {
    TranslateMessage(&msg);
    DispatchMessageW(&msg);
  }
  if (msg.message == WM_QUIT) result = static_cast<int>(msg.wParam);

  if (mutex != nullptr) CloseHandle(mutex);
  if (SUCCEEDED(comInit)) CoUninitialize();
  return result;
}
