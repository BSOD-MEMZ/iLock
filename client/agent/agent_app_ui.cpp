#include "agent_app.h"

#include "agent_messages.h"
#include "json_util.h"
#include "log.h"
#include "util.h"

#include <algorithm>
#include <vector>

namespace {
constexpr UINT kExitGraceMs = 3000;
constexpr UINT kForceKillMs = 1000;
constexpr UINT kDisconnectGraceMs = 300;
constexpr UINT kSpawnRetryMs = 10000;
constexpr UINT kUnlockTimeoutMs = 8000;
constexpr uint64_t kUiConnectTimeoutMs = 45000;
// While locked, the taskbar is hidden only as long as the Electron lock screen
// is actually usable. On low-memory or unsupported machines the UI process can
// fail repeatedly; never leave a touch-only machine without a taskbar.
constexpr uint64_t kLockUiFallbackMs = 30000;
constexpr uint64_t kLockOpenRetryMs = 5000;
constexpr uint64_t kUiPingStaleMs = 15000;

std::wstring QuoteArg(const std::wstring& value) {
  if (value.empty()) return L"\"\"";
  std::wstring out = L"\"";
  size_t backslashes = 0;
  for (wchar_t c : value) {
    if (c == L'\\') {
      ++backslashes;
      continue;
    }
    if (c == L'"') {
      out.append(backslashes * 2 + 1, L'\\');
      out.push_back(L'"');
      backslashes = 0;
      continue;
    }
    out.append(backslashes, L'\\');
    backslashes = 0;
    out.push_back(c);
  }
  out.append(backslashes * 2, L'\\');
  out.push_back(L'"');
  return out;
}
}  // namespace

void AgentApp::PushInfo() {
  if (!uiReady_) return;
  SendUiEvent("info", BuildInfoJson());
}

void AgentApp::PushConn() {
  if (!uiReady_) return;
  SendUiEvent("conn", BuildConnJson());
}

void AgentApp::PushConfig() {
  if (!uiReady_) return;
  SendUiEvent("config", BuildConfigJson());
}

void AgentApp::PushPrefs() {
  if (!uiReady_) return;
  SendUiEvent("prefs", prefs_);
}

void AgentApp::PushMessages() {
  if (!uiReady_) return;
  SendUiEvent("messages", messages_);
}

void AgentApp::PushToasts() {
  if (!uiReady_) return;
  SendUiEvent("toasts", toasts_);
}

bool AgentApp::SendUi(const nlohmann::json& msg) {
  if (!uiReady_ || !pipe_) return false;
  try {
    return pipe_->SendJson(ju::Dump(msg));
  } catch (...) {
    return false;
  }
}

void AgentApp::SendUiEvent(const char* type, const nlohmann::json& data) {
  if (!uiReady_) return;
  nlohmann::json message = nlohmann::json::object();
  message["type"] = type;
  message["data"] = data;
  SendUi(message);
}

void AgentApp::SendSnapshotsToUi() {
  // Protocol-mandated order. The UI must not open windows before receiving
  // info, lock and prefs.
  SendUiEvent("info", BuildInfoJson());
  SendUiEvent("conn", BuildConnJson());
  SendUiEvent("lock", BuildLockJson());
  SendUiEvent("config", BuildConfigJson());
  SendUiEvent("prefs", prefs_);
  SendUiEvent("messages", messages_);
  SendUiEvent("toasts", toasts_);
}

void AgentApp::FlushPendingUiCommands() {
  if (!uiReady_) return;
  if (lockState_.locked) {
    if (SendUi(nlohmann::json{{"type", "open"}, {"target", "lock"}})) pendingLockOpen_ = false;
  } else {
    pendingLockOpen_ = false;
  }
  if (pendingSettingsOpen_) {
    if (SendUi(nlohmann::json{{"type", "open"}, {"target", "settings"}})) pendingSettingsOpen_ = false;
  }
  if (pendingExitConfirm_) {
    SendUi(nlohmann::json{{"type", "open"}, {"target", "exit-confirm"}});
  }
  while (!pendingMessages_.empty()) {
    const nlohmann::json popup = pendingMessages_.front();
    if (!SendUi(nlohmann::json{{"type", "open"}, {"target", "message"}, {"message", popup}})) break;
    pendingMessages_.pop_front();
  }
}

void AgentApp::EnsureUi() {
  if (quitting_ || !uiProcess_) return;
  if (uiPipeConnected_ || uiReady_) return;
  uiProcess_->CloseIfExited();
  if (uiProcess_->HasProcess()) return;
  const uint64_t now = NowTickMs();
  if (lastUiSpawnAttemptTick_ != 0 && now - lastUiSpawnAttemptTick_ < kSpawnRetryMs) return;
  lastUiSpawnAttemptTick_ = now;
  // A disconnect grace timer from a previous (now dead) UI must not terminate
  // the replacement process a moment after we start it.
  KillTimer(hwnd_, TIMER_UI_DISCONNECT_GRACE);
  if (uiProcess_->Spawn()) {
    spawnedUiPid_ = uiProcess_->Pid();
    spawnedUiAt_ = now;
    spawnedUiConnected_ = false;
    Log::Info("ui: spawned " + WideToUtf8(paths_.uiExe.wstring()) + " pid=" +
              std::to_string(spawnedUiPid_));
  } else {
    Log::Info("ui: spawn failed; will retry");
  }
}

void AgentApp::EvaluateUiNeeds() {
  if (quitting_) return;
  if (lockState_.locked || pendingLockOpen_ || pendingSettingsOpen_ || pendingExitConfirm_ ||
      !pendingMessages_.empty()) {
    EnsureUi();
  }
}

void AgentApp::RequestOpenLock() {
  CancelUiExitTimers();
  if (!lockState_.locked) {
    pendingLockOpen_ = false;
    return;
  }
  if (uiReady_ && SendUi(nlohmann::json{{"type", "open"}, {"target", "lock"}})) {
    pendingLockOpen_ = false;
  } else {
    pendingLockOpen_ = true;
  }
  EnsureUi();
}

void AgentApp::OpenSettings() {
  if (quitting_) return;
  CancelUiExitTimers();
  if (uiReady_ && SendUi(nlohmann::json{{"type", "open"}, {"target", "settings"}})) {
    pendingSettingsOpen_ = false;
  } else {
    pendingSettingsOpen_ = true;
  }
  EnsureUi();
}

// Tray "退出 iLock" never quits directly: the agent has no window, so it asks
// the Electron UI for the current lock-screen password (and the server records
// the notify-level event before the agent is allowed to exit).
void AgentApp::OpenExitConfirm() {
  if (quitting_) return;
  CancelUiExitTimers();
  if (!everConnected_) {
    RequestQuit(false);
    return;
  }
  pendingExitConfirm_ = true;
  if (uiReady_) {
    SendUi(nlohmann::json{{"type", "open"}, {"target", "exit-confirm"}});
  }
  EnsureUi();
  Log::Info("exit confirmation requested");
}

void AgentApp::CancelExitPrompt() {
  pendingExitConfirm_ = false;
  windowsConfirm_ = false;
}

void AgentApp::OpenMessagePopup(const nlohmann::json& message) {
  if (quitting_ || lockState_.locked) return;
  CancelUiExitTimers();
  const nlohmann::json command = nlohmann::json{{"type", "open"}, {"target", "message"}, {"message", message}};
  if (uiReady_ && SendUi(command)) {
    // Sent immediately.
  } else {
    pendingMessages_.push_back(message);
  }
  EnsureUi();
}

void AgentApp::CancelUiExitTimers() {
  if (hwnd_ == nullptr) return;
  KillTimer(hwnd_, TIMER_UI_EXIT_GRACE);
  KillTimer(hwnd_, TIMER_UI_FORCE_KILL);
}

bool AgentApp::ShouldUiExitNow() const {
  if (quitting_) return false;
  if (lockState_.locked || pendingExitConfirm_) return false;
  if (pendingLockOpen_ || pendingSettingsOpen_ || !pendingMessages_.empty()) return false;
  if (!uiPipeConnected_ && !uiReady_) return false;
  if (!windowsKnown_) return false;
  if (windowsSettings_ || windowsMessage_ || windowsConfirm_) return false;
  return true;
}

void AgentApp::ArmUiExitGrace() {
  if (quitting_ || hwnd_ == nullptr) return;
  if (!ShouldUiExitNow()) return;
  SetTimer(hwnd_, TIMER_UI_EXIT_GRACE, kExitGraceMs, nullptr);
}

void AgentApp::OnUiExitGrace() {
  KillTimer(hwnd_, TIMER_UI_EXIT_GRACE);
  if (quitting_ || !ShouldUiExitNow()) return;
  Log::Info("ui: lock closed and no settings/message windows; asking UI to exit");
  if (uiReady_) SendUi(nlohmann::json{{"type", "quit"}});
  SetTimer(hwnd_, TIMER_UI_FORCE_KILL, kForceKillMs, nullptr);
}

void AgentApp::OnUiForceKill() {
  KillTimer(hwnd_, TIMER_UI_FORCE_KILL);
  if (quitting_ || !ShouldUiExitNow()) return;
  if (!uiProcess_ || !uiProcess_->HasProcess()) return;
  const DWORD pid = uiProcess_->Pid();
  if (uiProcess_->IsAlive()) {
    Log::Info("ui: process did not exit after quit; terminating pid=" + std::to_string(pid));
    uiProcess_->Terminate();
  } else {
    uiProcess_->Release();
  }
  if (spawnedUiPid_ == pid) {
    spawnedUiPid_ = 0;
    spawnedUiConnected_ = false;
  }
}

void AgentApp::OnUiDisconnectGrace() {
  KillTimer(hwnd_, TIMER_UI_DISCONNECT_GRACE);
  if (quitting_ || uiPipeConnected_) return;
  if (uiProcess_ && uiProcess_->HasProcess()) {
    const DWORD pid = uiProcess_->Pid();
    if (uiProcess_->IsAlive()) {
      Log::Info("ui: pipe disconnected while process still alive; terminating pid=" + std::to_string(pid));
      uiProcess_->Terminate();
    } else {
      uiProcess_->Release();
    }
    if (spawnedUiPid_ == pid) {
      spawnedUiPid_ = 0;
      spawnedUiConnected_ = false;
    }
  }
  if (uiPipeConnected_) return;
  if (lockState_.locked) pendingLockOpen_ = true;
  EvaluateUiNeeds();
}

void AgentApp::StartTaskbarGuard() {
  if (quitting_ || taskbarGuardProcess_ != nullptr) return;
  const auto launcher = paths_.installDir / L"iLockLauncher.exe";
  std::error_code ec;
  if (!std::filesystem::is_regular_file(launcher, ec)) {
    Log::Info("taskbar guard unavailable: iLockLauncher.exe not found");
    return;
  }
  const std::wstring command = QuoteArg(launcher.wstring()) + L" --taskbar-guard " +
                               std::to_wstring(GetCurrentProcessId());
  std::vector<wchar_t> mutableCommand(command.begin(), command.end());
  mutableCommand.push_back(L'\0');
  STARTUPINFOW si{};
  si.cb = sizeof(si);
  si.dwFlags = STARTF_USESHOWWINDOW;
  si.wShowWindow = SW_HIDE;
  PROCESS_INFORMATION process{};
  if (!CreateProcessW(launcher.c_str(), mutableCommand.data(), nullptr, nullptr, FALSE,
                      CREATE_NO_WINDOW, nullptr, paths_.installDir.c_str(), &si, &process)) {
    Log::Info("taskbar guard launch failed, error=" + std::to_string(GetLastError()));
    return;
  }
  CloseHandle(process.hThread);
  taskbarGuardProcess_ = process.hProcess;
  Log::Info("taskbar guard started pid=" + std::to_string(process.dwProcessId));
}

void AgentApp::StopTaskbarGuard() {
  if (taskbarGuardProcess_ == nullptr) return;
  if (WaitForSingleObject(taskbarGuardProcess_, 0) != WAIT_OBJECT_0) {
    TerminateProcess(taskbarGuardProcess_, 0);
    WaitForSingleObject(taskbarGuardProcess_, 1000);
  }
  CloseHandle(taskbarGuardProcess_);
  taskbarGuardProcess_ = nullptr;
}

void AgentApp::CheckLockUiCover() {
  if (quitting_) return;
  if (!lockState_.locked) {
    lockUiFallbackActive_ = false;
    lockUiCoverDeadlineTick_ = 0;
    return;
  }
  const uint64_t now = NowTickMs();
  const bool uiResponsive = !uiPingSeen_ ||
      (lastUiPingTick_ != 0 && now - lastUiPingTick_ <= kUiPingStaleMs);
  const bool uiReady = uiReady_ && windowsKnown_ && windowsLock_ && windowsLockReady_ && uiResponsive;
  if (uiReady) {
    lockUiCoverDeadlineTick_ = 0;
    if (lockUiFallbackActive_) {
      lockUiFallbackActive_ = false;
      Log::Info("lock screen UI is usable again; hiding taskbar and shell");
      SetTaskbarHidden(true);
      StopDesktopShell();
    }
  } else if (lockUiCoverDeadlineTick_ == 0) {
    lockUiCoverDeadlineTick_ = now + kLockUiFallbackMs;
  } else if (!lockUiFallbackActive_ && now >= lockUiCoverDeadlineTick_) {
    lockUiFallbackActive_ = true;
    Log::Info("lock screen UI unavailable; restoring taskbar and shell");
    SetTaskbarHidden(false, true);
    EnsureDesktopShell();
    // A lock window that never painted (or whose main process stopped
    // answering) can still cover the screen. Remove it so the restored
    // taskbar is actually reachable; the UI process is respawned afterwards.
    if (uiReady_ && windowsKnown_ && windowsLock_ && (!windowsLockReady_ || !uiResponsive) &&
        uiProcess_ && uiProcess_->HasProcess() && uiProcess_->IsAlive()) {
      const DWORD pid = uiProcess_->Pid();
      Log::Info("lock screen UI is not usable; terminating pid=" + std::to_string(pid));
      uiProcess_->Terminate();
      if (spawnedUiPid_ == pid) {
        spawnedUiPid_ = 0;
        spawnedUiConnected_ = false;
      }
    }
  }
  // The UI process may still be alive with its lock window gone (renderer
  // crash, accidental close). Ask it to open the lock screen again.
  if (uiReady_ && windowsKnown_ && !windowsLock_ &&
      now - lastLockOpenRequestTick_ >= kLockOpenRetryMs) {
    lastLockOpenRequestTick_ = now;
    RequestOpenLock();
  }
}

void AgentApp::OnUiWatch() {
  if (quitting_ || !uiProcess_) return;
  if (uiProcess_->HasProcess()) {
    if (!uiProcess_->IsAlive()) {
      const DWORD pid = uiProcess_->Pid();
      uiProcess_->Release();
      Log::Info("ui: process exited pid=" + std::to_string(pid));
      if (spawnedUiPid_ == pid) {
        spawnedUiPid_ = 0;
        spawnedUiConnected_ = false;
      }
      if (!uiPipeConnected_) EvaluateUiNeeds();
      return;
    }
    const DWORD pid = uiProcess_->Pid();
    if (spawnedUiPid_ != 0 && spawnedUiPid_ == pid && !spawnedUiConnected_ && !uiPipeConnected_ &&
        NowTickMs() - spawnedUiAt_ > kUiConnectTimeoutMs) {
      Log::Info("ui: launch did not connect within 45s; terminating pid=" + std::to_string(pid));
      uiProcess_->Terminate();
      spawnedUiPid_ = 0;
      spawnedUiConnected_ = false;
      EvaluateUiNeeds();
    }
  }
}

void AgentApp::OnUiPipeConnected(DWORD clientPid) {
  if (quitting_) return;
  uiPipeConnected_ = true;
  uiReady_ = false;
  windowsKnown_ = false;
  windowsLock_ = windowsLockReady_ = windowsSettings_ = windowsMessage_ = windowsConfirm_ = false;
  uiPingSeen_ = false;
  lastUiPingTick_ = 0;
  CancelUiExitTimers();
  KillTimer(hwnd_, TIMER_UI_DISCONNECT_GRACE);
  if (spawnedUiPid_ != 0) spawnedUiConnected_ = true;
  if (uiProcess_ && !uiProcess_->HasProcess() && clientPid != 0) {
    if (uiProcess_->AdoptPid(clientPid)) {
      Log::Info("ui: adopted externally started UI pid=" + std::to_string(clientPid));
    }
  }
  Log::Info("ui: pipe connected pid=" + std::to_string(clientPid));
}

void AgentApp::OnUiPipeDisconnected() {
  if (quitting_) return;
  uiPipeConnected_ = false;
  uiReady_ = false;
  windowsKnown_ = false;
  windowsLock_ = windowsLockReady_ = windowsSettings_ = windowsMessage_ = windowsConfirm_ = false;
  uiPingSeen_ = false;
  lastUiPingTick_ = 0;
  CancelUiExitTimers();
  ClearPendingUnlock();
  ClearPendingUnlockRequest();
  ClearPendingVerify();
  ClearPendingAction();
  SetTimer(hwnd_, TIMER_UI_DISCONNECT_GRACE, kDisconnectGraceMs, nullptr);
  Log::Info("ui: pipe disconnected");
}

void AgentApp::HandleUiMessage(const std::string& line) {
  nlohmann::json msg;
  try {
    msg = nlohmann::json::parse(line);
  } catch (...) {
    return;
  }
  if (!msg.is_object()) return;
  const std::string type = ju::String(msg, "type", "");
  if (type == "ui-hello") {
    HandleUiHello(msg);
    return;
  }
  if (type == "ui-ping") {
    uiPingSeen_ = true;
    lastUiPingTick_ = NowTickMs();
    return;
  }
  if (!uiReady_) return;
  if (type == "windows") {
    HandleUiWindows(msg);
  } else if (type == "rpc") {
    HandleUiRpc(msg);
  }
}

void AgentApp::HandleUiHello(const nlohmann::json& msg) {
  if (quitting_) return;
  const std::string version = ju::String(msg, "version", "");
  if (!version.empty()) uiVersion_ = version;
  const bool firstHello = !uiReady_;
  if (firstHello) {
    uiReady_ = true;
    ++uiGeneration_;
    Log::Info("ui: hello version=" + uiVersion_);
  } else {
    Log::Info("ui: duplicate ui-hello; resending snapshots");
  }
  windowsKnown_ = false;
  windowsLock_ = windowsLockReady_ = windowsSettings_ = windowsMessage_ = windowsConfirm_ = false;
  CancelUiExitTimers();
  SendSnapshotsToUi();
  FlushPendingUiCommands();
}

void AgentApp::HandleUiWindows(const nlohmann::json& msg) {
  windowsKnown_ = true;
  windowsLock_ = ju::Bool(msg, "lock", false);
  // Older UI builds do not send lockReady; treat an existing lock window as
  // ready so a mixed-version run does not trigger the fallback.
  windowsLockReady_ = ju::Bool(msg, "lockReady", windowsLock_);
  windowsSettings_ = ju::Bool(msg, "settings", false);
  windowsMessage_ = ju::Bool(msg, "message", false);
  windowsConfirm_ = ju::Bool(msg, "confirm", false);
  if (lockState_.locked || windowsSettings_ || windowsMessage_ || windowsConfirm_) {
    CancelUiExitTimers();
  } else {
    ArmUiExitGrace();
  }
}

void AgentApp::ClearPendingUnlock() {
  KillTimer(hwnd_, TIMER_UNLOCK_TIMEOUT);
  pendingUnlock_ = PendingRpc{};
}

void AgentApp::ClearPendingUnlockRequest() {
  KillTimer(hwnd_, TIMER_UNLOCK_REQUEST_TIMEOUT);
  pendingUnlockRequest_ = PendingRpc{};
}

void AgentApp::ClearPendingVerify() {
  KillTimer(hwnd_, TIMER_VERIFY_TIMEOUT);
  pendingVerify_ = PendingRpc{};
}

void AgentApp::ClearPendingAction() {
  KillTimer(hwnd_, TIMER_ACTION_TIMEOUT);
  pendingAction_ = PendingRpc{};
}

// Server answer to security.confirm. Only an affirmative answer is allowed to
// arm the quit timer; a wrong password keeps the confirmation window open.
void AgentApp::HandleActionResult(const nlohmann::json& msg) {
  const std::string requestId = ju::String(msg, "requestId", "");
  if (!pendingAction_.active || requestId.empty() || requestId != pendingAction_.requestId) return;
  KillTimer(hwnd_, TIMER_ACTION_TIMEOUT);
  const PendingRpc pending = pendingAction_;
  pendingAction_ = PendingRpc{};
  if (ju::Bool(msg, "ok", false)) {
    if (uiReady_ && pending.uiGeneration == uiGeneration_) {
      SendRpcOk(pending.rpcId, nlohmann::json{{"ok", true}});
    }
    SetTimer(hwnd_, TIMER_EXIT_AFTER_CONFIRM, 350, nullptr);
    return;
  }
  const std::string error = ju::String(msg, "error", "");
  if (uiReady_ && pending.uiGeneration == uiGeneration_) {
    SendUnlockRpcFailure(pending.rpcId, error.empty() ? "验证失败" : error);
  }
}

void AgentApp::HandleUnlockResult(const nlohmann::json& msg) {
  const std::string requestId = ju::String(msg, "requestId", "");
  if (!pendingUnlock_.active || requestId.empty() || requestId != pendingUnlock_.requestId) return;
  KillTimer(hwnd_, TIMER_UNLOCK_TIMEOUT);
  const PendingRpc pending = pendingUnlock_;
  pendingUnlock_ = PendingRpc{};
  if (ju::Bool(msg, "ok", false)) {
    std::string unlockUntil;
    if (msg.contains("unlockUntil") && msg["unlockUntil"].is_string()) {
      unlockUntil = msg["unlockUntil"].get<std::string>();
    }
    LockState next = hasServerState_ ? serverState_ : LockState{};
    next.locked = false;
    next.source = "manual";
    next.overrideState = "unlock";
    next.overrideUntil = unlockUntil;
    serverState_ = std::move(next);
    hasServerState_ = true;
    UpdateLockState();
    if (uiReady_ && pending.uiGeneration == uiGeneration_) {
      nlohmann::json result = nlohmann::json::object();
      result["ok"] = true;
      result["unlockUntil"] = unlockUntil.empty() ? nlohmann::json(nullptr) : nlohmann::json(unlockUntil);
      SendRpcOk(pending.rpcId, result);
    }
  } else {
    const std::string error = ju::String(msg, "error", "");
    if (uiReady_ && pending.uiGeneration == uiGeneration_) {
      SendUnlockRpcFailure(pending.rpcId, error.empty() ? "解锁失败" : error);
    }
  }
}

// Read-only password verification for the settings Connection tab. The server
// only answers ok/error; the agent deliberately does not touch lock state,
// override timers, local unlock or admin notifications here.
void AgentApp::HandleVerifyResult(const nlohmann::json& msg) {
  const std::string requestId = ju::String(msg, "requestId", "");
  if (!pendingVerify_.active || requestId.empty() || requestId != pendingVerify_.requestId) return;
  KillTimer(hwnd_, TIMER_VERIFY_TIMEOUT);
  const PendingRpc pending = pendingVerify_;
  pendingVerify_ = PendingRpc{};
  if (ju::Bool(msg, "ok", false)) {
    if (uiReady_ && pending.uiGeneration == uiGeneration_) {
      SendRpcOk(pending.rpcId, nlohmann::json{{"ok", true}});
    }
    return;
  }
  const std::string error = ju::String(msg, "error", "");
  if (uiReady_ && pending.uiGeneration == uiGeneration_) {
    SendUnlockRpcFailure(pending.rpcId, error.empty() ? "验证失败" : error);
  }
}

void AgentApp::HandleUnlockRequestResult(const nlohmann::json& msg) {
  const std::string requestId = ju::String(msg, "requestId", "");
  if (!pendingUnlockRequest_.active || requestId.empty() || requestId != pendingUnlockRequest_.requestId) return;
  KillTimer(hwnd_, TIMER_UNLOCK_REQUEST_TIMEOUT);
  const PendingRpc pending = pendingUnlockRequest_;
  pendingUnlockRequest_ = PendingRpc{};
  if (ju::Bool(msg, "ok", false)) {
    std::string message;
    if (msg.contains("message") && msg["message"].is_string()) message = msg["message"].get<std::string>();
    if (uiReady_ && pending.uiGeneration == uiGeneration_) {
      nlohmann::json result = nlohmann::json::object();
      result["ok"] = true;
      result["message"] = message.empty() ? nlohmann::json(nullptr) : nlohmann::json(message);
      SendRpcOk(pending.rpcId, result);
    }
  } else {
    const std::string error = ju::String(msg, "error", "");
    if (uiReady_ && pending.uiGeneration == uiGeneration_) {
      SendUnlockRpcFailure(pending.rpcId, error.empty() ? "解锁申请失败" : error);
    }
  }
}

void AgentApp::SendRpcOk(const nlohmann::json& id, const nlohmann::json& result) {
  nlohmann::json reply = nlohmann::json::object();
  reply["type"] = "rpc-result";
  reply["id"] = id;
  reply["ok"] = true;
  reply["result"] = result;
  SendUi(reply);
}

void AgentApp::SendRpcError(const nlohmann::json& id, const std::string& error) {
  nlohmann::json reply = nlohmann::json::object();
  reply["type"] = "rpc-result";
  reply["id"] = id;
  reply["ok"] = false;
  reply["error"] = error;
  SendUi(reply);
}

void AgentApp::SendUnlockRpcFailure(const nlohmann::json& id, const std::string& error) {
  nlohmann::json reply = nlohmann::json::object();
  reply["type"] = "rpc-result";
  reply["id"] = id;
  reply["ok"] = false;
  reply["error"] = error;
  // Also include the method-level result shape from PROTOCOL.md so both RPC
  // styles (envelope ok or result.ok) surface the same error.
  reply["result"] = nlohmann::json{{"ok", false}, {"error", error}};
  SendUi(reply);
}

void AgentApp::HandleUiRpc(const nlohmann::json& msg) {
  if (!msg.contains("id") || !msg["id"].is_number()) return;
  const nlohmann::json id = msg["id"];
  const std::string method = ju::String(msg, "method", "");
  const nlohmann::json params =
      (msg.contains("params") && msg["params"].is_object()) ? msg["params"] : nlohmann::json::object();

  if (!IsConnectedNow() && (method == "unlock.attempt" || method == "unlock.verify" ||
      (method == "security.confirm" && ju::String(params, "action", "") == "exit"))) {
    if ((everConnected_ || method == "unlock.attempt") && !AuthorizeOffline(id, params)) return;
    nlohmann::json result{{"ok", true}};
    if (method == "unlock.attempt") {
      const auto until = NowMs() + 60000LL * std::clamp(serverConfig_.unlockDurationMinutes, 1, 1440);
      state_["offlinePasswordUntil"] = until;
      SaveState();
      UpdateLockState();
      result["unlockUntil"] = IsoFromMs(until);
    } else if (method == "security.confirm") {
      SetTimer(hwnd_, TIMER_EXIT_AFTER_CONFIRM, 350, nullptr);
    }
    SendRpcOk(id, result);
    return;
  }
  if (method == "unlock.attempt") {
    if (pendingUnlock_.active) {
      SendUnlockRpcFailure(id, "正在验证中，请稍候");
      return;
    }
    std::string password;
    if (params.contains("password")) password = ju::ScalarToString(params["password"]);
    const std::string requestId = NewUuid();
    pendingUnlock_.active = true;
    pendingUnlock_.requestId = requestId;
    pendingUnlock_.rpcId = id;
    pendingUnlock_.uiGeneration = uiGeneration_;
    SetTimer(hwnd_, TIMER_UNLOCK_TIMEOUT, kUnlockTimeoutMs, nullptr);
    nlohmann::json request = nlohmann::json::object();
    request["type"] = "unlock:attempt";
    request["requestId"] = requestId;
    request["password"] = password;
    if (!connection_ || !connection_->send(request)) {
      KillTimer(hwnd_, TIMER_UNLOCK_TIMEOUT);
      pendingUnlock_ = PendingRpc{};
      SendUnlockRpcFailure(id, "发送失败");
    }
    return;
  }
  if (method == "unlock.verify") {
    if (pendingVerify_.active) {
      SendUnlockRpcFailure(id, "正在验证中，请稍候");
      return;
    }
    std::string password;
    if (params.contains("password")) password = ju::ScalarToString(params["password"]);
    const std::string requestId = NewUuid();
    pendingVerify_.active = true;
    pendingVerify_.requestId = requestId;
    pendingVerify_.rpcId = id;
    pendingVerify_.uiGeneration = uiGeneration_;
    SetTimer(hwnd_, TIMER_VERIFY_TIMEOUT, kUnlockTimeoutMs, nullptr);
    nlohmann::json request = nlohmann::json::object();
    request["type"] = "unlock:verify";
    request["requestId"] = requestId;
    request["password"] = password;
    if (!connection_ || !connection_->send(request)) {
      KillTimer(hwnd_, TIMER_VERIFY_TIMEOUT);
      pendingVerify_ = PendingRpc{};
      SendUnlockRpcFailure(id, "发送失败");
    }
    return;
  }
  if (method == "unlock.request") {
    if (!IsConnectedNow()) {
      SendUnlockRpcFailure(id, "无法连接服务器，请联系老师");
      return;
    }
    if (pendingUnlockRequest_.active) {
      SendRpcOk(id, nlohmann::json{{"ok", true}, {"message", "已向老师发送申请，请稍候"}});
      return;
    }
    const std::string requestId = NewUuid();
    pendingUnlockRequest_.active = true;
    pendingUnlockRequest_.requestId = requestId;
    pendingUnlockRequest_.rpcId = id;
    pendingUnlockRequest_.uiGeneration = uiGeneration_;
    SetTimer(hwnd_, TIMER_UNLOCK_REQUEST_TIMEOUT, kUnlockTimeoutMs, nullptr);
    nlohmann::json request = nlohmann::json::object();
    request["type"] = "unlock:request";
    request["requestId"] = requestId;
    const std::string reason = TrimAscii(ju::String(params, "reason", ""));
    if (!reason.empty()) request["reason"] = reason;
    if (!connection_ || !connection_->send(request)) {
      KillTimer(hwnd_, TIMER_UNLOCK_REQUEST_TIMEOUT);
      pendingUnlockRequest_ = PendingRpc{};
      SendUnlockRpcFailure(id, "发送失败，请稍后再试");
    }
    return;
  }
  if (method == "unlock.accident") {
    PerformAccidentUnlock();
    SendRpcOk(id, nlohmann::json{{"ok", true}});
    return;
  }
  if (method == "unlock.status") {
    nlohmann::json result = nlohmann::json::object();
    result["enabled"] = serverConfig_.unlockEnabled;
    result["durationMinutes"] = serverConfig_.unlockDurationMinutes;
    result["connected"] = IsConnectedNow();
    result["pinLength"] = serverConfig_.unlockPinLength;
    SendRpcOk(id, result);
    return;
  }
  if (method == "prefs.get") {
    SendRpcOk(id, prefs_);
    return;
  }
  if (method == "prefs.set") {
    if (!params.contains("prefs") || !params["prefs"].is_object()) {
      SendRpcError(id, "prefs 无效");
      return;
    }
    if (!prefs_.is_object()) prefs_ = nlohmann::json::object();
    for (auto it = params["prefs"].begin(); it != params["prefs"].end(); ++it) {
      prefs_[it.key()] = it.value();
    }
    SavePrefs();
    PushPrefs();
    SendRpcOk(id, prefs_);
    return;
  }
  if (method == "messages.list") {
    SendRpcOk(id, messages_);
    return;
  }
  if (method == "messages.dismiss") {
    if (params.contains("id") && messages_.is_array()) {
      const nlohmann::json wanted = params["id"];
      for (auto& item : messages_) {
        if (item.is_object() && item.contains("id") && item["id"] == wanted) item["dismissed"] = true;
      }
      PersistMessages();
      PushMessages();
    }
    SendRpcOk(id, nlohmann::json{{"ok", true}});
    return;
  }
  if (method == "messages.dismiss-all") {
    messages_ = nlohmann::json::array();
    PersistMessages();
    PushMessages();
    SendRpcOk(id, nlohmann::json{{"ok", true}});
    return;
  }
  if (method == "toasts.list") {
    SendRpcOk(id, toasts_);
    return;
  }
  if (method == "toasts.clear") {
    toasts_ = nlohmann::json::array();
    PushToasts();
    SendRpcOk(id, nlohmann::json{{"ok", true}});
    return;
  }
  if (method == "security.confirm") {
    const std::string action = ju::String(params, "action", "");
    if (action != "exit") {
      SendUnlockRpcFailure(id, "不支持的操作");
      return;
    }
    if (pendingAction_.active) {
      SendUnlockRpcFailure(id, "正在验证中，请稍候");
      return;
    }
    std::string password;
    if (params.contains("password")) password = ju::ScalarToString(params["password"]);
    const std::string requestId = NewUuid();
    pendingAction_.active = true;
    pendingAction_.requestId = requestId;
    pendingAction_.rpcId = id;
    pendingAction_.uiGeneration = uiGeneration_;
    SetTimer(hwnd_, TIMER_ACTION_TIMEOUT, kUnlockTimeoutMs, nullptr);
    nlohmann::json request = nlohmann::json::object();
    request["type"] = "action:authorize";
    request["requestId"] = requestId;
    request["action"] = action;
    request["password"] = password;
    if (!connection_ || !connection_->send(request)) {
      ClearPendingAction();
      SendUnlockRpcFailure(id, "发送失败");
    }
    return;
  }
  if (method == "security.cancel") {
    if (pendingAction_.active) {
      SendRpcError(id, "正在验证中，请稍候");
      return;
    }
    CancelExitPrompt();
    SendRpcOk(id, nlohmann::json{{"ok", true}});
    return;
  }
  if (method == "connection.reconnect") {
    if (serverUrls_.empty()) {
      SendRpcError(id, "请先配置服务器地址");
      return;
    }
    ReconnectConnection();
    SendRpcOk(id, nlohmann::json{{"ok", true}});
    return;
  }
  if (method == "connection.set-server") {
    std::vector<std::string> rawUrls;
    if (params.contains("serverUrls") && params["serverUrls"].is_array()) {
      for (const auto& item : params["serverUrls"]) {
        if (item.is_string()) rawUrls.push_back(item.get<std::string>());
      }
    } else if (params.contains("serverUrl") && params["serverUrl"].is_string()) {
      // Legacy single-address callers; also accept a multi-line string.
      const std::string text = params["serverUrl"].get<std::string>();
      size_t start = 0;
      while (start <= text.size()) {
        const size_t end = text.find_first_of("\r\n", start);
        if (end == std::string::npos) {
          rawUrls.push_back(text.substr(start));
          break;
        }
        rawUrls.push_back(text.substr(start, end - start));
        start = end + 1;
        while (start < text.size() && (text[start] == '\r' || text[start] == '\n')) ++start;
      }
    }
    std::string error;
    nlohmann::json result;
    if (!ConfigureServer(rawUrls, result, error)) {
      SendRpcError(id, error.empty() ? "保存服务器地址失败" : error);
      return;
    }
    SendRpcOk(id, result);
    return;
  }
  if (method == "system.shutdown" || method == "system.restart") {
    const bool restart = method == "system.restart";
    StartPowerTask(restart, true, false, id, uiGeneration_, restart ? "restart" : "shutdown");
    return;
  }
  SendRpcError(id, "未知方法：" + method);
}
