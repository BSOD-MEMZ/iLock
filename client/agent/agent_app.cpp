#include <winsock2.h>
#include <ws2tcpip.h>

#include "agent_app.h"

#include "agent_messages.h"
#include "json_util.h"
#include "log.h"
#include "resource.h"
#include "offline_unlock.h"
#include "schedule.h"
#include "self_uninstall.h"
#include "util.h"

#include <iphlpapi.h>
#include <netioapi.h>

#include <algorithm>
#include <cmath>
#include <cstring>
#include <thread>
#include <utility>
#include <vector>

namespace {

std::wstring ConnLabelFor(const std::string& state) {
  if (state == "connected") return L"已连接";
  if (state == "connecting") return L"连接中";
  if (state == "disconnected") return L"未连接";
  if (state == "unconfigured") return L"未配置";
  return L"未知";
}


VOID CALLBACK OnIpInterfaceChanged(PVOID context, PMIB_IPINTERFACE_ROW /*row*/,
                                   MIB_NOTIFICATION_TYPE /*type*/) {
  HWND hwnd = static_cast<HWND>(context);
  if (hwnd != nullptr) PostMessageW(hwnd, WM_APP_NETWORK_CHANGED, 0, 0);
}

std::vector<std::string> NormalizeUrlList(const std::vector<std::string>& raw) {
  std::vector<std::string> out;
  for (const auto& item : raw) {
    std::string url = Config::NormalizeServerUrl(item);
    if (url.empty()) continue;
    if (std::find(out.begin(), out.end(), url) == out.end()) out.push_back(url);
  }
  return out;
}

std::vector<std::string> UrlListFromJson(const nlohmann::json& value) {
  std::vector<std::string> raw;
  if (value.is_array()) {
    for (const auto& item : value) {
      if (item.is_string()) raw.push_back(item.get<std::string>());
    }
  } else if (value.is_string()) {
    raw.push_back(value.get<std::string>());
  }
  return NormalizeUrlList(raw);
}

nlohmann::json UrlListToJson(const std::vector<std::string>& urls) {
  nlohmann::json out = nlohmann::json::array();
  for (const auto& url : urls) out.push_back(url);
  return out;
}

bool UrlListsOverlap(const std::vector<std::string>& a, const std::vector<std::string>& b) {
  for (const auto& url : a) {
    if (std::find(b.begin(), b.end(), url) != b.end()) return true;
  }
  return false;
}

// All active, non-loopback, non-link-local IPv4 addresses (Wi-Fi, Ethernet,
// VPN/virtual adapters). The server displays this list so a student remains
// identifiable even when one of its adapters changes address.
std::vector<std::string> LocalIPv4Addresses() {
  std::vector<std::string> result;
  ULONG size = 16 * 1024;
  std::vector<BYTE> buffer(size);
  const ULONG flags = GAA_FLAG_SKIP_ANYCAST | GAA_FLAG_SKIP_MULTICAST | GAA_FLAG_SKIP_DNS_SERVER;
  ULONG rc = GetAdaptersAddresses(AF_INET, flags, nullptr,
                                  reinterpret_cast<PIP_ADAPTER_ADDRESSES>(buffer.data()), &size);
  if (rc == ERROR_BUFFER_OVERFLOW) {
    buffer.resize(size);
    rc = GetAdaptersAddresses(AF_INET, flags, nullptr,
                              reinterpret_cast<PIP_ADAPTER_ADDRESSES>(buffer.data()), &size);
  }
  if (rc != NO_ERROR) return result;
  for (auto* adapter = reinterpret_cast<PIP_ADAPTER_ADDRESSES>(buffer.data()); adapter != nullptr;
       adapter = adapter->Next) {
    if (adapter->OperStatus != IfOperStatusUp) continue;
    for (auto* ua = adapter->FirstUnicastAddress; ua != nullptr; ua = ua->Next) {
      auto* sa = ua->Address.lpSockaddr;
      if (sa == nullptr || sa->sa_family != AF_INET) continue;
      auto* sin = reinterpret_cast<sockaddr_in*>(sa);
      char text[INET_ADDRSTRLEN] = {0};
      if (inet_ntop(AF_INET, &sin->sin_addr, text, sizeof(text)) == nullptr) continue;
      std::string ip(text);
      if (ip == "0.0.0.0" || ip.rfind("127.", 0) == 0 || ip.rfind("169.254.", 0) == 0) continue;
      if (std::find(result.begin(), result.end(), ip) == result.end()) result.push_back(ip);
    }
  }
  std::sort(result.begin(), result.end());
  return result;
}

// Browser history is scanned with a rolling window. Chromium can commit a
// visit a little after the navigation, and a newly added rule must catch a
// page the student already has open. The per-host report throttle below
// prevents a page from alerting more than once.
constexpr int64_t kWebHistoryLookbackMs = 5 * 60 * 1000;

std::vector<std::string> WebPatternsFromConfig(const nlohmann::json& web) {  std::vector<std::string> patterns;
  if (!web.is_object()) return patterns;
  const auto it = web.find("patterns");
  if (it == web.end() || !it->is_array()) return patterns;
  for (const auto& item : *it) {
    if (!item.is_string()) continue;
    const std::string pattern = WebMonitor::NormalizePattern(item.get<std::string>());
    if (!pattern.empty()) patterns.push_back(pattern);
  }
  return patterns;
}

bool WebMonitorEnabled(const nlohmann::json& web) {
  if (!web.is_object()) return false;
  return ju::Bool(web, "enabled", true);
}

}  // namespace

AgentApp::AgentApp() = default;

AgentApp::~AgentApp() {
  if (!shutdownDone_) {
    quitting_ = true;
    Shutdown(true);
  }
}

LRESULT CALLBACK AgentApp::WndProc(HWND hwnd, UINT msg, WPARAM wParam, LPARAM lParam) {
  AgentApp* app = nullptr;
  if (msg == WM_NCCREATE) {
    auto* cs = reinterpret_cast<CREATESTRUCTW*>(lParam);
    app = cs != nullptr ? static_cast<AgentApp*>(cs->lpCreateParams) : nullptr;
    if (app != nullptr) {
      app->hwnd_ = hwnd;
      SetWindowLongPtrW(hwnd, GWLP_USERDATA, reinterpret_cast<LONG_PTR>(app));
    }
  } else {
    app = reinterpret_cast<AgentApp*>(GetWindowLongPtrW(hwnd, GWLP_USERDATA));
  }
  if (app != nullptr) return app->HandleMessage(msg, wParam, lParam);
  return DefWindowProcW(hwnd, msg, wParam, lParam);
}

bool AgentApp::CreateMainWindow(HINSTANCE instance) {
  instance_ = instance;
  WNDCLASSEXW wc{};
  wc.cbSize = sizeof(wc);
  wc.style = 0;
  wc.lpfnWndProc = &AgentApp::WndProc;
  wc.hInstance = instance;
  wc.hIcon = LoadIconW(instance, MAKEINTRESOURCEW(IDI_APP));
  wc.hIconSm = wc.hIcon;
  wc.lpszClassName = kAgentWindowClass;
  if (!RegisterClassExW(&wc)) {
    const DWORD err = GetLastError();
    if (err != ERROR_CLASS_ALREADY_EXISTS) {
      Log::Info("RegisterClassEx failed: " + std::to_string(err));
      return false;
    }
  }
  hwnd_ = CreateWindowExW(WS_EX_TOOLWINDOW, kAgentWindowClass, kAgentWindowTitle, WS_OVERLAPPED,
                          0, 0, 0, 0, nullptr, nullptr, instance, this);
  if (hwnd_ == nullptr) {
    Log::Info("CreateWindowEx failed: " + std::to_string(GetLastError()));
    return false;
  }
  return true;
}

void AgentApp::ResolveLaunchConfig(const BootstrapConfig& boot) {
  std::vector<std::string> stateUrls =
      state_.contains("serverUrls") ? UrlListFromJson(state_["serverUrls"]) : std::vector<std::string>();
  if (stateUrls.empty() && !StateString("serverUrl").empty()) {
    stateUrls = NormalizeUrlList({StateString("serverUrl")});
  }
  std::vector<std::string> envUrls = NormalizeUrlList({GetEnvUtf8(L"ILOCK_SERVER_URL")});
  std::vector<std::string> bootUrls = NormalizeUrlList(boot.serverUrls);
  if (bootUrls.empty()) bootUrls = NormalizeUrlList({boot.serverUrl});

  std::vector<std::string> selected;
  if (!envUrls.empty()) {
    selected = envUrls;
  } else if (!bootUrls.empty()) {
    selected = bootUrls;
  } else {
    selected = stateUrls;
  }

  serverUrls_ = selected;
  serverUrl_ = selected.empty() ? std::string() : selected.front();
  if (!selected.empty()) {
    // Credentials are valid for one server. If the selected address set has
    // nothing in common with the one saved in state, the old device
    // credentials are dropped and the next hello registers again. Adding or
    // removing an alternate address of the same server keeps the identity.
    const bool hadCredentials = !StateString("deviceId").empty() || !StateString("deviceSecret").empty();
    if (hadCredentials && !UrlListsOverlap(selected, stateUrls)) {
      state_["deviceId"] = "";
      state_["deviceSecret"] = "";
      state_["serverId"] = "";
      Log::Info("server URL set changed; cleared device credentials");
    }
    state_["serverUrl"] = serverUrl_;
    state_["serverUrls"] = UrlListToJson(serverUrls_);
  } else {
    state_["serverUrl"] = "";
    state_["serverUrls"] = nlohmann::json::array();
  }
  // bootstrap.json is written by the installer and is the authoritative place
  // for the machine name chosen during installation. It may change on upgrade
  // even when state.json already has an older name.
  if (!boot.deviceName.empty()) {
    state_["deviceName"] = boot.deviceName;
  }
}

void AgentApp::LoadScheduleCache() {
  serverConfig_ = ServerConfig{};
  if (!state_.contains("lastScheduleCache") || !state_["lastScheduleCache"].is_object()) return;
  const auto& cache = state_["lastScheduleCache"];
  if (cache.contains("schedules") && cache["schedules"].is_array()) {
    serverConfig_.schedules = cache["schedules"];
  }
  const std::string tz = ju::String(cache, "timezone", "");
  if (!tz.empty()) serverConfig_.timezone = tz;
  serverConfig_.unlockEnabled = !StateString("offlineUnlock").empty();
  serverConfig_.unlockDurationMinutes = static_cast<int>(std::clamp(ju::Number(cache, "unlockDurationMinutes", 15), 1.0, 1440.0));
  serverConfig_.unlockPinLength = static_cast<int>(std::clamp(ju::Number(cache, "unlockPinLength", 6), 1.0, 12.0));
}

void AgentApp::LoadLocalUnlock() {
  localUnlock_ = LocalUnlock{};
  if (!state_.contains("localUnlock")) return;
  const auto& saved = state_["localUnlock"];
  if (!saved.is_object()) return;
  bool invalid = false;
  std::string until;
  if (saved.contains("overrideUntil") && !saved["overrideUntil"].is_null()) {
    if (saved["overrideUntil"].is_string()) {
      until = saved["overrideUntil"].get<std::string>();
    } else {
      invalid = true;
    }
  }
  if (!until.empty()) {
    int64_t parsed = 0;
    if (!ParseIsoMs(until, parsed)) invalid = true;
  }
  if (invalid) {
    state_["localUnlock"] = nullptr;
    return;
  }
  localUnlock_.present = true;
  localUnlock_.overrideUntil = until;
  localUnlock_.setAt = ju::String(saved, "setAt", "");
  localUnlock_.synced = ju::Bool(saved, "synced", false);
}

void AgentApp::LoadMessageCache() {
  messages_ = nlohmann::json::array();
  if (!state_.contains("messageCache") || !state_["messageCache"].is_array()) return;
  for (const auto& item : state_["messageCache"]) {
    if (!item.is_object()) continue;
    messages_.push_back(item);
    if (messages_.size() >= 50) break;
  }
}

void AgentApp::PersistMessages() {
  state_["messageCache"] = messages_;
  SaveState();
}

void AgentApp::StartNetworkWatcher() {
  if (networkWatcher_ != nullptr || hwnd_ == nullptr) return;
  HANDLE handle = nullptr;
  const DWORD rc = NotifyIpInterfaceChange(AF_UNSPEC, OnIpInterfaceChanged, hwnd_, FALSE, &handle);
  if (rc == NO_ERROR && handle != nullptr) {
    networkWatcher_ = handle;
  } else {
    Log::Info("NotifyIpInterfaceChange failed: " + std::to_string(rc));
  }
}

void AgentApp::StopNetworkWatcher() {
  if (networkWatcher_ == nullptr) return;
  CancelMibChangeNotify2(networkWatcher_);
  networkWatcher_ = nullptr;
}

void AgentApp::StartDiscovery(bool sweep) {
  if (!discoveryEnabled_ || quitting_ || hwnd_ == nullptr || discoveryBusy_) return;
  if (discoveryThread_.joinable()) discoveryThread_.join();
  discoveryBusy_ = true;
  discoveryStop_.store(false);
  Log::Info(sweep ? "discovery: probing LAN (with local sweep fallback)" : "discovery: probing LAN");
  const std::string knownServerId = StateString("serverId");
  discoveryThread_ = std::thread([this, sweep, knownServerId]() {
    std::vector<Discovery::Server> servers =
        Discovery::Discover(1200, &discoveryStop_, sweep, knownServerId);
    auto* message = new std::vector<Discovery::Server>(std::move(servers));
    if (!PostMessageW(hwnd_, WM_APP_DISCOVERY_RESULT, 0, reinterpret_cast<LPARAM>(message))) {
      delete message;
    }
  });
}

void AgentApp::StopDiscovery() {
  discoveryStop_.store(true);
  if (discoveryThread_.joinable()) discoveryThread_.join();
  discoveryBusy_ = false;
}

void AgentApp::ApplyDiscoveredServer(const Discovery::Server& server) {
  if (server.urls.empty()) return;
  initialDiscoveryPending_ = false;
  nlohmann::json result;
  std::string error;
  const bool urlsChanged = server.urls != serverUrls_;
  if (urlsChanged) {
    if (!ConfigureServer(server.urls, result, error)) {
      Log::Info("discovery: applying server failed: " + error);
      return;
    }
  } else if (connState_ != Connection::State::Connected && connection_) {
    ReconnectConnection();
  }
  if (StateString("serverId") != server.serverId) {
    state_["serverId"] = server.serverId;
    SaveState();
    UpdateHelloStore();
  }
  Log::Info("discovery: selected server " + server.serverId +
            (server.name.empty() ? std::string() : " (" + server.name + ")"));
}

void AgentApp::OnDiscoveryResult(std::vector<Discovery::Server>* servers) {
  if (discoveryThread_.joinable()) discoveryThread_.join();
  discoveryBusy_ = false;
  std::unique_ptr<std::vector<Discovery::Server>> owned(servers);
  if (quitting_ || !owned) return;
  const std::vector<Discovery::Server>& found = *owned;
  if (found.empty()) {
    Log::Info("discovery: no server found");
    if (initialDiscoveryPending_ && serverUrls_.empty()) {
      initialDiscoveryPending_ = false;
      if (!lockState_.locked) {
        ApplyConnectionState(Connection::State::Disconnected, "未发现可连接的服务器", true);
        OpenSettings();
      }
    }
    return;
  }

  const std::string currentServerId = StateString("serverId");
  const Discovery::Server* chosen = nullptr;
  if (!currentServerId.empty()) {
    for (const auto& server : found) {
      if (server.serverId == currentServerId) {
        chosen = &server;
        break;
      }
    }
  } else {
    for (const auto& server : found) {
      if (UrlListsOverlap(server.urls, serverUrls_)) {
        chosen = &server;
        break;
      }
    }
    // A legacy install has no stored server id. If its address changed and
    // exactly one server answers on this LAN, treat that as the same server.
    if (chosen == nullptr && found.size() == 1 && serverUrls_.empty()) {
      chosen = &found.front();
    } else if (chosen == nullptr && found.size() == 1 &&
               connState_ != Connection::State::Connected) {
      chosen = &found.front();
    }
  }
  if (chosen == nullptr) {
    Log::Info("discovery: " + std::to_string(found.size()) +
              " candidate server(s) but none matches; keeping current configuration");
    if (initialDiscoveryPending_ && serverUrls_.empty()) {
      initialDiscoveryPending_ = false;
      if (!lockState_.locked) {
        ApplyConnectionState(Connection::State::Disconnected, "发现多个服务器，请在设置里选择", true);
        OpenSettings();
      }
    }
    return;
  }
  ApplyDiscoveredServer(*chosen);
}

void AgentApp::CreateConnection() {
  connection_ = std::make_unique<Connection>(
      serverUrls_, hello_,
      [this](Connection::State state, const std::string& error) {
        auto* message = new ConnStateMessage();
        message->state = state;
        message->error = error;
        if (!PostMessageW(hwnd_, WM_APP_CONN_STATE, 0, reinterpret_cast<LPARAM>(message))) delete message;
      },
      [this](const std::string& payload) {
        auto* message = new std::string(payload);
        if (!PostMessageW(hwnd_, WM_APP_SERVER_MESSAGE, 0, reinterpret_cast<LPARAM>(message))) delete message;
      });
}

void AgentApp::DrainConnectionMessages() {
  // A server switch drops the old Connection object. Messages its callback
  // already posted must not leak into the new server session.
  MSG msg;
  while (PeekMessageW(&msg, hwnd_, WM_APP_CONN_STATE, WM_APP_CONN_STATE, PM_REMOVE)) {
    delete reinterpret_cast<ConnStateMessage*>(msg.lParam);
  }
  while (PeekMessageW(&msg, hwnd_, WM_APP_SERVER_MESSAGE, WM_APP_SERVER_MESSAGE, PM_REMOVE)) {
    delete reinterpret_cast<std::string*>(msg.lParam);
  }
}

bool AgentApp::Initialize(HINSTANCE instance, bool requestSettings) {
  instance_ = instance;
  paths_ = Config::ResolvePaths();
  Log::Init(paths_.logFile.wstring());
  // Tests and portable setups can opt out of automatic LAN discovery. The
  // normal installed client always keeps discovery enabled.
  const std::wstring discoveryEnv = GetEnvWide(L"ILOCK_DISCOVERY");
  if (!discoveryEnv.empty()) {
    const std::string value = ToLowerAscii(WideToUtf8(discoveryEnv));
    if (value == "0" || value == "off" || value == "false" || value == "no") {
      discoveryEnabled_ = false;
    }
  }
  Log::Info(std::string("iLockAgent ") + kAgentVersion + " starting; exeDir=" +
            WideToUtf8(paths_.exeDir.wstring()) + " installDir=" +
            WideToUtf8(paths_.installDir.wstring()));
  host_ = GetHostInfo();
  windowsVersion_ = WindowsVersionString();

  state_ = nlohmann::json::object();
  {
    nlohmann::json loaded;
    if (Config::ReadJsonFile(paths_.stateFile, loaded) && loaded.is_object()) {
      state_ = std::move(loaded);
      everConnected_ = ju::Bool(state_, "everConnected", false) || !StateString("deviceId").empty() ||
                       !StateString("deviceSecret").empty() || (state_.contains("lastScheduleCache") && state_["lastScheduleCache"].is_object());
    } else {
      // A corrupt state file is not a fresh installation.
      std::error_code ec;
      everConnected_ = std::filesystem::exists(paths_.stateFile, ec) || ec ||
                       std::filesystem::exists(paths_.dataDir / L"device.json", ec) || ec;
    }
    state_["everConnected"] = everConnected_;
  }

  {
    nlohmann::json loadedPrefs;
    const bool fileUsable =
        Config::ReadJsonFile(paths_.prefsFile, loadedPrefs) && loadedPrefs.is_object() && !loadedPrefs.empty();
    if (fileUsable) {
      prefs_ = std::move(loadedPrefs);
    } else {
      if (state_.contains("prefs") && state_["prefs"].is_object() && !state_["prefs"].empty()) {
        prefs_ = state_["prefs"];
      } else {
        prefs_ = nlohmann::json::object();
      }
      SavePrefs();
    }
  }

  // Keep the protocol-listed fields present (and still preserve every
  // unknown field loaded from an older client's state.json).
  auto ensureKey = [this](const char* key, const nlohmann::json& value) {
    if (!state_.contains(key)) state_[key] = value;
  };
  ensureKey("serverUrl", "");
  ensureKey("serverUrls", nlohmann::json::array());
  ensureKey("serverId", "");
  ensureKey("deviceId", "");
  ensureKey("deviceSecret", "");
  ensureKey("deviceName", "");
  ensureKey("lastScheduleCache", nullptr);
  ensureKey("localUnlock", nullptr);
  ensureKey("messageCache", nlohmann::json::array());
  ensureKey("unlockedUntil", 0);
  // Installation keys are no longer issued; drop one left by an older client.
  state_.erase("enrollmentKey");

  machineId_ = Config::GetOrCreateMachineId(paths_.dataDir);
  BootstrapConfig boot = Config::ReadBootstrap(paths_.installDir);
  ResolveLaunchConfig(boot);
  initialDiscoveryPending_ = serverUrls_.empty();
  LoadScheduleCache();
  LoadLocalUnlock();
  LoadMessageCache();
  LoadUpdateResult();
  SaveState();

  if (!CreateMainWindow(instance)) return false;
  taskbarCreatedMessage_ = RegisterWindowMessageW(L"TaskbarCreated");
  SetupTray();
  StartNetworkWatcher();

  hello_ = std::make_shared<HelloStore>();
  UpdateHelloStore();
  CreateConnection();

  pipe_ = std::make_unique<UiPipe>(hwnd_, WM_APP_UI_CONNECTED, WM_APP_UI_DISCONNECTED, WM_APP_UI_MESSAGE);
  pipe_->Start();
  uiProcess_ = std::make_unique<UiProcess>(paths_.uiExe.wstring());
  streamer_ = std::make_unique<ScreenStreamer>([this](const nlohmann::json& frame) {
    return connection_ != nullptr && connection_->send(frame);
  });

  SetTimer(hwnd_, TIMER_LOCK_PERIODIC, 5000, nullptr);
  SetTimer(hwnd_, TIMER_UI_WATCH, 500, nullptr);
  SetTimer(hwnd_, TIMER_DISCOVERY_RETRY, 20000, nullptr);
  SetTimer(hwnd_, TIMER_UPDATE_APPLY, 15000, nullptr);
  SetTimer(hwnd_, TIMER_WEB_SCAN, 2000, nullptr);

  if (serverUrls_.empty()) {
    connState_ = Connection::State::Disconnected;
    connError_ = discoveryEnabled_ ? "正在查找服务器…" : "尚未配置服务器地址";
    // A fresh install has no stored address. Discover the teacher's server
    // before showing the settings window, so the normal first run is silent.
    // A local unicast sweep is allowed here because some LANs filter the
    // broadcast probe while still passing direct traffic.
    if (discoveryEnabled_) StartDiscovery(true);
  } else {
    connState_ = Connection::State::Connecting;
    connError_.clear();
    connection_->start();
  }

  UpdateLockState();
  WriteAgentStatus();
  // Repairs a taskbar/shell left hidden by a previous crash; when the agent
  // starts locked, UpdateLockState's OnBecameLocked already handled it.
  if (!lockState_.locked) {
    SetTaskbarHidden(false, true);
    EnsureDesktopShell();
  }
  if (requestSettings ||
      (!discoveryEnabled_ && serverUrls_.empty() && !lockState_.locked)) {
    OpenSettings();
  }
  UpdateTrayStatus();
  Log::Info("agent initialized; uiExe=" + WideToUtf8(paths_.uiExe.wstring()));
  return true;
}

void AgentApp::SetupTray() {
  tray_ = std::make_unique<TrayIcon>(hwnd_, WM_APP_TRAY);
  tray_->getTitle = [this] { return TrayTitle(); };
  tray_->isLocked = [this] { return lockState_.locked; };
  tray_->getAlwaysOnTop = [this] { return TrayAlwaysOnTop(); };
  tray_->getKeepFocus = [this] { return TrayKeepFocus(); };
  tray_->onOpenSettings = [this] { OpenSettings(); };
  tray_->onToggleAlwaysOnTop = [this](bool value) { OnTrayToggleAlwaysOnTop(value); };
  tray_->onToggleKeepFocus = [this](bool value) { OnTrayToggleKeepFocus(value); };
  tray_->onExit = [this] { OpenExitConfirm(); };
  if (!tray_->Add()) Log::Info("tray: Shell_NotifyIcon(NIM_ADD) failed");
}

std::string AgentApp::StateString(const char* key) const {
  return state_.is_object() ? ju::String(state_, key, "") : std::string();
}

void AgentApp::SaveState() {
  if (paths_.stateFile.empty()) return;
  if (!Config::WriteJsonFile(paths_.stateFile, state_, 2)) {
    Log::Info("failed to write state.json");
  }
}

void AgentApp::SavePrefs() {
  if (paths_.prefsFile.empty()) return;
  if (!Config::WriteJsonFile(paths_.prefsFile, prefs_, 2)) {
    Log::Info("failed to write prefs.json");
  }
}

void AgentApp::UpdateHelloStore() {
  if (!hello_) return;
  try {
    hello_->Set(ju::Dump(BuildHelloJson()));
  } catch (...) {
  }
}

nlohmann::json AgentApp::BuildHelloJson() {
  nlohmann::json hello = nlohmann::json::object();
  hello["type"] = "hello";
  const std::string deviceId = StateString("deviceId");
  hello["deviceId"] = deviceId;
  hello["secret"] = StateString("deviceSecret");
  hello["machineId"] = machineId_;
  const std::string deviceName = StateString("deviceName");
  hello["name"] = deviceName.empty() ? host_.hostname : deviceName;
  hello["hostname"] = host_.hostname;
  hello["username"] = host_.username;
  hello["os"] = windowsVersion_;
  hello["version"] = kAgentVersion;
  hello["messageAck"] = true;
  hello["clientUpdate"] = true;
  // Every active adapter address (Wi-Fi, Ethernet, VPN/virtual). The server
  // records these for display/diagnostics; device identity is unaffected.
  hello["ips"] = LocalIPv4Addresses();
  hello["info"] = BuildInfoObject(hwnd_, host_);
  if (hello["info"].is_object()) hello["info"]["remoteUninstall"] = true;
  return hello;
}

nlohmann::json AgentApp::BuildInfoJson() {
  nlohmann::json info = nlohmann::json::object();
  info["version"] = kAgentVersion;
  info["serverUrl"] = serverUrl_;
  info["serverUrls"] = UrlListToJson(serverUrls_);
  info["connectedServerUrl"] = ActiveServerUrl();
  info["connected"] = IsConnectedNow();
  info["everConnected"] = everConnected_;
  info["deviceId"] = StateString("deviceId");
  info["hostname"] = host_.hostname;
  info["username"] = host_.username;
  info["isDev"] = false;
  info["locked"] = lockState_.locked;
  return info;
}

nlohmann::json AgentApp::BuildConnJson() {
  nlohmann::json conn = nlohmann::json::object();
  conn["state"] = ConnStateName();
  conn["everConnected"] = everConnected_;
  conn["connected"] = IsConnectedNow();
  conn["serverUrl"] = serverUrl_;
  conn["serverUrls"] = UrlListToJson(serverUrls_);
  conn["connectedServerUrl"] = ActiveServerUrl();
  conn["error"] = connError_.empty() ? nlohmann::json(nullptr) : nlohmann::json(connError_);
  return conn;
}

nlohmann::json AgentApp::BuildConfigJson() {
  nlohmann::json config = nlohmann::json::object();
  config["unlockEnabled"] = serverConfig_.unlockEnabled;
  config["unlockDurationMinutes"] = serverConfig_.unlockDurationMinutes;
  config["unlockPinLength"] = serverConfig_.unlockPinLength;
  return config;
}

nlohmann::json AgentApp::PublicLockJson(const LockState& state) const {
  nlohmann::json out = nlohmann::json::object();
  out["locked"] = state.locked;
  out["source"] = state.source.empty() ? "none" : state.source;
  out["scheduleName"] = (state.scheduleName.is_string() && state.scheduleName.get<std::string>().empty())
                            ? nlohmann::json(nullptr)
                            : state.scheduleName;
  out["scheduleEnd"] = (state.scheduleEnd.is_string() && state.scheduleEnd.get<std::string>().empty())
                           ? nlohmann::json(nullptr)
                           : state.scheduleEnd;
  out["scheduleId"] = state.scheduleId;
  out["override"] = state.overrideState.empty() ? nlohmann::json(nullptr) : nlohmann::json(state.overrideState);
  out["overrideUntil"] =
      state.overrideUntil.empty() ? nlohmann::json(nullptr) : nlohmann::json(state.overrideUntil);
  out["nextChangeAt"] = (state.nextChangeAt.is_string() && !state.nextChangeAt.get<std::string>().empty())
                            ? state.nextChangeAt
                            : nlohmann::json(nullptr);
  out["nextLocked"] = state.nextLocked.is_boolean() ? state.nextLocked : nlohmann::json(nullptr);
  out["lockPersonalization"] = serverConfig_.lockPersonalization;
  out["globalWallpaper"] = serverConfig_.globalWallpaper;
  out["serverConfigSynced"] = serverConfigSynced_;
  out["scheduleActive"] = state.locked && state.source == "schedule";
  return out;
}

nlohmann::json AgentApp::BuildLockJson() { return PublicLockJson(lockState_); }

std::string AgentApp::ConnStateName() const {
  if (serverUrls_.empty()) return "unconfigured";
  switch (connState_) {
    case Connection::State::Connected:
      return "connected";
    case Connection::State::Connecting:
      return "connecting";
    case Connection::State::Disconnected:
    default:
      return "disconnected";
  }
}

bool AgentApp::AuthorizeOffline(const nlohmann::json& id, const nlohmann::json& params) {
  const auto now = GetTickCount64();
  while (!offlineFailures_.empty() && now - offlineFailures_.front() >= 60000) offlineFailures_.pop_front();
  const auto encrypted = StateString("offlineUnlock");
  if (encrypted.empty()) {
    SendUnlockRpcFailure(id, "无法连接服务器，请稍后再试");
  } else if (offlineFailures_.size() >= 8) {
    SendUnlockRpcFailure(id, "尝试过于频繁，请稍后再试");
  } else if (!offline_unlock::Verify(encrypted, ju::String(params, "password", ""))) {
    offlineFailures_.push_back(now);
    SendUnlockRpcFailure(id, "密码不正确");
  } else {
    return true;
  }
  return false;
}

bool AgentApp::IsConnectedNow() const {
  return !serverUrls_.empty() && connState_ == Connection::State::Connected;
}

std::string AgentApp::ActiveServerUrl() const {
  if (!connection_ || !IsConnectedNow()) return std::string();
  return connection_->currentUrl();
}

std::wstring AgentApp::TrayTitle() const {
  const std::wstring conn = ConnLabelFor(ConnStateName());
  const std::wstring lock = lockState_.locked ? L"已锁定" : L"未锁定";
  return L"iLock 学生端 · " + conn + L" · " + lock;
}

void AgentApp::UpdateTrayStatus() {
  if (!tray_) return;
  const std::wstring conn = ConnLabelFor(ConnStateName());
  const std::wstring lock = lockState_.locked ? L"已锁定" : L"未锁定";
  tray_->SetTip(L"iLock 学生端\n" + conn + L" · " + lock);
}

bool AgentApp::TrayAlwaysOnTop() const {
  if (!prefs_.is_object()) return false;
  auto it = prefs_.find("alwaysOnTop");
  if (it == prefs_.end()) return false;
  return ju::Truthy(*it);
}

bool AgentApp::TrayKeepFocus() const {
  if (prefs_.is_object()) {
    auto it = prefs_.find("keepFocus");
    if (it != prefs_.end() && it->is_boolean() && !it->get<bool>()) return false;
  }
  return true;
}

void AgentApp::OnTrayToggleAlwaysOnTop(bool value) {
  if (lockState_.locked) return;
  if (!prefs_.is_object()) prefs_ = nlohmann::json::object();
  prefs_["alwaysOnTop"] = value;
  SavePrefs();
  PushPrefs();
}

void AgentApp::OnTrayToggleKeepFocus(bool value) {
  if (!prefs_.is_object()) prefs_ = nlohmann::json::object();
  prefs_["keepFocus"] = value;
  SavePrefs();
  PushPrefs();
}

void AgentApp::ApplyConnectionState(Connection::State state, const std::string& error, bool forceEvent) {
  const bool stateChanged = connState_ != state;
  const bool errorChanged = connError_ != error;
  if (!stateChanged && !errorChanged && !forceEvent) return;
  connState_ = state;
  connError_ = error;

  if (stateChanged) {
    if (state != Connection::State::Connected) {
      lastReportedKnown_ = false;
      hasServerState_ = false;
      if (accidentSyncing_) {
        KillTimer(hwnd_, TIMER_ACCIDENT_TIMEOUT);
        accidentSyncing_ = false;
        accidentRequestId_.clear();
      }
      if (accidentRetryTimerActive_) {
        KillTimer(hwnd_, TIMER_ACCIDENT_RETRY);
        accidentRetryTimerActive_ = false;
      }
      if (pendingVerify_.active) {
        // A read-only verification can only be answered by the live server
        // session; fail it now instead of making the UI wait for the timeout.
        KillTimer(hwnd_, TIMER_VERIFY_TIMEOUT);
        const PendingRpc pending = pendingVerify_;
        pendingVerify_ = PendingRpc{};
        if (uiReady_ && pending.uiGeneration == uiGeneration_) {
          SendUnlockRpcFailure(pending.rpcId, "连接已断开，请稍后再试");
        }
      }
      if (pendingAction_.active) {
        KillTimer(hwnd_, TIMER_ACTION_TIMEOUT);
        const PendingRpc pending = pendingAction_;
        pendingAction_ = PendingRpc{};
        if (uiReady_ && pending.uiGeneration == uiGeneration_) {
          SendUnlockRpcFailure(pending.rpcId, "连接已断开，请稍后再试");
        }
      }
      if (streamer_) streamer_->Stop();
    }
    Log::Info("connection " + ConnStateName() + (error.empty() ? "" : " (" + error + ")"));
  }

  PushInfo();
  PushConn();
  UpdateTrayStatus();
  if (stateChanged) {
    UpdateLockState();
    if (state == Connection::State::Connected) {
      FlushAccidentUnlock();
      FlushUpdateReport();
    }
  }
  WriteAgentStatus();
}

void AgentApp::ReconnectConnection() {
  if (serverUrls_.empty() || !connection_) return;
  ApplyConnectionState(Connection::State::Connecting, connError_, true);
  connection_->reconnectNow();
}

bool AgentApp::ConfigureServer(const std::vector<std::string>& rawServerUrls, nlohmann::json& result,
                               std::string& error) {
  std::vector<std::string> urls;
  for (const auto& raw : rawServerUrls) {
    const std::string url = Config::NormalizeServerUrl(raw);
    if (url.empty()) continue;
    if (!StartsWithNoCase(url, "http://") && !StartsWithNoCase(url, "https://")) {
      error = "服务器地址必须以 http:// 或 https:// 开头";
      return false;
    }
    if (url.find_first_of(" \t\r\n") != std::string::npos) {
      error = "服务器地址不能包含空白字符";
      return false;
    }
    if (url.size() > 2048) {
      error = "服务器地址过长";
      return false;
    }
    if (std::find(urls.begin(), urls.end(), url) == urls.end()) {
      if (urls.size() >= 32) {
        error = "服务器地址数量过多（最多 32 个）";
        return false;
      }
      urls.push_back(url);
    }
  }
  if (urls.empty()) {
    error = "请输入服务器地址";
    return false;
  }

  const bool urlsChanged = urls != serverUrls_;
  // Credentials are tied to the server that issued them. Keeping the set
  // overlapping (adding/removing/reordering another address of the same
  // server) preserves the device identity; switching to unrelated addresses
  // drops the old credentials and registers again.
  const bool clearCredentials = urlsChanged && !UrlListsOverlap(urls, serverUrls_);

  serverUrls_ = urls;
  serverUrl_ = urls.front();
  state_["serverUrl"] = serverUrl_;
  state_["serverUrls"] = UrlListToJson(urls);
  if (clearCredentials) {
    state_["deviceId"] = "";
    state_["deviceSecret"] = "";
    state_["serverId"] = "";
  }
  SaveState();
  UpdateHelloStore();

  // If the installer put a bootstrap.json next to the agent, keep it in sync so
  // a manual configuration survives restarts. A standard user may not be able
  // to write into Program Files; the state file above is still authoritative
  // for this process, and the result tells the UI when the bootstrap write
  // failed.
  bool bootstrapPresent = false;
  bool bootstrapUpdated = false;
  {
    nlohmann::json boot;
    if (Config::ReadJsonFile(paths_.bootstrapFile, boot) && boot.is_object()) {
      bootstrapPresent = true;
      boot["serverUrl"] = serverUrl_;
      boot["serverUrls"] = UrlListToJson(serverUrls_);
      // Older installers wrote an installation key; clients now register
      // automatically, so drop the obsolete field when rewriting.
      boot.erase("enrollmentKey");
      bootstrapUpdated = Config::WriteJsonFile(paths_.bootstrapFile, boot, 2);
      if (!bootstrapUpdated) Log::Info("server config: bootstrap.json could not be updated");
    }
  }

  ClearPendingUnlock();
  ClearPendingUnlockRequest();
  ClearPendingVerify();
  if (streamer_) streamer_->Stop();
  if (connection_) {
    connection_->shutdown();
    connection_.reset();
  }
  DrainConnectionMessages();
  hasServerState_ = false;
  lastReportedKnown_ = false;
  CreateConnection();
  ApplyConnectionState(Connection::State::Connecting, "", true);
  connection_->start();

  std::string joined;
  for (const auto& url : serverUrls_) {
    if (!joined.empty()) joined += ", ";
    joined += url;
  }
  Log::Info("server config set to [" + joined + "]" + (clearCredentials ? " (credentials reset)" : ""));
  result = nlohmann::json::object();
  result["ok"] = true;
  result["serverUrl"] = serverUrl_;
  result["serverUrls"] = UrlListToJson(serverUrls_);
  result["credentialsReset"] = clearCredentials;
  result["bootstrapUpdated"] = bootstrapPresent ? nlohmann::json(bootstrapUpdated) : nlohmann::json(nullptr);
  return true;
}

void AgentApp::HandleWelcome(const nlohmann::json& msg) {
  const std::string oldDeviceId = StateString("deviceId");
  const bool firstWelcome = !everConnected_;
  everConnected_ = true;
  state_["everConnected"] = true;
  state_.erase("offlineUnlock");
  state_.erase("offlinePasswordUntil");
  bool changed = false;
  if (msg.contains("deviceId") && msg["deviceId"].is_string()) {
    const std::string id = msg["deviceId"].get<std::string>();
    if (!id.empty() && id != StateString("deviceId")) {
      state_["deviceId"] = id;
      changed = true;
    }
  }
  if (msg.contains("secret") && msg["secret"].is_string()) {
    const std::string secret = msg["secret"].get<std::string>();
    if (!secret.empty() && secret != StateString("deviceSecret")) {
      state_["deviceSecret"] = secret;
      changed = true;
    }
  }
  if (msg.contains("serverId") && msg["serverId"].is_string()) {
    const std::string serverId = msg["serverId"].get<std::string>();
    if (!serverId.empty() && serverId != StateString("serverId")) {
      state_["serverId"] = serverId;
      changed = true;
    }
  }
  if (firstWelcome || changed || !msg.contains("config") || !msg["config"].is_object()) SaveState();
  UpdateHelloStore();
  if (firstWelcome || oldDeviceId != StateString("deviceId")) PushInfo();
  if (firstWelcome) PushConn();

  if (msg.contains("config") && msg["config"].is_object()) ApplyServerConfig(msg["config"], false);
  if (msg.contains("state") && msg["state"].is_object()) ApplyServerLockState(msg["state"], false);
  UpdateLockState();
  FlushAccidentUnlock();
  Log::Info("server welcome; deviceId=" + StateString("deviceId"));
}

void AgentApp::ApplyServerConfig(const nlohmann::json& cfg, bool updateLock) {
  const std::vector<std::string> previousWebPatterns =
      WebPatternsFromConfig(serverConfig_.webMonitor);
  const bool previousWebEnabled = WebMonitorEnabled(serverConfig_.webMonitor);
  ServerConfig next;
  if (cfg.contains("schedules") && cfg["schedules"].is_array()) {
    // The server sends every schedule with its deviceIds; the offline cache
    // must only contain the ones that apply to this machine, otherwise a
    // device-bound schedule would lock unbound devices while offline.
    next.schedules = schedule::SchedulesForDevice(cfg["schedules"], StateString("deviceId"));
  }
  const std::string timezone = ju::String(cfg, "timezone", "");
  next.timezone = timezone.empty() ? "Asia/Shanghai" : timezone;
  next.lockPersonalization = ju::Bool(cfg, "lockPersonalization", false);
  next.globalWallpaper = nullptr;
  if (cfg.contains("globalWallpaper") && cfg["globalWallpaper"].is_object()) {
    const auto& gw = cfg["globalWallpaper"];
    const std::string url = ju::String(gw, "url", "");
    const std::string version = ju::String(gw, "version", "");
    const std::string filename = ju::String(gw, "filename", "");
    if (!url.empty() && !version.empty()) {
      nlohmann::json wallpaper = nlohmann::json::object();
      wallpaper["url"] = url;
      wallpaper["version"] = version;
      wallpaper["filename"] = filename;
      wallpaper["name"] = ju::String(gw, "name", filename);
      next.globalWallpaper = std::move(wallpaper);
    }
  }
  next.unlockEnabled = ju::Bool(cfg, "unlockEnabled", false);
  double duration = ju::Number(cfg, "unlockDurationMinutes", 15.0);
  if (!std::isfinite(duration) || duration == 0.0) duration = 15.0;
  next.unlockDurationMinutes = static_cast<int>(std::lround(duration));
  double pin = ju::Number(cfg, "unlockPinLength", 6.0);
  if (!std::isfinite(pin) || pin < 1.0 || pin > 12.0) pin = 6.0;
  next.unlockPinLength = static_cast<int>(std::lround(pin));

  next.webMonitor = nlohmann::json::object();
  if (cfg.contains("webMonitor") && cfg["webMonitor"].is_object()) {
    next.webMonitor["enabled"] = ju::Bool(cfg["webMonitor"], "enabled", true);
    if (cfg["webMonitor"].contains("patterns") && cfg["webMonitor"]["patterns"].is_array()) {
      next.webMonitor["patterns"] = cfg["webMonitor"]["patterns"];
    } else {
      next.webMonitor["patterns"] = nlohmann::json::array();
    }
  } else {
    next.webMonitor["enabled"] = true;
    next.webMonitor["patterns"] = nlohmann::json::array();
  }

  serverConfig_ = std::move(next);
  serverConfigSynced_ = true;
  const bool webRulesChanged =
      WebPatternsFromConfig(serverConfig_.webMonitor) != previousWebPatterns ||
      WebMonitorEnabled(serverConfig_.webMonitor) != previousWebEnabled;
  if (webRulesChanged) {
    // A rule that was just added/re-enabled must be able to alert immediately,
    // even if the same host produced an alert earlier in this process.
    webReportSeen_.clear();
  }
  nlohmann::json cache = nlohmann::json::object();
  cache["schedules"] = serverConfig_.schedules;
  cache["timezone"] = serverConfig_.timezone;
  cache["unlockDurationMinutes"] = serverConfig_.unlockDurationMinutes;
  cache["unlockPinLength"] = serverConfig_.unlockPinLength;
  state_.erase("offlineUnlock");
  if (serverConfig_.unlockEnabled && cfg.contains("offlineUnlock")) {
    state_["offlineUnlock"] = offline_unlock::Protect(cfg["offlineUnlock"]);
    if (!StateString("offlineUnlock").empty()) cache["offlineSalt"] = ju::String(cfg["offlineUnlock"], "salt", "");
  }
  cache["savedAt"] = NowMs();
  state_["lastScheduleCache"] = cache;
  SaveState();
  PushConfig();
  if (updateLock) UpdateLockState();
  // Apply new site rules immediately instead of waiting for the next tick.
  StartWebScan();
}

void AgentApp::ApplyServerLockState(const nlohmann::json& state, bool updateLock) {
  LockState next;
  next.locked = ju::Bool(state, "locked", false);
  const std::string source = ju::String(state, "source", "");
  next.source = source.empty() ? "none" : source;
  next.scheduleId = ju::ValueOrNull(state, "scheduleId");
  next.scheduleName = ju::ValueOrNull(state, "scheduleName");
  next.scheduleEnd = ju::ValueOrNull(state, "scheduleEnd");
  next.overrideState = ju::String(state, "override", "");
  next.overrideUntil = ju::String(state, "overrideUntil", "");
  next.nextChangeAt = ju::ValueOrNull(state, "nextChangeAt");
  next.nextLocked = (state.contains("nextLocked") && state["nextLocked"].is_boolean())
                        ? state["nextLocked"]
                        : nlohmann::json(nullptr);
  serverState_ = std::move(next);
  hasServerState_ = true;
  if (localUnlock_.present && localUnlock_.synced && serverState_.locked) ClearLocalUnlock();
  if (updateLock) UpdateLockState();
}

void AgentApp::HandleServerError(const std::string& code, const std::string& message) {
  Log::Info("server error " + code + ": " + message);
  // Devices register automatically now; stale credentials are resolved by the
  // server's welcome and the agent never needs key-based recovery. `disabled`
  // is the remaining device-level rejection that must stop reconnecting.
  if (code == "disabled") {
    if (connection_) connection_->fail(message.empty() ? "该设备已被管理员禁用" : message);
    return;
  }
  if (connection_) {
    connection_->fail(message.empty() ? (code.empty() ? "服务器错误" : code) : message);
  }
}

void AgentApp::HandleServerMessage(const nlohmann::json& msg) {
  if (!msg.is_object()) return;
  const std::string type = ju::String(msg, "type", "");
  if (type == "welcome") {
    HandleWelcome(msg);
  } else if (type == "config") {
    if (msg.contains("config") && msg["config"].is_object()) ApplyServerConfig(msg["config"], true);
  } else if (type == "lock") {
    if (msg.contains("state") && msg["state"].is_object()) ApplyServerLockState(msg["state"], true);
  } else if (type == "message") {
    HandleIncomingMessage(msg);
  } else if (type == "command") {
    HandleRemoteCommand(msg);
  } else if (type == "update") {
    HandleUpdateOffer(msg);
  } else if (type == "screen:start") {
    if (streamer_) streamer_->StartFromMessage(msg);
  } else if (type == "screen:stop") {
    if (streamer_) streamer_->Stop();
  } else if (type == "unlock:result") {
    HandleUnlockResult(msg);
  } else if (type == "unlock:verify:result") {
    HandleVerifyResult(msg);
  } else if (type == "action:authorize:result") {
    HandleActionResult(msg);
  } else if (type == "unlock:request:result") {
    HandleUnlockRequestResult(msg);
  } else if (type == "unlock:request:decision") {
    HandleUnlockRequestDecision(msg);
  } else if (type == "unlock:accident:result") {
    OnAccidentResult(msg);
  } else if (type == "error") {
    HandleServerError(ju::String(msg, "code", ""), ju::String(msg, "message", ""));
  } else if (type == "blocked") {
    const std::string reason = ju::String(msg, "reason", "");
    if (connection_) connection_->fail(reason.empty() ? "设备已被禁用" : reason);
  } else if (type == "ping") {
    // The server updates last_seen only for application-level messages. Answer
    // its ~6 s keepalive with a heartbeat so a healthy machine is not dropped
    // when the admin configured an offline timeout close to our 15 s heartbeat
    // interval.
    if (connection_ && IsConnectedNow()) {
      nlohmann::json heartbeat = nlohmann::json::object();
      heartbeat["type"] = "heartbeat";
      heartbeat["ts"] = NowMs();
      heartbeat["offlineSalt"] = StateString("offlineUnlock").empty() ? std::string() :
          ju::String(state_["lastScheduleCache"], "offlineSalt", "");
      connection_->send(heartbeat);
    }
  } else if (type == "timeout") {
    ReconnectConnection();
  } else {
    Log::Info("unhandled server message type: " + type);
  }
}

void AgentApp::HandleIncomingMessage(const nlohmann::json& msg) {
  nlohmann::json item = nlohmann::json::object();
  item["id"] = msg.contains("id") ? msg["id"] : nlohmann::json(nullptr);
  item["ts"] = msg.contains("ts") ? msg["ts"] : nlohmann::json(nullptr);
  item["title"] = ju::String(msg, "title", "");
  item["body"] = ju::String(msg, "body", "");
  std::string level = ju::String(msg, "level", "info");
  if (level.empty()) level = "info";
  item["level"] = level;
  item["receivedAt"] = NowMs();
  item["read"] = false;
  item["dismissed"] = false;

  bool duplicate = false;
  if (item["id"].is_number_integer()) {
    for (const auto& existing : messages_) {
      if (existing.is_object() && existing.contains("id") && existing["id"] == item["id"]) {
        duplicate = true;
        break;
      }
    }
  }
  if (!duplicate) {
    messages_.push_back(item);
    while (messages_.size() > 50) messages_.erase(messages_.begin());
    PersistMessages();
    PushMessages();
  }

  // Acknowledge even a duplicate: an earlier acknowledgement may have been
  // lost with the previous (poor) network connection.
  if (item["id"].is_number_integer() && connection_ && IsConnectedNow()) {
    nlohmann::json ack = nlohmann::json::object();
    ack["type"] = "message:ack";
    ack["ids"] = nlohmann::json::array({item["id"]});
    connection_->send(ack);
  }

  if (!duplicate && !lockState_.locked) {
    nlohmann::json popup = nlohmann::json::object();
    popup["id"] = item["id"];
    popup["ts"] = item["ts"];
    popup["title"] = item["title"];
    popup["body"] = item["body"];
    popup["level"] = item["level"];
    OpenMessagePopup(popup);
  }
}

void AgentApp::HandleUnlockRequestDecision(const nlohmann::json& msg) {
  if (!uiReady_) return;
  SendUiEvent("unlock-request:decision", msg);
}

void AgentApp::HandleRemoteCommand(const nlohmann::json& msg) {
  const std::string action = ju::String(msg, "action", "");
  if (action == "lock" || action == "unlock") {
    UpdateLockState();
    return;
  }
  if (action == "shutdown" || action == "restart") {
    if (uiReady_) SendUi(nlohmann::json{{"type", "power"}, {"action", action}});
    StartPowerTask(action == "restart", false, true, nlohmann::json(nullptr), 0, action);
    return;
  }
  if (action == "uninstall") {
    HandleRemoteUninstall(ju::String(msg, "token", ""));
  }
}

void AgentApp::HandleRemoteUninstall(const std::string& token) {
  if (quitting_ || remoteUninstallStarted_) return;
  remoteUninstallStarted_ = true;
  Log::Info("remote uninstall requested");

  std::string error;
  bool serviceUnavailable = false;
  const std::string deviceId = StateString("deviceId");
  const std::string deviceSecret = StateString("deviceSecret");
  if (!token.empty() && !deviceId.empty() && !deviceSecret.empty()) {
    if (SelfUninstall::RequestServiceUninstall(deviceId, deviceSecret, serverUrls_, token, error,
                                                serviceUnavailable)) {
      Log::Info("remote uninstall: service accepted");
      // The agent is about to disappear; restore the shell it removed for the
      // lock screen. The uninstaller may kill this process before Shutdown.
      SetTaskbarHidden(false, true);
      EnsureDesktopShell();
      RequestQuit(true);
      return;
    }
  } else if (token.empty()) {
    error = "missing_token";
  } else {
    error = "missing_device_credentials";
  }

  if (serviceUnavailable && !SelfUninstall::ServiceIsInstalled() &&
      SelfUninstall::CanWriteDirectory(paths_.installDir.wstring())) {
    if (SelfUninstall::SpawnUserCleanup(paths_.installDir.wstring(), error)) {
      Log::Info("remote uninstall: user cleanup helper started");
      SetTaskbarHidden(false, true);
      EnsureDesktopShell();
      RequestQuit(true);
      return;
    }
  } else if (serviceUnavailable && SelfUninstall::ServiceIsInstalled()) {
    error = "service_unavailable";
  } else if (serviceUnavailable) {
    error = "install_dir_not_writable";
  }

  remoteUninstallStarted_ = false;
  Log::Info("remote uninstall failed: " + error);
  if (connection_) {
    const std::string message =
        error == "missing_token" ? "卸载授权缺失"
        : error == "missing_device_credentials" ? "设备尚未注册，无法卸载"
        : error == "service_unavailable" ? "卸载服务未运行，请稍后重试"
        : error == "service_busy" ? "卸载服务繁忙，请稍后重试"
        : error == "service_open_failed" ? "无法连接卸载服务"
        : error == "service_write_failed" || error == "service_read_failed" ||
                  error == "service_bad_response"
          ? "卸载服务响应超时"
        : error == "install_dir_not_writable" ? "当前安装目录不可写，无法卸载"
        : error == "helper_copy_failed" ? "无法准备卸载程序"
        : error == "helper_start_failed" ? "无法启动卸载程序"
        : error == "invalid_token" || error == "service_rejected" ? "服务器拒绝了卸载授权"
        : error == "server_unreachable" ? "无法连接服务器校验卸载授权"
        : error == "bad_client" ? "卸载服务拒绝了调用方"
        : error == "bad_request" ? "卸载请求无效"
        : error == "uninstaller_missing" ? "客户端缺少卸载程序，请重新安装"
        : error == "uninstaller_start_failed" ? "无法启动卸载程序"
        : error == "cleanup_failed" ? "无法清理客户端文件"
        : "卸载失败：" + error;
    nlohmann::json ack = nlohmann::json::object();
    ack["type"] = "ack";
    ack["action"] = "uninstall";
    ack["ok"] = false;
    ack["error"] = message;
    connection_->send(ack);
  }
}

void AgentApp::ClearLocalUnlock() {
  if (accidentSyncing_) {
    KillTimer(hwnd_, TIMER_ACCIDENT_TIMEOUT);
    accidentSyncing_ = false;
    accidentRequestId_.clear();
  }
  if (accidentRetryTimerActive_) {
    KillTimer(hwnd_, TIMER_ACCIDENT_RETRY);
    accidentRetryTimerActive_ = false;
  }
  localUnlock_ = LocalUnlock{};
  if (state_.contains("localUnlock") && !state_["localUnlock"].is_null()) {
    state_["localUnlock"] = nullptr;
    SaveState();
  }
}

void AgentApp::PersistLocalUnlock() {
  nlohmann::json saved = nlohmann::json::object();
  saved["overrideUntil"] = localUnlock_.overrideUntil.empty() ? nlohmann::json(nullptr)
                                                              : nlohmann::json(localUnlock_.overrideUntil);
  saved["setAt"] = localUnlock_.setAt;
  saved["synced"] = localUnlock_.synced;
  state_["localUnlock"] = saved;
  SaveState();
}

bool AgentApp::LocalUnlockActive(int64_t now) const {
  if (!localUnlock_.present) return false;
  if (localUnlock_.overrideUntil.empty()) return true;
  int64_t until = 0;
  if (!ParseIsoMs(localUnlock_.overrideUntil, until)) return false;
  return until > now;
}

void AgentApp::PerformAccidentUnlock() {
  const int64_t now = NowMs();
  const std::string tz = serverConfig_.timezone.empty() ? "Asia/Shanghai" : serverConfig_.timezone;
  auto next = schedule::NextLockStart(serverConfig_.schedules, now, tz);
  localUnlock_.present = true;
  localUnlock_.overrideUntil = next ? IsoFromMs(next->at) : std::string();
  localUnlock_.setAt = IsoFromMs(now);
  localUnlock_.synced = false;
  PersistLocalUnlock();
  FlushAccidentUnlock();
  UpdateLockState();
}

void AgentApp::FlushAccidentUnlock() {
  if (!localUnlock_.present || localUnlock_.synced) return;
  if (!IsConnectedNow() || accidentSyncing_ || !connection_) return;
  const std::string requestId = NewUuid();
  accidentSyncing_ = true;
  accidentRequestId_ = requestId;
  SetTimer(hwnd_, TIMER_ACCIDENT_TIMEOUT, 8000, nullptr);
  nlohmann::json msg = nlohmann::json::object();
  msg["type"] = "unlock:accident";
  msg["requestId"] = requestId;
  if (!connection_->send(msg)) {
    KillTimer(hwnd_, TIMER_ACCIDENT_TIMEOUT);
    accidentSyncing_ = false;
    accidentRequestId_.clear();
  }
}

void AgentApp::OnAccidentTimeout() {
  KillTimer(hwnd_, TIMER_ACCIDENT_TIMEOUT);
  if (!accidentSyncing_) return;
  accidentSyncing_ = false;
  accidentRequestId_.clear();
  if (localUnlock_.present && !localUnlock_.synced) FlushAccidentUnlock();
}

void AgentApp::OnAccidentRetryTimer() {
  KillTimer(hwnd_, TIMER_ACCIDENT_RETRY);
  accidentRetryTimerActive_ = false;
  if (localUnlock_.present && !localUnlock_.synced) FlushAccidentUnlock();
}

void AgentApp::OnAccidentResult(const nlohmann::json& msg) {
  const std::string requestId = ju::String(msg, "requestId", "");
  const bool matched = accidentSyncing_ && !requestId.empty() && requestId == accidentRequestId_;
  if (matched) {
    KillTimer(hwnd_, TIMER_ACCIDENT_TIMEOUT);
    accidentSyncing_ = false;
    accidentRequestId_.clear();
  }
  const bool ok = ju::Bool(msg, "ok", false);
  if (ok && matched && localUnlock_.present) {
    localUnlock_.synced = true;
    PersistLocalUnlock();
  } else if (!ok && matched && localUnlock_.present && !localUnlock_.synced) {
    if (!accidentRetryTimerActive_) {
      accidentRetryTimerActive_ = true;
      SetTimer(hwnd_, TIMER_ACCIDENT_RETRY, 2000, nullptr);
    }
  }
}

AgentApp::LockState AgentApp::ComputeLockState(int64_t now) {
  const std::string tz = serverConfig_.timezone.empty() ? "Asia/Shanghai" : serverConfig_.timezone;
  auto fromLocal = [](const schedule::LocalState& l) {
    LockState s;
    s.locked = l.locked;
    s.source = l.source.empty() ? "none" : l.source;
    s.scheduleId = l.scheduleId;
    s.scheduleName = l.scheduleName;
    s.scheduleEnd = nullptr;
    if (l.overrideState.is_string()) s.overrideState = l.overrideState.get<std::string>();
    if (l.overrideUntil.is_string()) s.overrideUntil = l.overrideUntil.get<std::string>();
    s.nextChangeAt = l.nextChangeAt;
    s.nextLocked = l.nextLocked;
    return s;
  };

  const auto offlineUntil = ju::Number(state_, "offlinePasswordUntil", 0);
  if (!IsConnectedNow() && offlineUntil > now && offlineUntil <= now + 86400000) {
    return fromLocal(schedule::ComputeLocalState(serverConfig_.schedules, "unlock",
                                                 IsoFromMs(static_cast<int64_t>(offlineUntil)), now, tz));
  }
  if (LocalUnlockActive(now)) {
    return fromLocal(schedule::ComputeLocalState(serverConfig_.schedules, "unlock",
                                                 localUnlock_.overrideUntil, now, tz));
  }
  if (hasServerState_) {
    bool expired = false;
    int64_t until = 0;
    if (!serverState_.overrideUntil.empty() && ParseIsoMs(serverState_.overrideUntil, until) &&
        until <= now) {
      expired = true;
    }
    if (connState_ == Connection::State::Connected && !expired) return serverState_;
  }

  std::string overrideState;
  std::string overrideUntil;
  if (hasServerState_) {
    overrideState = serverState_.overrideState;
    overrideUntil = serverState_.overrideUntil;
  }
  auto local = schedule::ComputeLocalState(serverConfig_.schedules, overrideState, overrideUntil, now, tz);
  const bool localLockedByOverride =
      local.overrideState.is_string() && local.overrideState.get<std::string>() == "lock";
  if (!localLockedByOverride && connState_ != Connection::State::Connected) {
    double unlockedUntil = 0.0;
    auto it = state_.find("unlockedUntil");
    if (it != state_.end() && it->is_number()) unlockedUntil = it->get<double>();
    if (unlockedUntil > static_cast<double>(now)) {
      LockState s;
      s.locked = false;
      s.source = "manual";
      s.overrideState = "unlock";
      s.overrideUntil = IsoFromMs(static_cast<int64_t>(unlockedUntil));
      s.nextChangeAt = local.nextChangeAt;
      s.nextLocked = local.nextLocked;
      return s;
    }
  }
  return fromLocal(local);
}

void AgentApp::UpdateLockState() {
  if (quitting_) return;
  const LockState previous = lockState_;
  const bool hadPrevious = lockInitialized_;
  const int64_t now = NowMs();
  lockState_ = ComputeLockState(now);
  lockInitialized_ = true;

  const nlohmann::json pub = BuildLockJson();
  const bool changed = !lastPublicLockValid_ || pub != lastPublicLock_;
  const bool lockedChanged = hadPrevious ? (previous.locked != lockState_.locked) : lockState_.locked;
  lastPublicLock_ = pub;
  lastPublicLockValid_ = true;

  if (changed) {
    if (lockedChanged || !hadPrevious) {
      Log::Info(std::string("lock state -> ") + (lockState_.locked ? "locked" : "unlocked") + " (" +
                (lockState_.source.empty() ? "none" : lockState_.source) + ")");
    }
    if (uiReady_) {
      if (lockedChanged) PushInfo();
      SendUiEvent("lock", pub);
    }
    UpdateTrayStatus();
  }

  if (lockedChanged) {
    if (lockState_.locked) {
      OnBecameLocked();
    } else {
      OnBecameUnlocked();
    }
  } else if (lockState_.locked && !uiReady_) {
    pendingLockOpen_ = true;
    EvaluateUiNeeds();
  }

  ReportStateIfChanged();
  ScheduleNextLockTimer();
}

void AgentApp::ScheduleNextLockTimer() {
  if (quitting_ || hwnd_ == nullptr) return;
  if (lockState_.nextChangeAt.is_string()) {
    int64_t next = 0;
    if (ParseIsoMs(lockState_.nextChangeAt.get<std::string>(), next)) {
      int64_t delay = next - NowMs() + 40;
      if (delay < 250) delay = 250;
      if (delay > 60000) delay = 60000;
      SetTimer(hwnd_, TIMER_LOCK_NEXT, static_cast<UINT>(delay), nullptr);
      return;
    }
  }
  KillTimer(hwnd_, TIMER_LOCK_NEXT);
}

void AgentApp::ReportStateIfChanged() {
  const std::string reason = lockState_.source.empty() ? "none" : lockState_.source;
  if (lastReportedKnown_ && lastReportedLocked_ == lockState_.locked && lastReportedReason_ == reason) return;
  if (reportTimerActive_) return;
  reportTimerActive_ = true;
  SetTimer(hwnd_, TIMER_REPORT, 1500, nullptr);
}

void AgentApp::OnReportTimer() {
  KillTimer(hwnd_, TIMER_REPORT);
  reportTimerActive_ = false;
  if (IsConnectedNow() && connection_) {
    const std::string reason = lockState_.source.empty() ? "none" : lockState_.source;
    nlohmann::json report = nlohmann::json::object();
    report["type"] = "state";
    report["locked"] = lockState_.locked;
    report["reason"] = reason;
    if (connection_->send(report)) {
      lastReportedKnown_ = true;
      lastReportedLocked_ = lockState_.locked;
      lastReportedReason_ = reason;
      return;
    }
  }
  reportRetryTimerActive_ = true;
  SetTimer(hwnd_, TIMER_REPORT_RETRY, 5000, nullptr);
}

void AgentApp::OnReportRetryTimer() {
  KillTimer(hwnd_, TIMER_REPORT_RETRY);
  reportRetryTimerActive_ = false;
  if (!IsConnectedNow() || !connection_) return;
  const std::string reason = lockState_.source.empty() ? "none" : lockState_.source;
  nlohmann::json report = nlohmann::json::object();
  report["type"] = "state";
  report["locked"] = lockState_.locked;
  report["reason"] = reason;
  if (connection_->send(report)) {
    lastReportedKnown_ = true;
    lastReportedLocked_ = lockState_.locked;
    lastReportedReason_ = reason;
  }
}

void AgentApp::StartWebScan() {
  if (quitting_ || webScanRunning_.load()) return;
  const std::vector<std::string> patterns = WebPatternsFromConfig(serverConfig_.webMonitor);
  if (!WebMonitorEnabled(serverConfig_.webMonitor) || patterns.empty() || !IsConnectedNow()) {
    return;
  }
  const int64_t since = NowMs() - kWebHistoryLookbackMs;
  if (webScanRunning_.exchange(true)) return;
  const HWND target = hwnd_;
  try {
    std::thread([target, patterns, since]() {
      auto* result = new WebMonitor::ScanResult(WebMonitor::Scan(patterns, since));
      if (!PostMessageW(target, WM_APP_WEB_SCAN_RESULT, 0, reinterpret_cast<LPARAM>(result))) {
        delete result;
      }
    }).detach();
  } catch (...) {
    webScanRunning_.store(false);
  }
}

void AgentApp::OnWebScanResult(WebMonitor::ScanResult* result) {
  webScanRunning_.store(false);
  if (result == nullptr) return;
  if (!quitting_ && IsConnectedNow() && connection_ &&
      WebMonitorEnabled(serverConfig_.webMonitor)) {
    const std::vector<std::string> patterns = WebPatternsFromConfig(serverConfig_.webMonitor);
    if (!patterns.empty()) {
      const int64_t now = NowMs();
      for (auto it = webReportSeen_.begin(); it != webReportSeen_.end();) {
        if (now - it->second > 30 * 60 * 1000LL) {
          it = webReportSeen_.erase(it);
        } else {
          ++it;
        }
      }
      nlohmann::json items = nlohmann::json::array();
      for (const WebMonitor::Item& item : result->items) {
        if (items.size() >= 50) break;
        const std::string host = WebMonitor::NormalizeHost(item.host);
        if (host.empty()) continue;
        const std::string matched = WebMonitor::MatchHost(host, patterns);
        if (matched.empty()) continue;
        if (!webReportSeen_.emplace(host, now).second) continue;
        nlohmann::json entry = nlohmann::json::object();
        entry["host"] = host;
        entry["url"] = item.url;
        entry["title"] = item.title;
        entry["source"] = item.source;
        entry["pattern"] = matched;
        entry["ts"] = IsoFromMs(item.tsMs > 0 ? item.tsMs : now);
        items.push_back(std::move(entry));
      }
      if (!items.empty()) {
        connection_->send(nlohmann::json{{"type", "web:report"}, {"items", items}});
      }
    }
  }
  delete result;
}

void AgentApp::OnBecameLocked() {
  lockUiFallbackActive_ = false;
  lockUiCoverDeadlineTick_ = 0;
  SetTaskbarHidden(true);
  StartTaskbarGuard();
  CancelUiExitTimers();
  pendingMessages_.clear();
  pendingLockOpen_ = true;
  RequestOpenLock();
  // Remove the shell after the lock window has been requested so explorer's
  // exit never delays showing it. Re-enforced every second while locked: if
  // Windows or anything else restarts explorer, it is closed again before
  // touchscreen gestures can reach the desktop.
  StopDesktopShell();
  SetTimer(hwnd_, TIMER_SHELL_GUARD, 1000, nullptr);
  CheckLockUiCover();
}

void AgentApp::OnBecameUnlocked() {
  KillTimer(hwnd_, TIMER_SHELL_GUARD);
  StopTaskbarGuard();
  SetTaskbarHidden(false);
  lockUiFallbackActive_ = false;
  lockUiCoverDeadlineTick_ = 0;
  pendingLockOpen_ = false;
  if (uiReady_) {
    SendUi(nlohmann::json{{"type", "close"}, {"target", "lock"}});
    if (ShouldUiExitNow()) ArmUiExitGrace();
  }
  EnsureDesktopShell();
}

void AgentApp::StartPowerTask(bool restart, bool fromRpc, bool fromServer, const nlohmann::json& rpcId,
                              uint64_t uiGeneration, const std::string& action) {
  auto* task = new PowerTask();
  task->restart = restart;
  task->fromRpc = fromRpc;
  task->fromServer = fromServer;
  task->rpcId = rpcId;
  task->uiGeneration = uiGeneration;
  task->action = action;
  const HWND hwnd = hwnd_;
  std::thread([task, hwnd]() {
    const PowerResult result = RunShutdownCommand(task->restart);
    auto* message = new PowerResultMessage();
    message->task = *task;
    message->ok = result.ok;
    message->error = result.error;
    if (!PostMessageW(hwnd, WM_APP_POWER_RESULT, 0, reinterpret_cast<LPARAM>(message))) delete message;
    delete task;
  }).detach();
}

void AgentApp::OnPowerResultMessage(PowerResultMessage* message) {
  if (message == nullptr) return;
  const PowerTask& task = message->task;
  if (!message->ok) Log::Info("power command failed: " + task.action + " (" + message->error + ")");
  if (task.fromRpc) {
    if (uiReady_ && task.uiGeneration == uiGeneration_) {
      nlohmann::json result = nlohmann::json::object();
      result["ok"] = message->ok;
      if (!message->ok) result["error"] = message->error;
      SendRpcOk(task.rpcId, result);
    }
  }
  if (task.fromServer && !message->ok && connection_) {
    nlohmann::json ack = nlohmann::json::object();
    ack["type"] = "ack";
    ack["action"] = task.action;
    ack["ok"] = false;
    ack["error"] = message->error;
    connection_->send(ack);
  }
}

void AgentApp::OnTimer(UINT_PTR timerId) {
  switch (timerId) {
    case TIMER_LOCK_PERIODIC:
      if (tray_ && !tray_->IsAdded()) {
        if (tray_->Add()) UpdateTrayStatus();
      }
      if (lockState_.locked && !lockUiFallbackActive_) SetTaskbarHidden(true);
      UpdateHelloStore();
      UpdateLockState();
      EvaluateUiNeeds();
      CheckLockUiCover();
      break;
    case TIMER_LOCK_NEXT:
      UpdateLockState();
      break;
    case TIMER_REPORT:
      OnReportTimer();
      break;
    case TIMER_REPORT_RETRY:
      OnReportRetryTimer();
      break;
    case TIMER_ACCIDENT_TIMEOUT:
      OnAccidentTimeout();
      break;
    case TIMER_ACCIDENT_RETRY:
      OnAccidentRetryTimer();
      break;
    case TIMER_UNLOCK_TIMEOUT: {
      KillTimer(hwnd_, TIMER_UNLOCK_TIMEOUT);
      if (pendingUnlock_.active) {
        const PendingRpc pending = pendingUnlock_;
        pendingUnlock_ = PendingRpc{};
        if (uiReady_ && pending.uiGeneration == uiGeneration_) {
          SendUnlockRpcFailure(pending.rpcId, "服务器响应超时");
        }
      }
      break;
    }
    case TIMER_UNLOCK_REQUEST_TIMEOUT: {
      KillTimer(hwnd_, TIMER_UNLOCK_REQUEST_TIMEOUT);
      if (pendingUnlockRequest_.active) {
        const PendingRpc pending = pendingUnlockRequest_;
        pendingUnlockRequest_ = PendingRpc{};
        if (uiReady_ && pending.uiGeneration == uiGeneration_) {
          SendUnlockRpcFailure(pending.rpcId, "服务器响应超时，请重试");
        }
      }
      break;
    }
    case TIMER_VERIFY_TIMEOUT: {
      KillTimer(hwnd_, TIMER_VERIFY_TIMEOUT);
      if (pendingVerify_.active) {
        const PendingRpc pending = pendingVerify_;
        pendingVerify_ = PendingRpc{};
        if (uiReady_ && pending.uiGeneration == uiGeneration_) {
          SendUnlockRpcFailure(pending.rpcId, "服务器响应超时");
        }
      }
      break;
    }
    case TIMER_ACTION_TIMEOUT: {
      KillTimer(hwnd_, TIMER_ACTION_TIMEOUT);
      if (pendingAction_.active) {
        const PendingRpc pending = pendingAction_;
        pendingAction_ = PendingRpc{};
        if (uiReady_ && pending.uiGeneration == uiGeneration_) {
          SendUnlockRpcFailure(pending.rpcId, "服务器响应超时");
        }
      }
      break;
    }
    case TIMER_EXIT_AFTER_CONFIRM:
      // Give the pipe a moment to flush the affirmative RPC reply, then exit.
      KillTimer(hwnd_, TIMER_EXIT_AFTER_CONFIRM);
      RequestQuit(true);
      break;
    case TIMER_UI_WATCH:
      OnUiWatch();
      break;
    case TIMER_UI_EXIT_GRACE:
      OnUiExitGrace();
      break;
    case TIMER_UI_FORCE_KILL:
      OnUiForceKill();
      break;
    case TIMER_UI_DISCONNECT_GRACE:
      OnUiDisconnectGrace();
      break;
    case TIMER_NETWORK_RECONNECT:
      KillTimer(hwnd_, TIMER_NETWORK_RECONNECT);
      if (connState_ != Connection::State::Connected) {
        if (!serverUrls_.empty()) ReconnectConnection();
        // The interface set just changed, so it may now be on a different LAN
        // that filters broadcast; allow a local sweep this time.
        StartDiscovery(true);
      }
      break;
    case TIMER_DISCOVERY_RETRY:
      if (connState_ != Connection::State::Connected) StartDiscovery();
      break;
    case TIMER_WEB_SCAN:
      SetTimer(hwnd_, TIMER_WEB_SCAN, 10000, nullptr);
      StartWebScan();
      break;
    case TIMER_UPDATE_APPLY:
      if (update_.present) {
        if (!update_.downloaded && !updateDownloadInFlight_ &&
            (update_.retryAtMs == 0 || NowMs() >= static_cast<int64_t>(update_.retryAtMs))) {
          StartUpdateDownload();
        } else if (update_.downloaded) {
          MaybeApplyUpdate();
        }
      }
      break;
    case TIMER_SHELL_GUARD:
      if (quitting_ || !lockState_.locked || lockUiFallbackActive_) break;
      // Taskbar hidden? Explorer gone. If something restarted it (Winlogon,
      // a startup entry, a user gesture), close it again.
      StopDesktopShell();
      SetTaskbarHidden(true);
      break;
    default:
      break;
  }
}

void AgentApp::RequestQuit(bool allowWhileLocked) {
  if (quitting_ || shutdownDone_) return;
  if (lockState_.locked && !allowWhileLocked) return;
  quitting_ = true;
  Log::Info(allowWhileLocked ? "exit requested after lock-screen password confirmation"
                             : "tray exit requested");
  Shutdown(true);
}

void AgentApp::Shutdown(bool sendUiQuit) {
  if (shutdownDone_) return;
  shutdownDone_ = true;
  Log::Info("agent shutting down");
  if (sendUiQuit) {
    if (uiReady_ && pipe_) SendUi(nlohmann::json{{"type", "quit"}});
    if (uiProcess_ && uiProcess_->HasProcess()) {
      if (!uiProcess_->WaitForExit(1000)) uiProcess_->Terminate();
    } else if (uiReady_) {
      // A UI process we did not launch (e.g. a development client) still gets
      // time to read the quit line before its pipe disappears.
      Sleep(300);
    }
  }
  StopTaskbarGuard();
  if (hwnd_ != nullptr) KillTimer(hwnd_, TIMER_SHELL_GUARD);
  SetTaskbarHidden(false, true);
  EnsureDesktopShell();
  StopNetworkWatcher();
  StopDiscovery();
  if (hwnd_ != nullptr) {
    MSG pending;
    while (PeekMessageW(&pending, hwnd_, WM_APP_DISCOVERY_RESULT, WM_APP_DISCOVERY_RESULT, PM_REMOVE)) {
      delete reinterpret_cast<std::vector<Discovery::Server>*>(pending.lParam);
    }
  }
  if (pipe_) pipe_->Stop();
  if (streamer_) streamer_->Shutdown();
  if (connection_) connection_->shutdown();
  if (tray_) tray_->Remove();
  if (hwnd_ != nullptr && IsWindow(hwnd_)) DestroyWindow(hwnd_);
  hwnd_ = nullptr;
  Log::Info("agent shutdown complete");
}

LRESULT AgentApp::HandleMessage(UINT msg, WPARAM wParam, LPARAM lParam) {
  if (msg == WM_COPYDATA) {
    auto* cds = reinterpret_cast<COPYDATASTRUCT*>(lParam);
    if (cds != nullptr && cds->dwData == kCopyDataMagic && cds->lpData != nullptr &&
        cds->cbData >= sizeof(wchar_t)) {
      const size_t count = cds->cbData / sizeof(wchar_t);
      std::wstring text(static_cast<const wchar_t*>(cds->lpData), count);
      while (!text.empty() && text.back() == L'\0') text.pop_back();
      if (text == L"open-settings") {
        OpenSettings();
        return TRUE;
      }
    }
    return FALSE;
  }
  if (taskbarCreatedMessage_ != 0 && msg == taskbarCreatedMessage_) {
    if (tray_) {
      tray_->Add();
      UpdateTrayStatus();
    }
    if (lockState_.locked && !lockUiFallbackActive_) {
      // Explorer was restarted (TaskbarCreated is broadcast when it comes
      // back). Close it again immediately instead of waiting for the timer.
      SetTaskbarHidden(true);
      StopDesktopShell();
    }
    return 0;
  }
  if (msg == WM_APP_TRAY) {
    if (!quitting_ && tray_) tray_->OnCallback(wParam, lParam);
    return 0;
  }
  if (msg == WM_APP_CONN_STATE) {
    auto* message = reinterpret_cast<ConnStateMessage*>(lParam);
    if (message != nullptr) {
      if (!quitting_) ApplyConnectionState(message->state, message->error, false);
      delete message;
    }
    return 0;
  }
  if (msg == WM_APP_SERVER_MESSAGE) {
    auto* text = reinterpret_cast<std::string*>(lParam);
    if (text != nullptr) {
      if (!quitting_) {
        try {
          const nlohmann::json parsed = nlohmann::json::parse(*text);
          if (parsed.is_object()) HandleServerMessage(parsed);
        } catch (...) {
        }
      }
      delete text;
    }
    return 0;
  }
  if (msg == WM_APP_UI_CONNECTED) {
    if (!quitting_) OnUiPipeConnected(static_cast<DWORD>(lParam));
    return 0;
  }
  if (msg == WM_APP_UI_DISCONNECTED) {
    if (!quitting_) OnUiPipeDisconnected();
    return 0;
  }
  if (msg == WM_APP_UI_MESSAGE) {
    auto* text = reinterpret_cast<std::string*>(lParam);
    if (text != nullptr) {
      if (!quitting_) HandleUiMessage(*text);
      delete text;
    }
    return 0;
  }
  if (msg == WM_APP_POWER_RESULT) {
    auto* message = reinterpret_cast<PowerResultMessage*>(lParam);
    if (message != nullptr) {
      if (!quitting_) OnPowerResultMessage(message);
      delete message;
    }
    return 0;
  }
  if (msg == WM_APP_DISCOVERY_RESULT) {
    auto* servers = reinterpret_cast<std::vector<Discovery::Server>*>(lParam);
    if (!quitting_) OnDiscoveryResult(servers);
    else delete servers;
    return 0;
  }
  if (msg == WM_APP_WEB_SCAN_RESULT) {
    auto* result = reinterpret_cast<WebMonitor::ScanResult*>(lParam);
    OnWebScanResult(result);
    return 0;
  }
  if (msg == WM_APP_UPDATE_DOWNLOAD_RESULT) {
    auto* result = reinterpret_cast<UpdateDownloadResult*>(lParam);
    if (!quitting_) OnUpdateDownloadResult(result);
    else delete result;
    return 0;
  }
  if (msg == WM_APP_NETWORK_CHANGED) {
    if (!quitting_ && hwnd_ != nullptr) {
      // Keep the hello snapshot current so the next connection reports the
      // new adapter addresses. While connected, push the list immediately so
      // the server does not have to wait for a reconnect to learn about it.
      UpdateHelloStore();
      if (IsConnectedNow() && connection_) {
        nlohmann::json update = nlohmann::json::object();
        update["type"] = "ips";
        update["ips"] = LocalIPv4Addresses();
        connection_->send(update);
      }
      // Network interfaces can come up while the reconnect backoff is sleeping.
      // Coalesce the burst of NotifyIpInterfaceChange callbacks, then retry now.
      if (connState_ != Connection::State::Connected) {
        KillTimer(hwnd_, TIMER_NETWORK_RECONNECT);
        SetTimer(hwnd_, TIMER_NETWORK_RECONNECT, 200, nullptr);
      }
    }
    return 0;
  }
  if (msg == WM_TIMER) {
    if (!quitting_) OnTimer(static_cast<UINT_PTR>(wParam));
    return 0;
  }
  if (msg == WM_CLOSE) {
    RequestQuit();
    return 0;
  }
  if (msg == WM_QUERYENDSESSION) {
    return TRUE;
  }
  if (msg == WM_ENDSESSION) {
    if (wParam != 0 && !shutdownDone_) {
      quitting_ = true;
      Shutdown(true);
    }
    return 0;
  }
  if (msg == WM_DESTROY) {
    PostQuitMessage(0);
    return 0;
  }
  return DefWindowProcW(hwnd_, msg, wParam, lParam);
}
