#pragma once
#ifndef WIN32_LEAN_AND_MEAN
#define WIN32_LEAN_AND_MEAN
#endif
#ifndef NOMINMAX
#define NOMINMAX
#endif
#include <windows.h>
#include <atomic>
#include <deque>
#include <filesystem>
#include <memory>
#include <string>
#include <thread>
#include <unordered_map>
#include <vector>
#include <nlohmann/json.hpp>

#include "capture.h"
#include "config.h"
#include "connection.h"
#include "discovery.h"
#include "system_helpers.h"
#include "tray.h"
#include "ui_ipc.h"
#include "ui_process.h"
#include "webmonitor.h"

// Central coordinator. All mutable application state is touched only from the
// window's message-loop thread; worker threads communicate through PostMessage.
class AgentApp {
 public:
  AgentApp();
  ~AgentApp();
  AgentApp(const AgentApp&) = delete;
  AgentApp& operator=(const AgentApp&) = delete;

  bool Initialize(HINSTANCE instance, bool requestSettings);

 private:
  struct ServerConfig {
    nlohmann::json schedules = nlohmann::json::array();
    std::string timezone = "Asia/Shanghai";
    bool lockPersonalization = false;
    nlohmann::json globalWallpaper = nullptr;
    bool unlockEnabled = false;
    int unlockDurationMinutes = 15;
    int unlockPinLength = 6;
    nlohmann::json webMonitor = nullptr;
  };

  struct UpdateOffer {
    bool present = false;
    bool downloaded = false;
    std::string version;
    std::string url;
    std::string sha256;
    std::string token;
    std::string packagePath;
    long long size = 0;
    uint64_t retryAtMs = 0;
  };

  struct UpdateDownloadResult {
    bool ok = false;
    std::string error;
    std::string version;
  };

  struct LockState {
    bool locked = false;
    std::string source = "none";
    nlohmann::json scheduleId = nullptr;
    nlohmann::json scheduleName = nullptr;
    nlohmann::json scheduleEnd = nullptr;
    std::string overrideState;
    std::string overrideUntil;
    nlohmann::json nextChangeAt = nullptr;
    nlohmann::json nextLocked = nullptr;
  };

  struct LocalUnlock {
    bool present = false;
    std::string overrideUntil;
    std::string setAt;
    bool synced = false;
  };

  struct PendingRpc {
    bool active = false;
    std::string requestId;
    nlohmann::json rpcId;
    uint64_t uiGeneration = 0;
  };

  struct ConnStateMessage {
    Connection::State state = Connection::State::Disconnected;
    std::string error;
  };

  struct PowerTask {
    bool restart = false;
    bool fromRpc = false;
    bool fromServer = false;
    nlohmann::json rpcId;
    uint64_t uiGeneration = 0;
    std::string action;
  };

  struct PowerResultMessage {
    PowerTask task;
    bool ok = false;
    std::string error;
  };

  static LRESULT CALLBACK WndProc(HWND hwnd, UINT msg, WPARAM wParam, LPARAM lParam);
  LRESULT HandleMessage(UINT msg, WPARAM wParam, LPARAM lParam);

  // initialization
  bool CreateMainWindow(HINSTANCE instance);
  void ResolveLaunchConfig(const BootstrapConfig& boot);
  void LoadScheduleCache();
  void LoadLocalUnlock();
  void LoadMessageCache();
  void PersistMessages();
  void SetupTray();

  // state / files
  std::string StateString(const char* key) const;
  void SaveState();
  void SavePrefs();
  void UpdateHelloStore();
  nlohmann::json BuildHelloJson();
  nlohmann::json BuildInfoJson();
  nlohmann::json BuildConnJson();
  nlohmann::json BuildLockJson();
  nlohmann::json BuildConfigJson();
  void UpdateTrayStatus();
  std::wstring TrayTitle() const;
  bool TrayAlwaysOnTop() const;
  bool TrayKeepFocus() const;
  void OnTrayToggleAlwaysOnTop(bool value);
  void OnTrayToggleKeepFocus(bool value);

  // connection
  void CreateConnection();
  void DrainConnectionMessages();
  void ApplyConnectionState(Connection::State state, const std::string& error, bool forceEvent);
  void ReconnectConnection();
  bool ConfigureServer(const std::vector<std::string>& serverUrls, nlohmann::json& result,
                       std::string& error);
  bool IsConnectedNow() const;
  bool everConnected_ = false;
  std::deque<ULONGLONG> offlineFailures_;
  bool AuthorizeOffline(const nlohmann::json& id, const nlohmann::json& params);
  std::string ConnStateName() const;
  std::string ActiveServerUrl() const;
  void HandleWelcome(const nlohmann::json& msg);
  void HandleServerMessage(const nlohmann::json& msg);
  void HandleServerError(const std::string& code, const std::string& message);
  void HandleIncomingMessage(const nlohmann::json& msg);
  void HandleUnlockRequestDecision(const nlohmann::json& msg);
  void HandleRemoteCommand(const nlohmann::json& msg);
  void HandleRemoteUninstall(const std::string& token);

  // Silent client updates
  void HandleUpdateOffer(const nlohmann::json& msg);
  void StartUpdateDownload();
  void OnUpdateDownloadResult(UpdateDownloadResult* result);
  void MaybeApplyUpdate();
  bool CanApplyUpdateNow() const;
  void LoadUpdateResult();
  void FlushUpdateReport();
  void QueueUpdateReport(const std::string& state, const std::string& version,
                         const std::string& error);
  void WriteAgentStatus();

  void StartNetworkWatcher();
  void StopNetworkWatcher();
  void StartDiscovery(bool sweep = false);
  void StopDiscovery();
  void OnDiscoveryResult(std::vector<Discovery::Server>* servers);
  void ApplyDiscoveredServer(const Discovery::Server& server);
  void ApplyServerConfig(const nlohmann::json& cfg, bool updateLock);
  void ApplyServerLockState(const nlohmann::json& state, bool updateLock);

  // lock state
  LockState ComputeLockState(int64_t now);
  nlohmann::json PublicLockJson(const LockState& state) const;
  void UpdateLockState();
  void ScheduleNextLockTimer();
  void ReportStateIfChanged();
  void OnReportTimer();
  void OnReportRetryTimer();
  void StartWebScan();
  void OnWebScanResult(WebMonitor::ScanResult* result);
  void OnBecameLocked();
  void OnBecameUnlocked();
  bool LocalUnlockActive(int64_t now) const;
  void PerformAccidentUnlock();
  void FlushAccidentUnlock();
  void OnAccidentTimeout();
  void OnAccidentRetryTimer();
  void OnAccidentResult(const nlohmann::json& msg);
  void ClearLocalUnlock();
  void PersistLocalUnlock();

  // UI process + pipe
  void EnsureUi();
  void EvaluateUiNeeds();
  void RequestOpenLock();
  void OpenSettings();
  void OpenExitConfirm();
  void CancelExitPrompt();
  void OpenMessagePopup(const nlohmann::json& message);
  void OnUiPipeConnected(DWORD clientPid);
  void OnUiPipeDisconnected();
  void HandleUiMessage(const std::string& line);
  void HandleUiHello(const nlohmann::json& msg);
  void HandleUiWindows(const nlohmann::json& msg);
  void OnUiWatch();
  void StartTaskbarGuard();
  void StopTaskbarGuard();
  void CheckLockUiCover();
  void ArmUiExitGrace();
  void CancelUiExitTimers();
  void OnUiExitGrace();
  void OnUiForceKill();
  void OnUiDisconnectGrace();
  bool ShouldUiExitNow() const;

  // UI outbound
  bool SendUi(const nlohmann::json& msg);
  void SendUiEvent(const char* type, const nlohmann::json& data);
  void SendSnapshotsToUi();
  void FlushPendingUiCommands();
  void PushInfo();
  void PushConn();
  void PushConfig();
  void PushPrefs();
  void PushMessages();
  void PushToasts();

  // RPC
  void HandleUiRpc(const nlohmann::json& msg);
  void SendRpcOk(const nlohmann::json& id, const nlohmann::json& result);
  void SendRpcError(const nlohmann::json& id, const std::string& error);
  void SendUnlockRpcFailure(const nlohmann::json& id, const std::string& error);
  void ClearPendingUnlock();
  void ClearPendingUnlockRequest();
  void ClearPendingVerify();
  void ClearPendingAction();
  void HandleUnlockResult(const nlohmann::json& msg);
  void HandleUnlockRequestResult(const nlohmann::json& msg);
  void HandleVerifyResult(const nlohmann::json& msg);
  void HandleActionResult(const nlohmann::json& msg);

  // messages / power
  void StartPowerTask(bool restart, bool fromRpc, bool fromServer, const nlohmann::json& rpcId,
                      uint64_t uiGeneration, const std::string& action);
  void OnPowerResultMessage(PowerResultMessage* message);

  // timers / lifecycle
  void OnTimer(UINT_PTR timerId);
  void RequestQuit(bool allowWhileLocked = false);
  void Shutdown(bool sendUiQuit);

  // --------------------------------------------------------------- fields --
  HINSTANCE instance_ = nullptr;
  HWND hwnd_ = nullptr;
  Config::Paths paths_;
  nlohmann::json state_ = nlohmann::json::object();
  nlohmann::json prefs_ = nlohmann::json::object();
  HostInfo host_;
  std::string machineId_;
  std::string windowsVersion_;
  std::string serverUrl_;
  // Ordered fallback addresses of one server (Wi-Fi / Ethernet / DNS name).
  std::vector<std::string> serverUrls_;
  ServerConfig serverConfig_;

  LockState lockState_;
  LockState serverState_;
  bool hasServerState_ = false;
  bool serverConfigSynced_ = false;
  bool lockInitialized_ = false;
  nlohmann::json lastPublicLock_ = nullptr;
  bool lastPublicLockValid_ = false;

  LocalUnlock localUnlock_;
  bool accidentSyncing_ = false;
  std::string accidentRequestId_;
  bool accidentRetryTimerActive_ = false;

  bool reportTimerActive_ = false;
  bool reportRetryTimerActive_ = false;
  bool lastReportedKnown_ = false;
  bool lastReportedLocked_ = false;
  std::string lastReportedReason_;

  // Website alerts: one scan at a time, with a per-host report throttle so a
  // persistent window title/DNS entry cannot spam the server.
  std::atomic<bool> webScanRunning_{false};
  int64_t webHistorySinceMs_ = 0;
  std::unordered_map<std::string, int64_t> webReportSeen_;

  Connection::State connState_ = Connection::State::Disconnected;
  std::string connError_;
  std::shared_ptr<HelloStore> hello_;
  std::unique_ptr<Connection> connection_;
  std::unique_ptr<ScreenStreamer> streamer_;
  std::unique_ptr<UiPipe> pipe_;
  std::unique_ptr<UiProcess> uiProcess_;
  std::unique_ptr<TrayIcon> tray_;
  HANDLE networkWatcher_ = nullptr;
  std::thread discoveryThread_;
  std::atomic<bool> discoveryStop_{false};
  bool discoveryBusy_ = false;
  bool discoveryEnabled_ = true;
  bool initialDiscoveryPending_ = false;

  bool uiPipeConnected_ = false;
  bool uiReady_ = false;
  uint64_t uiGeneration_ = 0;
  std::string uiVersion_;
  bool windowsKnown_ = false;
  bool windowsLock_ = false;
  bool windowsLockReady_ = false;
  bool windowsSettings_ = false;
  bool windowsMessage_ = false;
  bool windowsConfirm_ = false;
  bool uiPingSeen_ = false;
  uint64_t lastUiPingTick_ = 0;
  bool lockUiFallbackActive_ = false;
  uint64_t lockUiCoverDeadlineTick_ = 0;
  uint64_t lastLockOpenRequestTick_ = 0;
  HANDLE taskbarGuardProcess_ = nullptr;
  bool pendingLockOpen_ = false;
  bool pendingSettingsOpen_ = false;
  bool pendingExitConfirm_ = false;
  std::deque<nlohmann::json> pendingMessages_;
  DWORD spawnedUiPid_ = 0;
  uint64_t spawnedUiAt_ = 0;
  bool spawnedUiConnected_ = false;
  uint64_t lastUiSpawnAttemptTick_ = 0;

  PendingRpc pendingUnlock_;
  PendingRpc pendingUnlockRequest_;
  PendingRpc pendingVerify_;
  PendingRpc pendingAction_;

  nlohmann::json messages_ = nlohmann::json::array();
  nlohmann::json toasts_ = nlohmann::json::array();

  UpdateOffer update_;
  bool updateDownloadInFlight_ = false;
  bool updateApplyStarting_ = false;
  nlohmann::json pendingUpdateReport_ = nullptr;

  UINT taskbarCreatedMessage_ = 0;
  bool remoteUninstallStarted_ = false;
  bool quitting_ = false;
  bool shutdownDone_ = false;
};
