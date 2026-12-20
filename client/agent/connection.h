#pragma once
#include <functional>
#include <memory>
#include <mutex>
#include <string>
#include <vector>
#include <nlohmann/json.hpp>

// Thread-safe holder for the hello JSON that the server connection sends.
// The agent rebuilds it whenever device credentials change.
class HelloStore {
 public:
  void Set(std::string json);
  std::string Get() const;

 private:
  mutable std::mutex mutex_;
  std::string json_;
};

// WinHTTP WebSocket client. Mirrors the handshake, heartbeat, reconnect and
// dead-link rules of the old Electron connection.js.
class Connection {
 public:
  enum class State { Disconnected, Connecting, Connected };
  using StateCallback = std::function<void(State, const std::string&)>;
  using MessageCallback = std::function<void(const std::string&)>;

  Connection(std::vector<std::string> serverUrls, std::shared_ptr<HelloStore> hello,
             StateCallback onState, MessageCallback onMessage);
  ~Connection();
  Connection(const Connection&) = delete;
  Connection& operator=(const Connection&) = delete;

  void start();
  void reconnectNow();
  // Stops reconnecting. `fail` additionally publishes a useful error string
  // immediately (used for disabled / blocked / other fatal server errors).
  void stop();
  void fail(const std::string& error);
  bool send(const nlohmann::json& message);
  State state() const;
  std::string lastError() const;
  // URL of the active session, or of the next address to try while connecting.
  std::string currentUrl() const;
  // Sets the shutdown flag, wakes both threads and joins them.
  void shutdown();

 private:
  struct Impl;
  std::unique_ptr<Impl> impl_;
};
