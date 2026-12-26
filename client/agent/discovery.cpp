#include "discovery.h"

#include <winsock2.h>
#include <ws2tcpip.h>
#include <mswsock.h>
#include <windows.h>
#include <winhttp.h>
#include <iphlpapi.h>
#include <iptypes.h>

#include <algorithm>
#include <chrono>
#include <cstdint>
#include <unordered_set>
#include <vector>

#include <nlohmann/json.hpp>

#include "log.h"
#include "util.h"

namespace {

constexpr unsigned short kDiscoveryPort = Discovery::kPort;
constexpr int kProtocolVersion = 1;
constexpr size_t kMaxReplyBytes = 4096;
constexpr size_t kMaxHealthBytes = 64 * 1024;
// Broadcasts are the normal discovery path. Networks that filter them still
// pass unicast, so an unanswered probe can fall back to directly probing the
// machine's local private subnets. Keep that bounded: scanning a /16 or
// larger is not reasonable network behaviour.
constexpr unsigned kMinSweepPrefix = 20;
constexpr size_t kMaxSweepTargets = 4096;
constexpr auto kSweepSendBudget = std::chrono::seconds(10);
constexpr auto kSweepReplyWait = std::chrono::milliseconds(1200);
// Current school deployment: this fixed address is tried before any broadcast
// or subnet sweep. If it does not answer, normal discovery still runs.
constexpr const char* kPreferredServerIp = "10.0.68.207";
constexpr auto kPreferredReplyWait = std::chrono::milliseconds(600);

struct WinsockGuard {
  bool ok = false;
  WinsockGuard() {
    WSADATA data{};
    ok = WSAStartup(MAKEWORD(2, 2), &data) == 0;
  }
  ~WinsockGuard() {
    if (ok) WSACleanup();
  }
};

bool IsStopped(const std::atomic<bool>* stop) {
  return stop != nullptr && stop->load();
}

bool ValidUrl(const std::string& raw, std::string& out) {
  std::string url = TrimAscii(raw);
  while (!url.empty() && url.back() == '/') url.pop_back();
  if (url.empty() || url.size() > 2048) return false;
  if (!StartsWithNoCase(url, "http://") && !StartsWithNoCase(url, "https://")) return false;
  for (unsigned char ch : url) {
    if (ch <= 0x20 || ch == 0x7f) return false;
  }
  out = url;
  return true;
}

// Directed broadcast addresses of active IPv4 adapters. A limited broadcast to
// 255.255.255.255 is sent as well, since some networks only route that one.
std::vector<in_addr> BroadcastTargets() {
  std::vector<in_addr> targets;
  auto add = [&targets](DWORD hostOrder) {
    for (const in_addr& existing : targets) {
      if (ntohl(existing.s_addr) == hostOrder) return;
    }
    in_addr addr{};
    addr.s_addr = htonl(hostOrder);
    targets.push_back(addr);
  };
  ULONG size = 16 * 1024;
  std::vector<BYTE> buffer(size);
  ULONG rc = GetAdaptersAddresses(
      AF_INET, GAA_FLAG_SKIP_ANYCAST | GAA_FLAG_SKIP_MULTICAST | GAA_FLAG_SKIP_DNS_SERVER,
      nullptr, reinterpret_cast<PIP_ADAPTER_ADDRESSES>(buffer.data()), &size);
  if (rc == ERROR_BUFFER_OVERFLOW) {
    buffer.resize(size);
    rc = GetAdaptersAddresses(
        AF_INET, GAA_FLAG_SKIP_ANYCAST | GAA_FLAG_SKIP_MULTICAST | GAA_FLAG_SKIP_DNS_SERVER,
        nullptr, reinterpret_cast<PIP_ADAPTER_ADDRESSES>(buffer.data()), &size);
  }
  if (rc == NO_ERROR) {
    for (auto* adapter = reinterpret_cast<PIP_ADAPTER_ADDRESSES>(buffer.data()); adapter != nullptr;
         adapter = adapter->Next) {
      if (adapter->OperStatus != IfOperStatusUp) continue;
      if (adapter->IfType == IF_TYPE_SOFTWARE_LOOPBACK) continue;
      for (auto* ua = adapter->FirstUnicastAddress; ua != nullptr; ua = ua->Next) {
        auto* sa = ua->Address.lpSockaddr;
        if (sa == nullptr || sa->sa_family != AF_INET) continue;
        const DWORD ip = ntohl(reinterpret_cast<sockaddr_in*>(sa)->sin_addr.s_addr);
        if ((ip >> 24) == 127) continue;
        const unsigned prefix = ua->OnLinkPrefixLength;
        if (prefix == 0 || prefix >= 32) continue;
        const DWORD hostMask = (1u << (32 - prefix)) - 1u;
        add((ip & ~hostMask) | hostMask);
      }
    }
  }
  add(0xFFFFFFFFu);  // 255.255.255.255
  return targets;
}

// Only probe private IPv4 space. A machine with a public adapter address must
// never sweep its public subnet for iLock servers.
bool IsPrivateScanAddress(uint32_t ip) {
  const uint32_t first = ip >> 24;
  const uint32_t second = (ip >> 16) & 0xFF;
  if (first == 10) return true;
  if (first == 172 && second >= 16 && second <= 31) return true;
  if (first == 192 && second == 168) return true;
  if (first == 100 && second >= 64 && second <= 127) return true;  // carrier-grade NAT
  return false;
}

// Unicast addresses on active IPv4 adapters, ordered so the interface carrying
// the default route is swept first. Overlapping adapters are deduplicated and
// every local address is excluded.
std::vector<in_addr> SweepTargets() {
  struct Source {
    uint32_t network = 0;
    uint32_t broadcast = 0;
    ULONG metric = 0;
    bool gateway = false;
  };

  std::vector<Source> sources;
  std::unordered_set<uint32_t> localAddresses;
  ULONG size = 16 * 1024;
  std::vector<BYTE> buffer(size);
  const ULONG flags = GAA_FLAG_SKIP_ANYCAST | GAA_FLAG_SKIP_MULTICAST |
                      GAA_FLAG_SKIP_DNS_SERVER | GAA_FLAG_INCLUDE_GATEWAYS;
  ULONG rc = GetAdaptersAddresses(
      AF_INET, flags, nullptr, reinterpret_cast<PIP_ADAPTER_ADDRESSES>(buffer.data()), &size);
  if (rc == ERROR_BUFFER_OVERFLOW) {
    buffer.resize(size);
    rc = GetAdaptersAddresses(
        AF_INET, flags, nullptr, reinterpret_cast<PIP_ADAPTER_ADDRESSES>(buffer.data()), &size);
  }
  if (rc != NO_ERROR) return {};

  for (auto* adapter = reinterpret_cast<PIP_ADAPTER_ADDRESSES>(buffer.data()); adapter != nullptr;
       adapter = adapter->Next) {
    if (adapter->OperStatus != IfOperStatusUp) continue;
    if (adapter->IfType == IF_TYPE_SOFTWARE_LOOPBACK) continue;
    for (auto* ua = adapter->FirstUnicastAddress; ua != nullptr; ua = ua->Next) {
      auto* sa = ua->Address.lpSockaddr;
      if (sa == nullptr || sa->sa_family != AF_INET) continue;
      const uint32_t ip = ntohl(reinterpret_cast<sockaddr_in*>(sa)->sin_addr.s_addr);
      if ((ip >> 24) == 127 || ip == 0) continue;
      localAddresses.insert(ip);
      const unsigned prefix = ua->OnLinkPrefixLength;
      if (prefix < kMinSweepPrefix || prefix >= 32) continue;
      const uint32_t hostMask = (1u << (32 - prefix)) - 1u;
      Source source;
      source.network = ip & ~hostMask;
      source.broadcast = source.network | hostMask;
      source.metric = adapter->Ipv4Metric;
      source.gateway = adapter->FirstGatewayAddress != nullptr;
      sources.push_back(source);
    }
  }

  std::stable_sort(sources.begin(), sources.end(), [](const Source& a, const Source& b) {
    if (a.gateway != b.gateway) return a.gateway;
    return a.metric < b.metric;
  });

  std::vector<in_addr> targets;
  std::unordered_set<uint32_t> seen;
  for (const Source& source : sources) {
    for (uint64_t host = static_cast<uint64_t>(source.network) + 1;
         host < source.broadcast && targets.size() < kMaxSweepTargets; ++host) {
      const uint32_t ip = static_cast<uint32_t>(host);
      if (!IsPrivateScanAddress(ip)) continue;
      if (localAddresses.count(ip) != 0) continue;
      if (!seen.insert(ip).second) continue;
      in_addr addr{};
      addr.s_addr = htonl(ip);
      targets.push_back(addr);
    }
  }
  return targets;
}

bool SendProbe(SOCKET sock, const std::string& request, const std::vector<in_addr>& targets) {
  bool sent = false;
  for (const in_addr& target : targets) {
    sockaddr_in to{};
    to.sin_family = AF_INET;
    to.sin_port = htons(kDiscoveryPort);
    to.sin_addr = target;
    const int rc = sendto(sock, request.data(), static_cast<int>(request.size()), 0,
                          reinterpret_cast<sockaddr*>(&to), sizeof(to));
    if (rc != SOCKET_ERROR) sent = true;
  }
  return sent;
}

bool ParseReply(const std::string& text, const std::string& nonce, Discovery::Server& out) {
  nlohmann::json reply;
  try {
    reply = nlohmann::json::parse(text);
  } catch (...) {
    return false;
  }
  if (!reply.is_object()) return false;
  if (!reply.contains("type") || !reply["type"].is_string() ||
      reply["type"].get<std::string>() != "ilock.discover") {
    return false;
  }
  if (!reply.contains("version") || !reply["version"].is_number_integer() ||
      reply["version"].get<int>() != kProtocolVersion) {
    return false;
  }
  if (!reply.contains("nonce") || !reply["nonce"].is_string() ||
      reply["nonce"].get<std::string>() != nonce) {
    return false;
  }
  std::string serverId;
  if (reply.contains("serverId") && reply["serverId"].is_string()) {
    serverId = TrimAscii(reply["serverId"].get<std::string>());
  }
  if (serverId.empty() || serverId.size() > 128) return false;
  std::string name;
  if (reply.contains("name") && reply["name"].is_string()) {
    name = reply["name"].get<std::string>();
  }
  if (name.size() > 200) name.resize(200);
  std::vector<std::string> urls;
  if (reply.contains("urls") && reply["urls"].is_array()) {
    for (const auto& item : reply["urls"]) {
      if (!item.is_string()) continue;
      std::string url;
      if (!ValidUrl(item.get<std::string>(), url)) continue;
      if (std::find(urls.begin(), urls.end(), url) == urls.end()) urls.push_back(url);
      if (urls.size() >= 16) break;
    }
  }
  if (urls.empty()) return false;
  out.serverId = serverId;
  out.name = name;
  out.urls = std::move(urls);
  return true;
}

bool CrackBaseUrl(const std::string& url, std::wstring& host, INTERNET_PORT& port, bool& secure) {
  const std::wstring wide = Utf8ToWide(url);
  if (wide.empty()) return false;
  wchar_t scheme[32] = {0};
  wchar_t hostName[512] = {0};
  wchar_t path[2048] = {0};
  wchar_t extra[1024] = {0};
  URL_COMPONENTS uc{};
  uc.dwStructSize = sizeof(uc);
  uc.lpszScheme = scheme;
  uc.dwSchemeLength = _countof(scheme);
  uc.lpszHostName = hostName;
  uc.dwHostNameLength = _countof(hostName);
  uc.lpszUrlPath = path;
  uc.dwUrlPathLength = _countof(path);
  uc.lpszExtraInfo = extra;
  uc.dwExtraInfoLength = _countof(extra);
  if (!WinHttpCrackUrl(wide.c_str(), static_cast<DWORD>(wide.size()), 0, &uc)) return false;
  if (uc.nScheme != INTERNET_SCHEME_HTTP && uc.nScheme != INTERNET_SCHEME_HTTPS) return false;
  if (hostName[0] == 0) return false;
  secure = uc.nScheme == INTERNET_SCHEME_HTTPS;
  host = hostName;
  port = uc.nPort;
  if (port == 0) port = secure ? INTERNET_DEFAULT_HTTPS_PORT : INTERNET_DEFAULT_HTTP_PORT;
  return true;
}

// Confirms that a proved URL still belongs to the server that answered the
// broadcast. Transient errors simply make that URL unusable for this attempt.
bool HealthMatches(const std::string& baseUrl, const std::string& expectedId, const std::atomic<bool>* stop) {
  std::wstring host;
  INTERNET_PORT port = 0;
  bool secure = false;
  if (!CrackBaseUrl(baseUrl, host, port, secure)) return false;
  HINTERNET session = WinHttpOpen(L"iLockAgent-discovery/0.1.0", WINHTTP_ACCESS_TYPE_NO_PROXY,
                                  WINHTTP_NO_PROXY_NAME, WINHTTP_NO_PROXY_BYPASS, 0);
  if (session == nullptr) return false;
  WinHttpSetTimeouts(session, 1200, 1200, 1500, 2500);
  HINTERNET connect = WinHttpConnect(session, host.c_str(), port, 0);
  HINTERNET request = nullptr;
  if (connect != nullptr) {
    request = WinHttpOpenRequest(connect, L"GET", L"/api/health", nullptr, WINHTTP_NO_REFERER,
                                 WINHTTP_DEFAULT_ACCEPT_TYPES, secure ? WINHTTP_FLAG_SECURE : 0);
  }
  bool ok = false;
  if (request != nullptr) {
    if (WinHttpSendRequest(request, WINHTTP_NO_ADDITIONAL_HEADERS, 0, WINHTTP_NO_REQUEST_DATA, 0, 0, 0) &&
        WinHttpReceiveResponse(request, nullptr)) {
      DWORD status = 0;
      DWORD statusSize = sizeof(status);
      if (WinHttpQueryHeaders(request, WINHTTP_QUERY_STATUS_CODE | WINHTTP_QUERY_FLAG_NUMBER,
                              WINHTTP_HEADER_NAME_BY_INDEX, &status, &statusSize,
                              WINHTTP_NO_HEADER_INDEX) && status == 200) {
        std::string body;
        bool readFailed = false;
        bool tooLarge = false;
        for (;;) {
          DWORD available = 0;
          if (!WinHttpQueryDataAvailable(request, &available)) {
            readFailed = true;
            break;
          }
          if (available == 0) break;
          if (body.size() + available > kMaxHealthBytes) {
            tooLarge = true;
            break;
          }
          std::vector<char> chunk(available);
          DWORD read = 0;
          if (!WinHttpReadData(request, chunk.data(), available, &read)) {
            readFailed = true;
            break;
          }
          if (read == 0) break;
          body.append(chunk.data(), read);
        }
        if (!readFailed && !tooLarge) {
          try {
            const nlohmann::json health = nlohmann::json::parse(body);
            if (health.is_object() && health.contains("ok") && health["ok"].is_boolean() &&
                health["ok"].get<bool>() && health.contains("instanceId") &&
                health["instanceId"].is_string() &&
                health["instanceId"].get<std::string>() == expectedId) {
              ok = true;
            }
          } catch (...) {
          }
        }
      }
    }
  }
  if (request != nullptr) WinHttpCloseHandle(request);
  if (connect != nullptr) WinHttpCloseHandle(connect);
  WinHttpCloseHandle(session);
  if (!ok && !IsStopped(stop)) {
    Log::Info("discovery: health check failed for " + baseUrl);
  }
  return ok;
}

// Keeps only servers with a reachable address whose /api/health instance id
// matches, moving that address to the front of each URL list.
std::vector<Discovery::Server> ResolveServers(std::vector<Discovery::Server> servers,
                                              const std::atomic<bool>* stop) {
  std::vector<Discovery::Server> valid;
  for (Discovery::Server& server : servers) {
    if (IsStopped(stop)) break;
    size_t reachable = server.urls.size();
    for (size_t i = 0; i < server.urls.size(); ++i) {
      if (HealthMatches(server.urls[i], server.serverId, stop)) {
        reachable = i;
        break;
      }
    }
    if (reachable >= server.urls.size()) continue;
    if (reachable != 0) std::swap(server.urls[0], server.urls[reachable]);
    valid.push_back(std::move(server));
  }
  return valid;
}

}  // namespace

namespace Discovery {

std::vector<Server> Discover(int timeoutMs, const std::atomic<bool>* stop, bool sweep,
                             const std::string& knownServerId) {
  std::vector<Server> found;
  if (timeoutMs <= 0 || IsStopped(stop)) return found;
  WinsockGuard winsock;
  if (!winsock.ok) return found;

  SOCKET sock = socket(AF_INET, SOCK_DGRAM, IPPROTO_UDP);
  if (sock == INVALID_SOCKET) return found;
  // Sweeping closed UDP ports produces ICMP port-unreachable replies. Without
  // this Windows can surface them as recvfrom errors on the discovery socket.
  BOOL reportReset = FALSE;
  DWORD bytesReturned = 0;
  WSAIoctl(sock, SIO_UDP_CONNRESET, &reportReset, sizeof(reportReset), nullptr, 0,
           &bytesReturned, nullptr, nullptr);
  BOOL broadcast = TRUE;
  setsockopt(sock, SOL_SOCKET, SO_BROADCAST, reinterpret_cast<const char*>(&broadcast), sizeof(broadcast));
  sockaddr_in local{};
  local.sin_family = AF_INET;
  local.sin_addr.s_addr = htonl(INADDR_ANY);
  local.sin_port = 0;
  if (bind(sock, reinterpret_cast<sockaddr*>(&local), sizeof(local)) == SOCKET_ERROR) {
    closesocket(sock);
    return found;
  }

  const std::string nonce = NewUuid();
  const std::string request = nlohmann::json{
      {"type", "ilock.discover"}, {"version", kProtocolVersion}, {"nonce", nonce}}.dump();

  auto acceptReply = [&](const char* data, size_t length, const sockaddr_in& from) {
    if (from.sin_port != htons(kDiscoveryPort)) return;
    Discovery::Server parsed;
    if (!ParseReply(std::string(data, length), nonce, parsed)) return;
    auto existing = std::find_if(found.begin(), found.end(), [&](const Server& server) {
      return server.serverId == parsed.serverId;
    });
    if (existing == found.end()) {
      found.push_back(std::move(parsed));
    } else {
      for (const std::string& url : parsed.urls) {
        if (std::find(existing->urls.begin(), existing->urls.end(), url) == existing->urls.end()) {
          existing->urls.push_back(url);
        }
      }
    }
  };
  auto receiveOne = [&]() {
    // Read exactly one datagram per readiness notification. The socket is
    // blocking, so a second recvfrom here would wait forever for a reply that
    // may never arrive.
    char buffer[kMaxReplyBytes + 1];
    sockaddr_in from{};
    int fromLength = sizeof(from);
    const int received = recvfrom(sock, buffer, static_cast<int>(kMaxReplyBytes), 0,
                                  reinterpret_cast<sockaddr*>(&from), &fromLength);
    if (received == SOCKET_ERROR) return false;
    if (from.sin_port != htons(kDiscoveryPort)) return false;
    acceptReply(buffer, static_cast<size_t>(received), from);
    return true;
  };

  // The current school server is tried before spending time on broadcast or a
  // subnet sweep. Stop waiting as soon as it answers, then validate it before
  // short-circuiting.
  {
    in_addr preferred{};
    if (inet_pton(AF_INET, kPreferredServerIp, &preferred) == 1) {
      const std::vector<in_addr> preferredTargets = {preferred};
      SendProbe(sock, request, preferredTargets);
      const auto preferredDeadline = std::chrono::steady_clock::now() + kPreferredReplyWait;
      while (!IsStopped(stop) && found.empty()) {
        if (std::chrono::steady_clock::now() >= preferredDeadline) break;
        fd_set readSet;
        FD_ZERO(&readSet);
        FD_SET(sock, &readSet);
        timeval wait{};
        wait.tv_sec = 0;
        wait.tv_usec = 100 * 1000;
        const int ready = select(0, &readSet, nullptr, nullptr, &wait);
        if (ready <= 0) continue;
        receiveOne();
      }
      if (!found.empty()) {
        if (!knownServerId.empty()) {
          found.erase(std::remove_if(found.begin(), found.end(), [&](const Server& server) {
                        return server.serverId != knownServerId;
                      }),
                      found.end());
        }
        std::vector<Server> candidates;
        candidates.swap(found);
        std::vector<Server> valid = ResolveServers(std::move(candidates), stop);
        if (!valid.empty()) {
          closesocket(sock);
          Log::Info("discovery: preferred server found; first=" + valid.front().serverId +
                    " (" + valid.front().urls.front() + ")");
          return valid;
        }
      }
    }
  }

  const std::vector<in_addr> targets = BroadcastTargets();
  SendProbe(sock, request, targets);

  const auto start = std::chrono::steady_clock::now();
  const auto deadline = start + std::chrono::milliseconds(timeoutMs);
  auto nextProbe = start + std::chrono::milliseconds(350);
  for (;;) {
    if (IsStopped(stop)) break;
    const auto now = std::chrono::steady_clock::now();
    if (now >= deadline) break;
    if (now >= nextProbe) {
      SendProbe(sock, request, targets);
      nextProbe = deadline;
    }
    fd_set readSet;
    FD_ZERO(&readSet);
    FD_SET(sock, &readSet);
    timeval wait{};
    wait.tv_sec = 0;
    wait.tv_usec = 100 * 1000;
    const int ready = select(0, &readSet, nullptr, nullptr, &wait);
    if (ready <= 0) continue;
    receiveOne();
  }

  if (sweep && found.empty() && !IsStopped(stop)) {
    const std::vector<in_addr> sweepTargets = SweepTargets();
    if (!sweepTargets.empty()) {
      Log::Info("discovery: broadcast unanswered; probing " +
                std::to_string(sweepTargets.size()) + " local address(es)");
      const auto sendDeadline = std::chrono::steady_clock::now() + kSweepSendBudget;
      for (const in_addr& target : sweepTargets) {
        if (IsStopped(stop)) break;
        if (std::chrono::steady_clock::now() >= sendDeadline) break;
        sockaddr_in to{};
        to.sin_family = AF_INET;
        to.sin_port = htons(kDiscoveryPort);
        to.sin_addr = target;
        sendto(sock, request.data(), static_cast<int>(request.size()), 0,
               reinterpret_cast<sockaddr*>(&to), sizeof(to));
      }
      const auto replyDeadline = std::chrono::steady_clock::now() + kSweepReplyWait;
      while (!IsStopped(stop)) {
        if (std::chrono::steady_clock::now() >= replyDeadline) break;
        fd_set readSet;
        FD_ZERO(&readSet);
        FD_SET(sock, &readSet);
        timeval wait{};
        wait.tv_sec = 0;
        wait.tv_usec = 100 * 1000;
        const int ready = select(0, &readSet, nullptr, nullptr, &wait);
        if (ready <= 0) continue;
        receiveOne();
      }
    }
  }
  closesocket(sock);

  std::vector<Server> valid = ResolveServers(std::move(found), stop);
  if (!valid.empty()) {
    Log::Info("discovery: " + std::to_string(valid.size()) + " server(s) found; first=" +
              valid.front().serverId + " (" + valid.front().urls.front() + ")");
  }
  return valid;
}

}  // namespace Discovery
