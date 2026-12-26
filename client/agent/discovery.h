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
// caller abort the wait between packets/health checks. The deployment's fixed
// server address is probed first; an answer matching knownServerId (or any
// valid server when it is empty) returns immediately. Otherwise, with sweep
// enabled, an unanswered broadcast is followed by a direct probe of the local
// private IPv4 subnets (prefix lengths of /20 or longer, capped at 4096
// addresses), so a server remains reachable when the network filters broadcast
// but allows unicast.
std::vector<Server> Discover(int timeoutMs, const std::atomic<bool>* stop, bool sweep = false,
                             const std::string& knownServerId = {});

}  // namespace Discovery
