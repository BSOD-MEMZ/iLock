// iLockServerService: runs the Python iLock server as a LocalSystem Windows
// service so the management panel is available after boot, without a logged-in
// desktop session. The service owns the Python child, restarts it when it exits
// and terminates it on service stop. The installer registers it with
// ``--install`` and removes it with ``--uninstall``.

#include <windows.h>
#include <winsvc.h>
#include <shellapi.h>

#include <atomic>
#include <cwchar>
#include <filesystem>
#include <string>

namespace {

constexpr wchar_t kServiceName[] = L"iLockServer";
constexpr wchar_t kDisplayName[] = L"iLock 服务端";
constexpr wchar_t kDescription[] = L"iLock 教室一体机管理服务端（Web 管理面板与学生端连接）。";
constexpr wchar_t kPythonRelative[] = L"runtime\\python.exe";
constexpr wchar_t kAppRelative[] = L"app";
constexpr wchar_t kDataRelative[] = L"data";
constexpr wchar_t kDownloadsRelative[] = L"data\\downloads";
constexpr wchar_t kStdoutLogRelative[] = L"data\\server.out.log";
constexpr wchar_t kStderrLogRelative[] = L"data\\server.err.log";
constexpr wchar_t kServiceLogRelative[] = L"data\\service.log";

SERVICE_STATUS g_status{};
SERVICE_STATUS_HANDLE g_statusHandle = nullptr;
HANDLE g_stopEvent = nullptr;
std::atomic<bool> g_stopping{false};
std::wstring g_exePath;
std::wstring g_installDir;

std::wstring CurrentExePath() {
  std::wstring buf(MAX_PATH, L'\0');
  for (;;) {
    DWORD n = GetModuleFileNameW(nullptr, buf.data(), static_cast<DWORD>(buf.size()));
    if (n == 0) return std::wstring();
    if (n < buf.size() - 1) {
      buf.resize(n);
      return buf;
    }
    buf.resize(buf.size() * 2);
  }
}

void AppendLog(const std::wstring& name, const std::string& text) {
  std::wstring path = g_installDir.empty() ? name : (g_installDir + L"\\" + name);
  HANDLE file = CreateFileW(path.c_str(), FILE_APPEND_DATA, FILE_SHARE_READ | FILE_SHARE_WRITE,
                            nullptr, OPEN_ALWAYS, FILE_ATTRIBUTE_NORMAL, nullptr);
  if (file == INVALID_HANDLE_VALUE) return;
  DWORD written = 0;
  WriteFile(file, text.data(), static_cast<DWORD>(text.size()), &written, nullptr);
  CloseHandle(file);
}

std::string Narrow(const std::wstring& value) {
  if (value.empty()) return std::string();
  int size = WideCharToMultiByte(CP_UTF8, 0, value.data(), static_cast<int>(value.size()),
                                 nullptr, 0, nullptr, nullptr);
  if (size <= 0) return std::string();
  std::string out(static_cast<size_t>(size), '\0');
  WideCharToMultiByte(CP_UTF8, 0, value.data(), static_cast<int>(value.size()), out.data(), size,
                      nullptr, nullptr);
  return out;
}

void ReportStatus(DWORD state, DWORD exitCode = 0, DWORD waitHint = 0) {
  if (g_statusHandle == nullptr) return;
  g_status.dwServiceType = SERVICE_WIN32_OWN_PROCESS;
  g_status.dwCurrentState = state;
  g_status.dwWin32ExitCode = exitCode;
  g_status.dwWaitHint = waitHint;
  g_status.dwControlsAccepted = state == SERVICE_RUNNING
                                    ? (SERVICE_ACCEPT_STOP | SERVICE_ACCEPT_SHUTDOWN)
                                    : 0;
  static DWORD checkpoint = 1;
  g_status.dwCheckPoint = (state == SERVICE_START_PENDING || state == SERVICE_STOP_PENDING)
                              ? checkpoint++
                              : 0;
  SetServiceStatus(g_statusHandle, &g_status);
}

void WINAPI ServiceCtrlHandler(DWORD control) {
  switch (control) {
    case SERVICE_CONTROL_STOP:
    case SERVICE_CONTROL_SHUTDOWN:
      if (!g_stopping.exchange(true)) {
        ReportStatus(SERVICE_STOP_PENDING, 0, 15000);
        if (g_stopEvent != nullptr) SetEvent(g_stopEvent);
      }
      break;
    case SERVICE_CONTROL_INTERROGATE:
      ReportStatus(g_status.dwCurrentState);
      break;
    default:
      break;
  }
}

bool StartServerProcess(PROCESS_INFORMATION& process, std::wstring& command) {
  const std::wstring python = g_installDir + L"\\" + kPythonRelative;
  const std::wstring app = g_installDir + L"\\" + kAppRelative;
  const std::wstring data = g_installDir + L"\\" + kDataRelative;
  const std::wstring downloads = g_installDir + L"\\" + kDownloadsRelative;
  std::error_code ec;
  std::filesystem::create_directories(data, ec);
  std::filesystem::create_directories(downloads, ec);

  command = L"\"" + python + L"\" -m ilock_server --host 0.0.0.0 --port 8000 --data-dir \"" +
            data + L"\" --downloads-dir \"" + downloads + L"\"";
  if (GetFileAttributesW(python.c_str()) == INVALID_FILE_ATTRIBUTES) {
    AppendLog(L"data\\service.log", "python runtime missing: " + Narrow(python) + "\r\n");
    return false;
  }
  if (GetFileAttributesW(app.c_str()) == INVALID_FILE_ATTRIBUTES) {
    AppendLog(L"data\\service.log", "app directory missing: " + Narrow(app) + "\r\n");
    return false;
  }

  STARTUPINFOW si{};
  si.cb = sizeof(si);
  si.dwFlags = STARTF_USESHOWWINDOW | STARTF_USESTDHANDLES;
  si.wShowWindow = SW_HIDE;
  SECURITY_ATTRIBUTES inheritable{};
  inheritable.nLength = sizeof(inheritable);
  inheritable.bInheritHandle = TRUE;
  HANDLE nul = CreateFileW(L"NUL", GENERIC_READ, FILE_SHARE_READ | FILE_SHARE_WRITE, &inheritable,
                           OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, nullptr);
  HANDLE out = CreateFileW((g_installDir + L"\\" + kStdoutLogRelative).c_str(), FILE_APPEND_DATA,
                           FILE_SHARE_READ | FILE_SHARE_WRITE, &inheritable, OPEN_ALWAYS,
                           FILE_ATTRIBUTE_NORMAL, nullptr);
  HANDLE err = CreateFileW((g_installDir + L"\\" + kStderrLogRelative).c_str(), FILE_APPEND_DATA,
                           FILE_SHARE_READ | FILE_SHARE_WRITE, &inheritable, OPEN_ALWAYS,
                           FILE_ATTRIBUTE_NORMAL, nullptr);
  si.hStdInput = nul;
  si.hStdOutput = out;
  si.hStdError = err;

  std::wstring mutableCommand = command;
  const BOOL started = CreateProcessW(
      python.c_str(), mutableCommand.data(), nullptr, nullptr, TRUE, CREATE_NO_WINDOW,
      nullptr, app.c_str(), &si, &process);

  const DWORD error = started ? 0 : GetLastError();
  if (nul != INVALID_HANDLE_VALUE) CloseHandle(nul);
  if (out != INVALID_HANDLE_VALUE) CloseHandle(out);
  if (err != INVALID_HANDLE_VALUE) CloseHandle(err);
  if (!started) {
    AppendLog(L"data\\service.log", "failed to start server: " + std::to_string(error) + "\r\n");
    return false;
  }
  return true;
}

void StopServerProcess(PROCESS_INFORMATION& process) {
  if (process.hProcess == nullptr) return;
  TerminateProcess(process.hProcess, 0);
  WaitForSingleObject(process.hProcess, 10000);
  CloseHandle(process.hProcess);
  CloseHandle(process.hThread);
  process = PROCESS_INFORMATION{};
}

void RunServerLoop() {
  while (!g_stopping.load()) {
    PROCESS_INFORMATION child{};
    std::wstring command;
    if (StartServerProcess(child, command)) {
      HANDLE waits[2] = {g_stopEvent, child.hProcess};
      const DWORD wait = WaitForMultipleObjects(2, waits, FALSE, INFINITE);
      if (wait == WAIT_OBJECT_0 + 1) {
        DWORD code = 0;
        GetExitCodeProcess(child.hProcess, &code);
        CloseHandle(child.hProcess);
        CloseHandle(child.hThread);
        child = PROCESS_INFORMATION{};
        if (g_stopping.load()) break;
        AppendLog(L"data\\service.log", "server exited with code " + std::to_string(code) +
                                            "; restarting\r\n");
      }
    }
    if (g_stopping.load()) {
      if (child.hProcess != nullptr) StopServerProcess(child);
      break;
    }
    // Restart with a short delay, but stay responsive to service stop.
    WaitForSingleObject(g_stopEvent, 3000);
  }
}

VOID WINAPI ServiceMain(DWORD /*argc*/, LPWSTR* /*argv*/) {
  g_statusHandle = RegisterServiceCtrlHandlerW(kServiceName, ServiceCtrlHandler);
  if (g_statusHandle == nullptr) return;
  ReportStatus(SERVICE_START_PENDING, 0, 20000);
  g_stopEvent = CreateEventW(nullptr, TRUE, FALSE, nullptr);
  if (g_stopEvent == nullptr) {
    ReportStatus(SERVICE_STOPPED, GetLastError());
    return;
  }
  g_exePath = CurrentExePath();
  std::filesystem::path exePath(g_exePath);
  g_installDir = exePath.parent_path().wstring();

  // RunServerLoop starts the Python child and restarts it when it exits. The
  // service stays in RUNNING so the SCM failure actions apply to the wrapper
  // itself, while a temporary Python failure is retried and logged.
  ReportStatus(SERVICE_RUNNING);
  RunServerLoop();
  ReportStatus(SERVICE_STOPPED);
  CloseHandle(g_stopEvent);
  g_stopEvent = nullptr;
}

bool StopAndDeleteService() {
  SC_HANDLE scm = OpenSCManagerW(nullptr, nullptr, SC_MANAGER_CONNECT);
  if (scm == nullptr) return false;
  SC_HANDLE service = OpenServiceW(scm, kServiceName,
                                   SERVICE_STOP | SERVICE_QUERY_STATUS | DELETE);
  bool ok = true;
  if (service == nullptr) {
    const DWORD err = GetLastError();
    ok = err == ERROR_SERVICE_DOES_NOT_EXIST;
  } else {
    SERVICE_STATUS status{};
    if (QueryServiceStatus(service, &status) && status.dwCurrentState != SERVICE_STOPPED) {
      ControlService(service, SERVICE_CONTROL_STOP, &status);
      for (int i = 0; i < 100; ++i) {
        if (!QueryServiceStatus(service, &status) || status.dwCurrentState == SERVICE_STOPPED) break;
        Sleep(200);
      }
    }
    if (!DeleteService(service)) {
      const DWORD err = GetLastError();
      if (err != ERROR_SERVICE_MARKED_FOR_DELETE) ok = false;
    }
    CloseServiceHandle(service);
  }
  CloseServiceHandle(scm);
  return ok;
}

bool InstallAndStartService() {
  if (!StopAndDeleteService()) return false;
  const std::wstring exe = CurrentExePath();
  if (exe.empty()) return false;
  const std::wstring command = L"\"" + exe + L"\"";
  SC_HANDLE scm = OpenSCManagerW(nullptr, nullptr, SC_MANAGER_CREATE_SERVICE);
  if (scm == nullptr) return false;
  SC_HANDLE service = CreateServiceW(
      scm, kServiceName, kDisplayName, SERVICE_ALL_ACCESS, SERVICE_WIN32_OWN_PROCESS,
      SERVICE_AUTO_START, SERVICE_ERROR_NORMAL, command.c_str(), nullptr, nullptr, nullptr,
      nullptr, nullptr);
  bool ok = service != nullptr;
  if (service != nullptr) {
    SERVICE_DESCRIPTIONW description{};
    description.lpDescription = const_cast<LPWSTR>(kDescription);
    ChangeServiceConfig2W(service, SERVICE_CONFIG_DESCRIPTION, &description);

    SC_ACTION actions[3] = {
        {SC_ACTION_RESTART, 5000},
        {SC_ACTION_RESTART, 15000},
        {SC_ACTION_RESTART, 60000},
    };
    SERVICE_FAILURE_ACTIONSW failure{};
    failure.dwResetPeriod = 86400;
    failure.cActions = 3;
    failure.lpsaActions = actions;
    ChangeServiceConfig2W(service, SERVICE_CONFIG_FAILURE_ACTIONS, &failure);

    if (!StartServiceW(service, 0, nullptr)) {
      const DWORD err = GetLastError();
      ok = err == ERROR_SERVICE_ALREADY_RUNNING;
    }
    CloseServiceHandle(service);
  }
  CloseServiceHandle(scm);
  return ok;
}

}  // namespace

int WINAPI wWinMain(HINSTANCE /*instance*/, HINSTANCE /*previous*/, PWSTR /*cmdLine*/, int /*show*/) {
  int argc = 0;
  LPWSTR* argv = CommandLineToArgvW(GetCommandLineW(), &argc);
  bool install = false;
  bool uninstall = false;
  bool console = false;
  if (argv != nullptr) {
    for (int i = 1; i < argc; ++i) {
      if (_wcsicmp(argv[i], L"--install") == 0) install = true;
      if (_wcsicmp(argv[i], L"--uninstall") == 0) uninstall = true;
      if (_wcsicmp(argv[i], L"--console") == 0) console = true;
    }
    LocalFree(argv);
  }
  if (install) return InstallAndStartService() ? 0 : 1;
  if (uninstall) return StopAndDeleteService() ? 0 : 1;
  if (console) {
    g_exePath = CurrentExePath();
    g_installDir = std::filesystem::path(g_exePath).parent_path().wstring();
    g_stopEvent = CreateEventW(nullptr, TRUE, FALSE, nullptr);
    RunServerLoop();
    if (g_stopEvent != nullptr) CloseHandle(g_stopEvent);
    return 0;
  }

  SERVICE_TABLE_ENTRYW table[] = {
      {const_cast<LPWSTR>(kServiceName), ServiceMain},
      {nullptr, nullptr},
  };
  if (!StartServiceCtrlDispatcherW(table)) return 1;
  return 0;
}
