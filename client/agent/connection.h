#pragma once
#include <functional>
#include <memory>
#include <mutex>
#include <string>
#include <nlohmann/json.hpp>

// Thread-safe holder for the hello JSON that the server connection sends.
// The agent rebuilds it whenever device credentials or enrollment state change.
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

  Connection(std::string serverUrl, std::shared_ptr<HelloStore> hello,
             StateCallback onState, MessageCallback onMessage);
  ~Connection();
  Connection(const Connection&) = delete;
  Connection& operator=(const Connection&) = delete;

  void start();
  void reconnectNow();
  // Stops reconnecting. `fail` additionally publishes a useful error string
  // immediately (used for auth_invalid / enroll_denied / disabled / blocked).
  void stop();
  void fail(const std::string& error);
  bool send(const nlohmann::json& message);
  State state() const;
  std::string lastError() const;
  // Sets the shutdown flag, wakes both threads and joins them.
  void shutdown();

 private:
  struct Impl;
  std::unique_ptr<Impl> impl_;
};
