#include "connection.h"

#include "log.h"
#include "util.h"

#include <windows.h>
#include <winhttp.h>

#include <algorithm>
#include <atomic>
#include <chrono>
#include <cmath>
#include <condition_variable>
#include <cstdio>
#include <deque>
#include <memory>
#include <thread>
#include <vector>

namespace {

constexpr int kHeartbeatMs = 15000;
constexpr int kDeadAfterMs = 45000;
constexpr size_t kMaxMessageBytes = 8 * 1024 * 1024;
constexpr int kRetryBaseMs = 800;
constexpr int kRetryMaxMs = 15000;

struct Endpoint {
  bool valid = false;
  bool secure = false;
  std::wstring host;
  INTERNET_PORT port = 0;
  std::string error;
};

Endpoint ParseEndpoint(const std::string& serverUrl) {
  Endpoint ep;
  std::string s = TrimAscii(serverUrl);
  if (s.empty()) {
    ep.error = "服务器地址无效";
    return ep;
  }
  std::string url;
  bool secure = false;
  if (StartsWithNoCase(s, "https://")) {
    url = s;
    secure = true;
  } else if (StartsWithNoCase(s, "http://")) {
    url = s;
  } else if (StartsWithNoCase(s, "wss://")) {
    url = "https://" + s.substr(6);
    secure = true;
  } else if (StartsWithNoCase(s, "ws://")) {
    url = "http://" + s.substr(5);
  } else {
    ep.error = "服务器地址无效";
    return ep;
  }
  std::wstring wurl = Utf8ToWide(url);
  if (wurl.empty()) {
    ep.error = "服务器地址无效";
    return ep;
  }
  wchar_t scheme[32] = {0};
  wchar_t host[512] = {0};
  wchar_t user[256] = {0};
  wchar_t password[256] = {0};
  wchar_t path[2048] = {0};
  wchar_t extra[1024] = {0};
  URL_COMPONENTS uc{};
  uc.dwStructSize = sizeof(uc);
  uc.lpszScheme = scheme;
  uc.dwSchemeLength = _countof(scheme);
  uc.lpszHostName = host;
  uc.dwHostNameLength = _countof(host);
  uc.lpszUserName = user;
  uc.dwUserNameLength = _countof(user);
  uc.lpszPassword = password;
  uc.dwPasswordLength = _countof(password);
  uc.lpszUrlPath = path;
  uc.dwUrlPathLength = _countof(path);
  uc.lpszExtraInfo = extra;
  uc.dwExtraInfoLength = _countof(extra);
  if (!WinHttpCrackUrl(wurl.c_str(), static_cast<DWORD>(wurl.size()), 0, &uc) || host[0] == 0) {
    ep.error = "服务器地址无效";
    return ep;
  }
  if (uc.nScheme != INTERNET_SCHEME_HTTP && uc.nScheme != INTERNET_SCHEME_HTTPS) {
    ep.error = "服务器地址无效";
    return ep;
  }
  if (uc.nScheme == INTERNET_SCHEME_HTTPS) secure = true;
  ep.host = host;
  ep.port = uc.nPort;
  if (ep.port == 0) {
    ep.port = secure ? INTERNET_DEFAULT_HTTPS_PORT : INTERNET_DEFAULT_HTTP_PORT;
  }
  ep.secure = secure;
  ep.valid = true;
  return ep;
}

}  // namespace

void HelloStore::Set(std::string json) {
  std::lock_guard<std::mutex> lock(mutex_);
  json_ = std::move(json);
}

std::string HelloStore::Get() const {
  std::lock_guard<std::mutex> lock(mutex_);
  return json_;
}

struct Connection::Impl {
  struct Session {
    HINTERNET hSession = nullptr;
    HINTERNET hConnect = nullptr;
    HINTERNET hWebSocket = nullptr;
    std::mutex sendMutex;
    std::atomic<bool> alive{true};
    std::atomic<bool> ioError{false};
    std::atomic<bool> abortIssued{false};
    std::atomic<int64_t> lastMessageAtMs{0};
    std::atomic<int64_t> lastHeartbeatAtMs{0};
  };

  struct OutItem {
    std::shared_ptr<Session> session;
    std::string data;
  };

  // Ordered addresses of the same server. Connection attempts cycle through
  // them without waiting for the retry backoff between addresses; the backoff
  // only starts after every address has failed once.
  std::vector<std::string> serverUrls;
  size_t nextUrlIndex = 0;
  std::string activeUrl;
  std::shared_ptr<HelloStore> hello;
  StateCallback onState;
  MessageCallback onMessage;

  std::mutex mutex;
  std::condition_variable cv;
  std::condition_variable monitorCv;
  bool monitorWake = false;
  bool running = false;
  bool shutdown = false;
  bool reconnect = false;
  int retry = 0;
  State state = State::Disconnected;
  std::string lastError;
  std::shared_ptr<Session> current;

  std::mutex queueMutex;
  std::condition_variable queueCv;
  std::deque<OutItem> queue;
  bool senderShutdown = false;

  std::thread worker;
  std::thread sender;
  std::thread monitor;

  Impl(std::vector<std::string> urls, std::shared_ptr<HelloStore> helloStore, StateCallback stateCb,
       MessageCallback messageCb)
      : serverUrls(std::move(urls)), hello(std::move(helloStore)), onState(std::move(stateCb)),
        onMessage(std::move(messageCb)) {
    worker = std::thread([this] { WorkerMain(); });
    sender = std::thread([this] { SenderMain(); });
    monitor = std::thread([this] { MonitorMain(); });
  }

  // Callers hold `mutex`. Callbacks are deliberately invoked while holding it
  // so state notifications are ordered exactly like the state transitions.
  // The agent's callbacks only post a window message and never re-enter.
  void NotifyStateLocked(State next) {
    if (!onState) return;
    try {
      onState(next, lastError);
    } catch (...) {
    }
  }

  // ---------------------------------------------------------- state helpers
  bool IsShutdown() {
    std::lock_guard<std::mutex> lock(mutex);
    return shutdown;
  }

  bool WaitRunnable() {
    std::unique_lock<std::mutex> lock(mutex);
    cv.wait(lock, [this] { return shutdown || running; });
    if (shutdown) return false;
    if (reconnect) {
      reconnect = false;
      retry = 0;
      nextUrlIndex = 0;
      activeUrl.clear();
    }
    return true;
  }

  bool EnterConnecting() {
    std::lock_guard<std::mutex> lock(mutex);
    if (shutdown || !running) return false;
    if (state != State::Connecting) {
      state = State::Connecting;
      NotifyStateLocked(State::Connecting);
    }
    return true;
  }

  bool WaitRetry() {
    std::unique_lock<std::mutex> lock(mutex);
    if (shutdown) return false;
    if (reconnect) {
      reconnect = false;
      retry = 0;
      nextUrlIndex = 0;
      activeUrl.clear();
      return true;
    }
    if (!running) return true;  // the outer loop waits for start/reconnect
    double delay = static_cast<double>(kRetryBaseMs) *
                   std::pow(1.6, static_cast<double>(std::min(retry, 60)));
    if (retry < 1000) ++retry;
    int waitMs = static_cast<int>(std::min(static_cast<double>(kRetryMaxMs), delay));
    cv.wait_for(lock, std::chrono::milliseconds(waitMs),
                [this] { return shutdown || !running || reconnect; });
    if (shutdown) return false;
    if (reconnect) {
      reconnect = false;
      retry = 0;
      nextUrlIndex = 0;
      activeUrl.clear();
    }
    return true;
  }

  std::string AttemptUrl() {
    std::lock_guard<std::mutex> lock(mutex);
    if (serverUrls.empty()) return std::string();
    if (nextUrlIndex >= serverUrls.size()) nextUrlIndex = 0;
    return serverUrls[nextUrlIndex];
  }

  // Returns true once every configured address has been tried in this cycle.
  bool AdvanceAfterFailure() {
    std::lock_guard<std::mutex> lock(mutex);
    activeUrl.clear();
    if (serverUrls.empty()) return true;
    nextUrlIndex = (nextUrlIndex + 1) % serverUrls.size();
    return nextUrlIndex == 0;
  }

  std::string CurrentUrlLocked() const {
    if (!activeUrl.empty()) return activeUrl;
    if (serverUrls.empty()) return std::string();
    const size_t index = nextUrlIndex < serverUrls.size() ? nextUrlIndex : 0;
    return serverUrls[index];
  }

  std::string GetCurrentUrl() {
    std::lock_guard<std::mutex> lock(mutex);
    return CurrentUrlLocked();
  }

  void PublishAttemptFailure(const std::string& error) {
    std::lock_guard<std::mutex> lock(mutex);
    if (shutdown || !running || reconnect) return;
    if (state != State::Disconnected) {
      state = State::Disconnected;
      lastError = error;
      NotifyStateLocked(State::Disconnected);
    } else {
      lastError = error;
    }
  }

  // -------------------------------------------------------------- public ops
  void Start() {
    {
      std::lock_guard<std::mutex> lock(mutex);
      running = true;
      reconnect = true;
      retry = 0;
      nextUrlIndex = 0;
      activeUrl.clear();
      monitorWake = true;
    }
    cv.notify_all();
    monitorCv.notify_all();
  }

  void ReconnectNow() {
    {
      std::lock_guard<std::mutex> lock(mutex);
      running = true;
      reconnect = true;
      retry = 0;
      nextUrlIndex = 0;
      activeUrl.clear();
      monitorWake = true;
    }
    cv.notify_all();
    monitorCv.notify_all();
  }

  void StopInternal(const std::string& error, bool overwriteError, bool force) {
    {
      std::lock_guard<std::mutex> lock(mutex);
      running = false;
      reconnect = false;
      activeUrl.clear();
      monitorWake = true;
      if (overwriteError) lastError = error;
      if (state != State::Disconnected || force) {
        state = State::Disconnected;
        NotifyStateLocked(State::Disconnected);
      }
    }
    cv.notify_all();
    monitorCv.notify_all();
  }

  void Stop() { StopInternal("", false, false); }
  void Fail(const std::string& error) { StopInternal(error, true, true); }

  bool Send(const nlohmann::json& message) {
    std::shared_ptr<Session> session;
    {
      std::lock_guard<std::mutex> lock(mutex);
      if (shutdown || state != State::Connected) return false;
      session = current;
    }
    if (!session || !session->alive.load()) return false;
    std::string data;
    try {
      data = message.dump(-1, ' ', false);
    } catch (...) {
      return false;
    }
    return Enqueue(session, std::move(data));
  }

  State GetState() {
    std::lock_guard<std::mutex> lock(mutex);
    return state;
  }

  std::string GetLastError() {
    std::lock_guard<std::mutex> lock(mutex);
    return lastError;
  }

  void Shutdown() {
    {
      std::lock_guard<std::mutex> lock(mutex);
      shutdown = true;
      running = false;
      reconnect = false;
      monitorWake = true;
    }
    cv.notify_all();
    monitorCv.notify_all();
    {
      std::lock_guard<std::mutex> lock(queueMutex);
      senderShutdown = true;
      queue.clear();
    }
    queueCv.notify_all();
    if (monitor.joinable()) monitor.join();
    if (worker.joinable()) worker.join();
    if (sender.joinable()) sender.join();
  }

  // -------------------------------------------------------------- outbound
  bool Enqueue(const std::shared_ptr<Session>& session, std::string data) {
    {
      std::lock_guard<std::mutex> lock(queueMutex);
      if (senderShutdown) return false;
      queue.push_back(OutItem{session, std::move(data)});
    }
    queueCv.notify_one();
    return true;
  }

  void SenderMain() {
    try {
      for (;;) {
        OutItem item;
        {
          std::unique_lock<std::mutex> lock(queueMutex);
          queueCv.wait(lock, [this] { return senderShutdown || !queue.empty(); });
          if (senderShutdown) break;
          item = std::move(queue.front());
          queue.pop_front();
        }
        std::lock_guard<std::mutex> sendLock(item.session->sendMutex);
        if (!item.session->alive.load() || item.session->hWebSocket == nullptr) continue;
        DWORD rc = WinHttpWebSocketSend(item.session->hWebSocket,
                                        WINHTTP_WEB_SOCKET_UTF8_MESSAGE_BUFFER_TYPE,
                                        item.data.data(), static_cast<DWORD>(item.data.size()));
        if (rc != ERROR_SUCCESS) item.session->ioError.store(true);
      }
    } catch (const std::exception& e) {
      Log::Info(std::string("connection sender exception: ") + e.what());
    }
  }

  // Cancels a blocking WinHttpWebSocketReceive by starting a close handshake.
  // Only the monitor thread calls this; the actual WinHttpCloseHandle stays on
  // the worker thread, serialized by sendMutex, so the handle can never be
  // freed while another thread is using it.
  void AbortReceive(const std::shared_ptr<Session>& session) {
    if (!session) return;
    if (session->abortIssued.exchange(true)) return;
    session->ioError.store(true);
    std::lock_guard<std::mutex> lock(session->sendMutex);
    if (!session->alive.load() || session->hWebSocket == nullptr) return;
    WinHttpWebSocketClose(session->hWebSocket, WINHTTP_WEB_SOCKET_SUCCESS_CLOSE_STATUS, nullptr, 0);
  }

  // Periodic heartbeat and dead-link watchdog. It exists because the blocking
  // WinHTTP WebSocket receive does not honor a short WinHttpSetTimeouts receive
  // timeout after an upgrade, so the receive thread cannot wake itself.
  void MonitorMain() {
    try {
      for (;;) {
        std::shared_ptr<Session> session;
        bool shuttingDown = false;
        bool abort = false;
        bool heartbeat = false;
        {
          std::unique_lock<std::mutex> lock(mutex);
          monitorCv.wait_for(lock, std::chrono::milliseconds(500),
                             [this] { return shutdown || monitorWake; });
          monitorWake = false;
          session = current;
          if (shutdown) {
            shuttingDown = true;
          } else if (session && (!running || reconnect)) {
            abort = true;
          } else if (session && state == State::Connected) {
            if (session->ioError.load()) {
              abort = true;
            } else {
              const int64_t now = NowMs();
              const int64_t last = session->lastMessageAtMs.load();
              if (last != 0 && now - last > kDeadAfterMs) {
                abort = true;
              } else if (now - session->lastHeartbeatAtMs.load() >= kHeartbeatMs) {
                heartbeat = true;
              }
            }
          }
        }
        if (shuttingDown) {
          if (session) AbortReceive(session);
          break;
        }
        if (session) {
          if (abort) {
            AbortReceive(session);
          } else if (heartbeat) {
            const int64_t ts = NowMs();
            session->lastHeartbeatAtMs.store(ts);
            char hb[96];
            std::snprintf(hb, sizeof(hb), "{\"type\":\"heartbeat\",\"ts\":%lld}",
                          static_cast<long long>(ts));
            Enqueue(session, std::string(hb));
          }
        }
      }
    } catch (const std::exception& e) {
      Log::Info(std::string("connection monitor exception: ") + e.what());
    }
  }

  // --------------------------------------------------------------- handshake
  static void CloseSession(const std::shared_ptr<Session>& session) {
    if (!session) return;
    std::lock_guard<std::mutex> lock(session->sendMutex);
    session->alive.store(false);
    if (session->hWebSocket != nullptr) {
      WinHttpCloseHandle(session->hWebSocket);
      session->hWebSocket = nullptr;
    }
    if (session->hConnect != nullptr) {
      WinHttpCloseHandle(session->hConnect);
      session->hConnect = nullptr;
    }
    if (session->hSession != nullptr) {
      WinHttpCloseHandle(session->hSession);
      session->hSession = nullptr;
    }
  }

  std::shared_ptr<Session> ConnectAndHello(const std::string& url, std::string& error) {
    error = "连接错误";
    const std::string helloText = hello ? hello->Get() : std::string();
    if (helloText.empty()) {
      error = "客户端凭证未就绪";
      return nullptr;
    }
    Endpoint ep = ParseEndpoint(url);
    if (!ep.valid) {
      error = ep.error.empty() ? "服务器地址无效" : ep.error;
      return nullptr;
    }

    HINTERNET hSession = WinHttpOpen(L"iLockAgent/0.1.0", WINHTTP_ACCESS_TYPE_NO_PROXY,
                                     WINHTTP_NO_PROXY_NAME, WINHTTP_NO_PROXY_BYPASS, 0);
    if (hSession == nullptr) return nullptr;
    WinHttpSetTimeouts(hSession, 5000, 5000, 5000, 10000);
    HINTERNET hConnect = WinHttpConnect(hSession, ep.host.c_str(), ep.port, 0);
    if (hConnect == nullptr) {
      WinHttpCloseHandle(hSession);
      return nullptr;
    }
    HINTERNET hRequest = WinHttpOpenRequest(hConnect, L"GET", L"/ws/client", nullptr,
                                            WINHTTP_NO_REFERER, WINHTTP_DEFAULT_ACCEPT_TYPES,
                                            ep.secure ? WINHTTP_FLAG_SECURE : 0);
    if (hRequest == nullptr) {
      WinHttpCloseHandle(hConnect);
      WinHttpCloseHandle(hSession);
      return nullptr;
    }
    auto cleanupRequest = [&]() {
      if (hRequest != nullptr) {
        WinHttpCloseHandle(hRequest);
        hRequest = nullptr;
      }
      if (hConnect != nullptr) {
        WinHttpCloseHandle(hConnect);
        hConnect = nullptr;
      }
      if (hSession != nullptr) {
        WinHttpCloseHandle(hSession);
        hSession = nullptr;
      }
    };

    if (!WinHttpSetOption(hRequest, WINHTTP_OPTION_UPGRADE_TO_WEB_SOCKET, nullptr, 0)) {
      cleanupRequest();
      return nullptr;
    }
    DWORD closeTimeout = 1000;
    WinHttpSetOption(hRequest, WINHTTP_OPTION_WEB_SOCKET_CLOSE_TIMEOUT, &closeTimeout,
                     sizeof(closeTimeout));
    if (!WinHttpSendRequest(hRequest, WINHTTP_NO_ADDITIONAL_HEADERS, 0, WINHTTP_NO_REQUEST_DATA, 0, 0, 0) ||
        !WinHttpReceiveResponse(hRequest, nullptr)) {
      cleanupRequest();
      return nullptr;
    }
    DWORD status = 0;
    DWORD statusSize = sizeof(status);
    if (!WinHttpQueryHeaders(hRequest, WINHTTP_QUERY_STATUS_CODE | WINHTTP_QUERY_FLAG_NUMBER,
                             WINHTTP_HEADER_NAME_BY_INDEX, &status, &statusSize,
                             WINHTTP_NO_HEADER_INDEX) ||
        status != 101) {
      cleanupRequest();
      return nullptr;
    }
    HINTERNET hWebSocket = WinHttpWebSocketCompleteUpgrade(hRequest, 0);
    if (hWebSocket == nullptr) {
      cleanupRequest();
      return nullptr;
    }
    // The request handle is no longer needed once the upgrade is complete.
    WinHttpCloseHandle(hRequest);
    hRequest = nullptr;

    // Try the WebSocket-specific option as well (some Windows builds accept it
    // only on the upgraded handle). The receive timeout set here is best-effort;
    // the monitor thread provides the actual heartbeat/dead-link wakeups.
    WinHttpSetOption(hWebSocket, WINHTTP_OPTION_WEB_SOCKET_CLOSE_TIMEOUT, &closeTimeout,
                     sizeof(closeTimeout));
    WinHttpSetTimeouts(hSession, 5000, 5000, 5000, 1000);

    auto session = std::make_shared<Session>();
    session->hSession = hSession;
    session->hConnect = hConnect;
    session->hWebSocket = hWebSocket;
    const int64_t created = NowMs();
    session->lastMessageAtMs.store(created);
    session->lastHeartbeatAtMs.store(created);
    hSession = nullptr;
    hConnect = nullptr;

    DWORD rc = WinHttpWebSocketSend(hWebSocket, WINHTTP_WEB_SOCKET_UTF8_MESSAGE_BUFFER_TYPE,
                                    const_cast<char*>(helloText.data()),
                                    static_cast<DWORD>(helloText.size()));
    if (rc != ERROR_SUCCESS) {
      CloseSession(session);
      return nullptr;
    }
    return session;
  }

  // ---------------------------------------------------------------- receive
  void ReceiveLoop(const std::shared_ptr<Session>& session) {
    std::string message;
    bool discard = false;
    std::vector<char> buffer(64 * 1024);

    while (true) {
      {
        std::lock_guard<std::mutex> lock(mutex);
        if (shutdown || !running || reconnect) break;
      }
      if (session->ioError.load()) break;

      DWORD bytes = 0;
      WINHTTP_WEB_SOCKET_BUFFER_TYPE type = WINHTTP_WEB_SOCKET_UTF8_MESSAGE_BUFFER_TYPE;
      DWORD rc = WinHttpWebSocketReceive(session->hWebSocket, buffer.data(),
                                         static_cast<DWORD>(buffer.size()), &bytes, &type);
      if (rc == ERROR_SUCCESS) {
        session->lastMessageAtMs.store(NowMs());
        if (type == WINHTTP_WEB_SOCKET_CLOSE_BUFFER_TYPE) break;
        const bool isUtf8Fragment = type == WINHTTP_WEB_SOCKET_UTF8_FRAGMENT_BUFFER_TYPE;
        const bool isUtf8Message = type == WINHTTP_WEB_SOCKET_UTF8_MESSAGE_BUFFER_TYPE;
        const bool final = isUtf8Fragment || isUtf8Message ||
                           type == WINHTTP_WEB_SOCKET_BINARY_FRAGMENT_BUFFER_TYPE ||
                           type == WINHTTP_WEB_SOCKET_BINARY_MESSAGE_BUFFER_TYPE;
        if (isUtf8Fragment || isUtf8Message) {
          if (!discard) {
            if (message.size() + bytes > kMaxMessageBytes) {
              discard = true;
              message.clear();
            } else if (bytes > 0) {
              message.append(buffer.data(), bytes);
            }
          }
          if (isUtf8Message) {
            if (!discard && onMessage) {
              try {
                onMessage(message);
              } catch (...) {
                // A consumer callback must never take down the receive thread.
              }
            }
            message.clear();
            discard = false;
          }
        } else if (final) {
          // Binary messages are not part of the JSON protocol; drop them.
          message.clear();
          discard = false;
        }
      } else if (rc == ERROR_WINHTTP_TIMEOUT) {
        // If a receive timeout is honoured on this Windows build, it simply
        // gives the loop another chance to observe flags/ioError.
      } else {
        break;
      }
    }
  }

  // --------------------------------------------------------------- main loop
  void WorkerMain() {
    try {
      for (;;) {
        if (!WaitRunnable()) break;
        if (!EnterConnecting()) {
          if (IsShutdown()) break;
          continue;
        }

        std::string error;
        const std::string attemptUrl = AttemptUrl();
        std::shared_ptr<Session> session = ConnectAndHello(attemptUrl, error);
        if (!session) {
          bool stop = false, retryNow = false, shut = false;
          {
            std::lock_guard<std::mutex> lock(mutex);
            shut = shutdown;
            if (shutdown || !running) {
              stop = true;
            } else if (reconnect) {
              reconnect = false;
              retry = 0;
              nextUrlIndex = 0;
              activeUrl.clear();
              retryNow = true;
            }
          }
          if (shut) break;
          if (stop) continue;
          if (retryNow) continue;
          // Try the remaining addresses immediately; only start the retry
          // backoff after every address has failed once.
          if (!AdvanceAfterFailure()) continue;
          PublishAttemptFailure(error);
          if (!WaitRetry()) break;
          continue;
        }

        bool abort = false, reconnectAbort = false, shut = false;
        {
          std::lock_guard<std::mutex> lock(mutex);
          if (shutdown) {
            abort = true;
            shut = true;
          } else if (!running) {
            abort = true;
          } else if (reconnect) {
            reconnect = false;
            retry = 0;
            nextUrlIndex = 0;
            activeUrl.clear();
            abort = true;
            reconnectAbort = true;
          } else {
            current = session;
            retry = 0;
            activeUrl = attemptUrl;
            nextUrlIndex = 0;
            const bool notify = state != State::Connected;
            state = State::Connected;
            lastError.clear();
            if (notify) NotifyStateLocked(State::Connected);
          }
        }
        if (abort) {
          CloseSession(session);
          if (shut) break;
          if (reconnectAbort) continue;
          continue;
        }

        ReceiveLoop(session);

        bool stopped = false, reconnectAfter = false, normalFailure = false;
        {
          std::lock_guard<std::mutex> lock(mutex);
          if (current == session) current.reset();
          activeUrl.clear();
          nextUrlIndex = 0;
          if (shutdown || !running) {
            stopped = true;
          } else if (reconnect) {
            reconnect = false;
            retry = 0;
            reconnectAfter = true;
          } else {
            normalFailure = true;
            state = State::Disconnected;
            lastError = "连接错误";
            NotifyStateLocked(State::Disconnected);
          }
        }
        CloseSession(session);
        if (stopped) {
          if (IsShutdown()) break;
          continue;
        }
        if (reconnectAfter) continue;
        if (normalFailure) {
          if (!WaitRetry()) break;
          continue;
        }
      }
    } catch (const std::exception& e) {
      Log::Info(std::string("connection worker exception: ") + e.what());
    }
  }
};

Connection::Connection(std::vector<std::string> serverUrls, std::shared_ptr<HelloStore> hello,
                       StateCallback onState, MessageCallback onMessage)
    : impl_(std::make_unique<Impl>(std::move(serverUrls), std::move(hello), std::move(onState),
                                   std::move(onMessage))) {}

Connection::~Connection() {
  if (impl_) impl_->Shutdown();
}

void Connection::start() { impl_->Start(); }
void Connection::reconnectNow() { impl_->ReconnectNow(); }
void Connection::stop() { impl_->Stop(); }
void Connection::fail(const std::string& error) { impl_->Fail(error); }
bool Connection::send(const nlohmann::json& message) { return impl_->Send(message); }
Connection::State Connection::state() const { return impl_->GetState(); }
std::string Connection::lastError() const { return impl_->GetLastError(); }
std::string Connection::currentUrl() const { return impl_->GetCurrentUrl(); }
void Connection::shutdown() { impl_->Shutdown(); }
