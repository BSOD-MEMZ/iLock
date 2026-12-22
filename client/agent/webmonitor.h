#pragma once
#ifndef WIN32_LEAN_AND_MEAN
#define WIN32_LEAN_AND_MEAN
#endif
#ifndef NOMINMAX
#define NOMINMAX
#endif

#include <cstdint>
#include <string>
#include <vector>

// Background website-alert monitor: browser history (Chromium family and
// Firefox), Windows DNS client cache and the foreground window title. The
// monitor only reports hosts that match the server's site rules; it never
// blocks or changes browsing.
namespace WebMonitor {

struct Item {
  std::string host;
  std::string url;
  std::string title;
  std::string source;   // history | dns | window
  std::string pattern;  // the matching rule
  std::string browser;  // chrome | edge | brave | firefox | ...
  int64_t tsMs = 0;
};

struct HistoryRow {
  std::string url;
  std::string title;
  int64_t tsMs = 0;
};

struct ScanResult {
  std::vector<Item> items;
  int64_t startedAtMs = 0;
};

std::string NormalizeHost(const std::string& host);
std::string NormalizePattern(const std::string& pattern);
bool IsValidHost(const std::string& host);
std::string HostFromUrl(const std::string& url);
std::string MatchHost(const std::string& host, const std::vector<std::string>& patterns);
std::vector<std::string> ExtractHosts(const std::string& text);

// Exposed for tests and reuse; the Windows runtime ships winsqlite3.dll.
std::vector<HistoryRow> ReadChromiumHistory(const std::string& path, int64_t sinceMs);
std::vector<HistoryRow> ReadFirefoxHistory(const std::string& path, int64_t sinceMs);
std::vector<std::string> ReadDnsCache();

// Runs all enabled sources once. Safe to call from a worker thread.
ScanResult Scan(const std::vector<std::string>& patterns, int64_t historySinceMs);

}  // namespace WebMonitor
