#pragma once
#include <atomic>
#include <string>
#include <vector>

// LAN discovery of iLock servers (UDP broadcast). No credentials are involved:
// after a reply the caller still verifies /api/health's instanceId before using
// the announced URLs.
namespace Discovery {

constexpr unsigned short kPort = 47800;

struct Server {
  std::string serverId;
  std::string name;
  // Announced URLs, with the one that passed the health check first.
  std::vector<std::string> urls;
};

// Sends probes on every active IPv4 adapter and waits up to timeoutMs for
// replies. Servers whose /api/health cannot be reached or whose instanceId
// does not match are omitted. Safe to call from a worker thread; stop lets the
// caller abort the wait between packets/health checks.
std::vector<Server> Discover(int timeoutMs, const std::atomic<bool>* stop);

}  // namespace Discovery
