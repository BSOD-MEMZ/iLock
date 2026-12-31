#include "webmonitor.h"

#include "util.h"

#include <windows.h>

#include <algorithm>
#include <cctype>
#include <filesystem>
#include <string>
#include <unordered_set>
#include <utility>
#include <vector>

namespace WebMonitor {
namespace {

constexpr int64_t kFiletimeEpochDiffMs = 11644473600000LL;
constexpr size_t kMaxItems = 50;
constexpr DWORD kPowerShellTimeoutMs = 8000;
constexpr int kSqliteOk = 0;
constexpr int kSqliteRow = 100;
constexpr int kSqliteOpenReadonly = 1;

bool IsAlpha(char c) {
  return (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z');
}

bool IsDigit(char c) {
  return c >= '0' && c <= '9';
}

bool HasAlpha(const std::string& value) {
  for (char c : value) {
    if (IsAlpha(c)) return true;
  }
  return false;
}

bool IsTokenChar(char c) {
  return IsAlpha(c) || IsDigit(c) || c == '.' || c == '-' || c == '_';
}

bool ValidHostValue(const std::string& host) {
  if (host.empty() || host.size() > 253) return false;
  if (host.front() == '.' || host.back() == '.') return false;
  bool has_dot = false;
  bool has_alpha = false;
  size_t label_len = 0;
  bool last_hyphen = false;
  for (char c : host) {
    if (c == '.') {
      if (label_len == 0 || label_len > 63 || last_hyphen) return false;
      has_dot = true;
      label_len = 0;
      last_hyphen = false;
      continue;
    }
    if (!(IsAlpha(c) || IsDigit(c) || c == '-')) return false;
    if (c == '-' && label_len == 0) return false;
    if (IsAlpha(c)) has_alpha = true;
    last_hyphen = (c == '-');
    ++label_len;
  }
  if (label_len == 0 || label_len > 63 || last_hyphen) return false;
  return has_dot && has_alpha;
}

std::string NormalizeHostValue(const std::string& input) {
  std::string s = ToLowerAscii(TrimAscii(input));
  if (s.empty()) return {};
  const size_t scheme = s.find("://");
  if (scheme != std::string::npos) s.erase(0, scheme + 3);
  const size_t cut = s.find_first_of("/?#");
  if (cut != std::string::npos) s.resize(cut);
  if (s.empty()) return {};
  if (s.front() == '[') {
    const size_t close = s.find(']');
    if (close == std::string::npos) return {};
    s = s.substr(1, close - 1);
  } else {
    const size_t colon = s.find(':');
    if (colon != std::string::npos) s.resize(colon);
  }
  const size_t at = s.rfind('@');
  if (at != std::string::npos) s.erase(0, at + 1);
  while (!s.empty() && s.front() == '.') s.erase(0, 1);
  while (!s.empty() && s.back() == '.') s.pop_back();
  if (s.rfind("www.", 0) == 0) s.erase(0, 4);
  return s;
}

std::string MatchHostNormalized(const std::string& host,
                                const std::vector<std::string>& normalized_patterns) {
  if (host.empty()) return {};
  for (const std::string& pattern : normalized_patterns) {
    if (pattern.empty()) continue;
    if (host == pattern) return pattern;
    if (host.size() > pattern.size() &&
        host.compare(host.size() - pattern.size(), pattern.size(), "." + pattern) == 0) {
      return pattern;
    }
  }
  return {};
}

std::string ForegroundWindowTitle() {
  HWND hwnd = GetForegroundWindow();
  if (hwnd == nullptr) return {};
  wchar_t buffer[512] = {0};
  const int length = GetWindowTextW(hwnd, buffer, static_cast<int>(sizeof(buffer) / sizeof(buffer[0])) - 1);
  if (length <= 0) return {};
  return WideToUtf8(std::wstring(buffer, static_cast<size_t>(length)));
}

// -------------------------------------------------------------- DNS cache
std::string RunPowerShell(const std::wstring& script, DWORD timeout_ms) {
  const std::wstring system_root = GetEnvWide(L"SystemRoot");
  if (system_root.empty()) return {};
  const std::wstring exe =
      system_root + L"\\System32\\WindowsPowerShell\\v1.0\\powershell.exe";
  if (GetFileAttributesW(exe.c_str()) == INVALID_FILE_ATTRIBUTES) return {};

  const std::string encoded = Base64Encode(
      reinterpret_cast<const unsigned char*>(script.data()), script.size() * sizeof(wchar_t));
  const std::wstring command =
      L"\"" + exe + L"\" -NoProfile -NonInteractive -EncodedCommand " + Utf8ToWide(encoded);

  SECURITY_ATTRIBUTES sa{};
  sa.nLength = sizeof(sa);
  sa.bInheritHandle = TRUE;
  HANDLE read_pipe = nullptr;
  HANDLE write_pipe = nullptr;
  if (!CreatePipe(&read_pipe, &write_pipe, &sa, 0)) return {};
  SetHandleInformation(read_pipe, HANDLE_FLAG_INHERIT, 0);

  HANDLE nul_in = CreateFileW(L"NUL", GENERIC_READ, FILE_SHARE_READ | FILE_SHARE_WRITE, &sa,
                              OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, nullptr);
  HANDLE nul_err = CreateFileW(L"NUL", GENERIC_WRITE, FILE_SHARE_READ | FILE_SHARE_WRITE, &sa,
                               OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, nullptr);

  STARTUPINFOW si{};
  si.cb = sizeof(si);
  si.dwFlags = STARTF_USESTDHANDLES | STARTF_USESHOWWINDOW;
  si.wShowWindow = SW_HIDE;
  si.hStdInput = nul_in;
  si.hStdOutput = write_pipe;
  si.hStdError = nul_err;

  PROCESS_INFORMATION pi{};
  std::wstring mutable_command = command;
  const BOOL started = CreateProcessW(exe.c_str(), mutable_command.data(), nullptr, nullptr, TRUE,
                                      CREATE_NO_WINDOW, nullptr, nullptr, &si, &pi);
  if (nul_in != INVALID_HANDLE_VALUE) CloseHandle(nul_in);
  if (nul_err != INVALID_HANDLE_VALUE) CloseHandle(nul_err);
  CloseHandle(write_pipe);
  if (!started) {
    CloseHandle(read_pipe);
    return {};
  }

  std::string output;
  const ULONGLONG started_at = GetTickCount64();
  DWORD exit_code = STILL_ACTIVE;
  for (;;) {
    if (GetTickCount64() - started_at > timeout_ms) {
      TerminateProcess(pi.hProcess, 1);
      WaitForSingleObject(pi.hProcess, 1000);
      break;
    }
    DWORD available = 0;
    if (!PeekNamedPipe(read_pipe, nullptr, 0, nullptr, &available, nullptr)) break;
    if (available > 0) {
      char buffer[8192];
      DWORD read = 0;
      const DWORD want = std::min<DWORD>(available, static_cast<DWORD>(sizeof(buffer)));
      if (!ReadFile(read_pipe, buffer, want, &read, nullptr) || read == 0) break;
      if (output.size() < 2 * 1024 * 1024) output.append(buffer, read);
      continue;
    }
    if (WaitForSingleObject(pi.hProcess, 0) == WAIT_OBJECT_0) {
      if (PeekNamedPipe(read_pipe, nullptr, 0, nullptr, &available, nullptr) && available > 0) {
        continue;
      }
      GetExitCodeProcess(pi.hProcess, &exit_code);
      break;
    }
    Sleep(20);
  }
  CloseHandle(read_pipe);
  if (exit_code == STILL_ACTIVE) {
    WaitForSingleObject(pi.hProcess, 1000);
    GetExitCodeProcess(pi.hProcess, &exit_code);
  }
  CloseHandle(pi.hThread);
  CloseHandle(pi.hProcess);
  if (exit_code != 0) return {};
  return output;
}

struct SqliteApi {
  using OpenV2 = int (*)(const char*, void**, int, const char*);
  using PrepareV2 = int (*)(void*, const char*, int, void**, const char**);
  using BindInt64 = int (*)(void*, int, int64_t);
  using Step = int (*)(void*);
  using ColumnText = const unsigned char* (*)(void*, int);
  using ColumnInt64 = int64_t (*)(void*, int);
  using Finalize = int (*)(void*);
  using Close = int (*)(void*);
  using BusyTimeout = int (*)(void*, int);

  HMODULE module = nullptr;
  OpenV2 open_v2 = nullptr;
  PrepareV2 prepare_v2 = nullptr;
  BindInt64 bind_int64 = nullptr;
  Step step = nullptr;
  ColumnText column_text = nullptr;
  ColumnInt64 column_int64 = nullptr;
  Finalize finalize = nullptr;
  Close close = nullptr;
  BusyTimeout busy_timeout = nullptr;

  ~SqliteApi() {
    if (module != nullptr) FreeLibrary(module);
  }

  bool Ensure() {
    if (module != nullptr) return open_v2 != nullptr;
    module = LoadLibraryW(L"winsqlite3.dll");
    if (module == nullptr) return false;
    open_v2 = reinterpret_cast<OpenV2>(GetProcAddress(module, "sqlite3_open_v2"));
    prepare_v2 = reinterpret_cast<PrepareV2>(GetProcAddress(module, "sqlite3_prepare_v2"));
    bind_int64 = reinterpret_cast<BindInt64>(GetProcAddress(module, "sqlite3_bind_int64"));
    step = reinterpret_cast<Step>(GetProcAddress(module, "sqlite3_step"));
    column_text = reinterpret_cast<ColumnText>(GetProcAddress(module, "sqlite3_column_text"));
    column_int64 = reinterpret_cast<ColumnInt64>(GetProcAddress(module, "sqlite3_column_int64"));
    finalize = reinterpret_cast<Finalize>(GetProcAddress(module, "sqlite3_finalize"));
    close = reinterpret_cast<Close>(GetProcAddress(module, "sqlite3_close"));
    busy_timeout = reinterpret_cast<BusyTimeout>(GetProcAddress(module, "sqlite3_busy_timeout"));
    return open_v2 != nullptr && prepare_v2 != nullptr && bind_int64 != nullptr &&
           step != nullptr && column_text != nullptr && column_int64 != nullptr &&
           finalize != nullptr && close != nullptr;
  }
};

std::vector<HistoryRow> QueryHistory(const std::string& path, const char* sql,
                                     int64_t bind_value, bool filetime) {
  std::vector<HistoryRow> rows;
  SqliteApi api;
  if (!api.Ensure()) return rows;
  void* db = nullptr;
  if (api.open_v2(path.c_str(), &db, kSqliteOpenReadonly, nullptr) != kSqliteOk) {
    if (db != nullptr) api.close(db);
    return rows;
  }
  if (api.busy_timeout != nullptr) api.busy_timeout(db, 300);
  void* stmt = nullptr;
  if (api.prepare_v2(db, sql, -1, &stmt, nullptr) != kSqliteOk) {
    if (stmt != nullptr) api.finalize(stmt);
    api.close(db);
    return rows;
  }
  api.bind_int64(stmt, 1, bind_value);
  while (api.step(stmt) == kSqliteRow) {
    const char* url = reinterpret_cast<const char*>(api.column_text(stmt, 0));
    const char* title = reinterpret_cast<const char*>(api.column_text(stmt, 1));
    const int64_t raw = api.column_int64(stmt, 2);
    HistoryRow row;
    row.url = url != nullptr ? url : "";
    row.title = title != nullptr ? title : "";
    row.tsMs = filetime ? (raw / 1000 - kFiletimeEpochDiffMs) : (raw / 1000);
    rows.push_back(std::move(row));
  }
  api.finalize(stmt);
  api.close(db);
  return rows;
}

struct BrowserHistorySource {
  std::wstring path;
  std::string browser;
};

int64_t ChromiumFiletime(int64_t since_ms) {
  const int64_t epoch_ms = std::max<int64_t>(0, since_ms) + kFiletimeEpochDiffMs;
  return epoch_ms * 1000;
}

std::vector<BrowserHistorySource> ChromiumHistorySources() {
  struct Product {
    const wchar_t* relative;
    const char* browser;
  };
  static const Product kProducts[] = {
      {L"Google\\Chrome\\User Data", "chrome"},
      {L"Google\\Chrome Beta\\User Data", "chrome"},
      {L"Google\\Chrome Dev\\User Data", "chrome"},
      {L"Google\\Chrome SxS\\User Data", "chrome"},
      {L"Chromium\\User Data", "chromium"},
      {L"Microsoft\\Edge\\User Data", "edge"},
      {L"Microsoft\\Edge Beta\\User Data", "edge"},
      {L"Microsoft\\Edge Dev\\User Data", "edge"},
      {L"Microsoft\\Edge SxS\\User Data", "edge"},
      {L"BraveSoftware\\Brave-Browser\\User Data", "brave"},
      {L"BraveSoftware\\Brave-Browser-Beta\\User Data", "brave"},
      {L"BraveSoftware\\Brave-Browser-Nightly\\User Data", "brave"},
      {L"Vivaldi\\User Data", "vivaldi"},
      {L"Yandex\\YandexBrowser\\User Data", "yandex"},
      {L"Arc\\User Data", "arc"},
      {L"360ChromeX\\Chrome\\User Data", "360chrome"},
      {L"360Chrome\\Chrome\\User Data", "360chrome"},
      {L"Tencent\\QQBrowser\\User Data", "qqbrowser"},
      // Opera keeps History directly in the profile folder rather than in a
      // Chrome-style "Default" child directory.
      {L"Opera Software\\Opera Stable", "opera"},
      {L"Opera Software\\Opera GX Stable", "opera"},
  };
  std::vector<BrowserHistorySource> out;
  const std::wstring local = GetEnvWide(L"LOCALAPPDATA");
  if (local.empty()) return out;
  std::error_code ec;
  for (const Product& product : kProducts) {
    const std::filesystem::path base = std::filesystem::path(local) / product.relative;
    if (!std::filesystem::is_directory(base, ec)) {
      ec.clear();
      continue;
    }
    const std::filesystem::path direct = base / L"History";
    if (std::filesystem::is_regular_file(direct, ec)) {
      out.push_back({direct.wstring(), product.browser});
    }
    ec.clear();
    std::filesystem::directory_iterator it(
        base, std::filesystem::directory_options::skip_permission_denied, ec);
    const std::filesystem::directory_iterator end;
    while (!ec && it != end) {
      std::error_code entry_ec;
      if (it->is_directory(entry_ec)) {
        const std::filesystem::path history = it->path() / L"History";
        if (std::filesystem::is_regular_file(history, entry_ec)) {
          out.push_back({history.wstring(), product.browser});
        }
      }
      it.increment(ec);
    }
    ec.clear();
  }
  return out;
}

std::vector<BrowserHistorySource> FirefoxHistorySources() {
  std::vector<BrowserHistorySource> out;
  const std::wstring appdata = GetEnvWide(L"APPDATA");
  if (appdata.empty()) return out;
  const std::filesystem::path base =
      std::filesystem::path(appdata) / L"Mozilla\\Firefox\\Profiles";
  std::error_code ec;
  if (!std::filesystem::is_directory(base, ec)) return out;
  std::filesystem::directory_iterator it(
      base, std::filesystem::directory_options::skip_permission_denied, ec);
  const std::filesystem::directory_iterator end;
  while (!ec && it != end) {
    std::error_code entry_ec;
    if (it->is_directory(entry_ec)) {
      const std::filesystem::path places = it->path() / L"places.sqlite";
      if (std::filesystem::is_regular_file(places, entry_ec)) {
        out.push_back({places.wstring(), "firefox"});
      }
    }
    it.increment(ec);
  }
  return out;
}

std::string NarrowPath(const std::wstring& value) {
  return WideToUtf8(value);
}

}  // namespace

std::string NormalizeHost(const std::string& host) {
  return NormalizeHostValue(host);
}

bool IsValidHost(const std::string& host) {
  return ValidHostValue(ToLowerAscii(TrimAscii(host)));
}

std::string NormalizePattern(const std::string& pattern) {
  std::string s = ToLowerAscii(TrimAscii(pattern));
  if (s.empty() || s.front() == '#') return {};
  const size_t scheme = s.find("://");
  if (scheme != std::string::npos) s.erase(0, scheme + 3);
  const size_t cut = s.find_first_of("/?#");
  if (cut != std::string::npos) s.resize(cut);
  const size_t at = s.rfind('@');
  if (at != std::string::npos) s.erase(0, at + 1);
  if (s.rfind("www.", 0) == 0) s.erase(0, 4);
  if (s.rfind("*.", 0) == 0) s.erase(0, 2);
  const size_t colon = s.find(':');
  if (colon != std::string::npos) s.resize(colon);
  while (!s.empty() && (s.front() == '*' || s.front() == '.')) s.erase(0, 1);
  while (!s.empty() && (s.back() == '*' || s.back() == '.')) s.pop_back();
  if (!ValidHostValue(s)) return {};
  return s;
}

std::string HostFromUrl(const std::string& url) {
  std::string s = ToLowerAscii(TrimAscii(url));
  if (s.empty()) return {};
  const size_t scheme = s.find("://");
  if (scheme != std::string::npos) s.erase(0, scheme + 3);
  const size_t cut = s.find_first_of("/?#");
  if (cut != std::string::npos) s.resize(cut);
  const size_t at = s.rfind('@');
  if (at != std::string::npos) s.erase(0, at + 1);
  return NormalizeHostValue(s);
}

std::string MatchHost(const std::string& host, const std::vector<std::string>& patterns) {
  const std::string normalized = NormalizeHostValue(host);
  if (!ValidHostValue(normalized)) return {};
  std::vector<std::string> normalized_patterns;
  normalized_patterns.reserve(patterns.size());
  for (const std::string& pattern : patterns) {
    std::string value = NormalizePattern(pattern);
    if (!value.empty()) normalized_patterns.push_back(std::move(value));
  }
  return MatchHostNormalized(normalized, normalized_patterns);
}

std::vector<std::string> ExtractHosts(const std::string& text) {
  std::vector<std::string> out;
  std::unordered_set<std::string> seen;
  const std::string lower = ToLowerAscii(text);
  size_t i = 0;
  while (i < lower.size() && out.size() < 50) {
    while (i < lower.size() && !IsTokenChar(lower[i])) ++i;
    const size_t start = i;
    while (i < lower.size() && IsTokenChar(lower[i])) ++i;
    if (i - start < 3) continue;
    std::string host = NormalizeHostValue(lower.substr(start, i - start));
    if (!ValidHostValue(host)) continue;
    if (seen.insert(host).second) out.push_back(std::move(host));
  }
  return out;
}

std::vector<HistoryRow> ReadChromiumHistory(const std::string& path, int64_t sinceMs) {
  static const char kSql[] =
      "SELECT url,title,last_visit_time FROM urls WHERE last_visit_time > ? "
      "ORDER BY last_visit_time DESC LIMIT 200";
  return QueryHistory(path, kSql, ChromiumFiletime(sinceMs), true);
}

std::vector<HistoryRow> ReadFirefoxHistory(const std::string& path, int64_t sinceMs) {
  static const char kSql[] =
      "SELECT url,title,last_visit_date FROM moz_places WHERE last_visit_date > ? "
      "ORDER BY last_visit_date DESC LIMIT 200";
  return QueryHistory(path, kSql, std::max<int64_t>(0, sinceMs) * 1000, false);
}

std::vector<std::string> ReadDnsCache() {
  std::vector<std::string> out;
  const std::wstring script =
      L"[Console]::OutputEncoding=[System.Text.Encoding]::UTF8; "
      L"Get-DnsClientCache | Select-Object -ExpandProperty Entry";
  const std::string output = RunPowerShell(script, kPowerShellTimeoutMs);
  if (output.empty()) return out;
  std::unordered_set<std::string> seen;
  size_t start = 0;
  while (start <= output.size() && out.size() < 400) {
    const size_t end = output.find('\n', start);
    std::string line = output.substr(start, end == std::string::npos ? std::string::npos : end - start);
    start = end == std::string::npos ? output.size() + 1 : end + 1;
    std::string host = NormalizeHostValue(line);
    if (host.empty() || !ValidHostValue(host)) continue;
    if (seen.insert(host).second) out.push_back(std::move(host));
  }
  return out;
}

ScanResult Scan(const std::vector<std::string>& patterns, int64_t historySinceMs) {
  ScanResult result;
  result.startedAtMs = NowMs();
  if (patterns.empty()) return result;
  std::vector<std::string> normalized_patterns;
  normalized_patterns.reserve(patterns.size());
  for (const std::string& pattern : patterns) {
    std::string value = NormalizePattern(pattern);
    if (!value.empty()) normalized_patterns.push_back(std::move(value));
  }
  if (normalized_patterns.empty()) return result;
  if (historySinceMs <= 0) historySinceMs = result.startedAtMs - 60000;

  std::unordered_set<std::string> seen;
  auto add_item = [&](const std::string& raw_host, const std::string& url,
                      const std::string& title, const std::string& source,
                      int64_t ts_ms, const std::string& browser) {
    if (result.items.size() >= kMaxItems) return;
    const std::string host = NormalizeHostValue(raw_host);
    if (!ValidHostValue(host)) return;
    const std::string rule = MatchHostNormalized(host, normalized_patterns);
    if (rule.empty()) return;
    const std::string key = source + "|" + host;
    if (!seen.insert(key).second) return;
    Item item;
    item.host = host;
    item.url = url.size() > 600 ? url.substr(0, 600) : url;
    item.title = title.size() > 200 ? title.substr(0, 200) : title;
    item.source = source;
    item.pattern = rule;
    item.browser = browser;
    item.tsMs = ts_ms > 0 ? ts_ms : result.startedAtMs;
    result.items.push_back(std::move(item));
  };

  // Browser history: Chromium-family databases store microseconds since 1601;
  // Firefox stores microseconds since the Unix epoch.
  for (const BrowserHistorySource& source : ChromiumHistorySources()) {
    if (result.items.size() >= kMaxItems) break;
    for (const HistoryRow& row : ReadChromiumHistory(NarrowPath(source.path), historySinceMs)) {
      if (result.items.size() >= kMaxItems) break;
      if (row.tsMs > 0 && row.tsMs < historySinceMs) continue;
      const std::string url_host = HostFromUrl(row.url);
      if (!url_host.empty()) {
        add_item(url_host, row.url, row.title, "history", row.tsMs, source.browser);
      }
      for (const std::string& host : ExtractHosts(row.title)) {
        if (result.items.size() >= kMaxItems) break;
        if (host == url_host) continue;
        add_item(host, row.url, row.title, "history", row.tsMs, source.browser);
      }
    }
  }
  for (const BrowserHistorySource& source : FirefoxHistorySources()) {
    if (result.items.size() >= kMaxItems) break;
    for (const HistoryRow& row : ReadFirefoxHistory(NarrowPath(source.path), historySinceMs)) {
      if (result.items.size() >= kMaxItems) break;
      if (row.tsMs > 0 && row.tsMs < historySinceMs) continue;
      const std::string url_host = HostFromUrl(row.url);
      if (!url_host.empty()) {
        add_item(url_host, row.url, row.title, "history", row.tsMs, source.browser);
      }
      for (const std::string& host : ExtractHosts(row.title)) {
        if (result.items.size() >= kMaxItems) break;
        if (host == url_host) continue;
        add_item(host, row.url, row.title, "history", row.tsMs, source.browser);
      }
    }
  }

  // DNS cache catches private/incognito browsing where history may be absent.
  if (result.items.size() < kMaxItems) {
    for (const std::string& host : ReadDnsCache()) {
      add_item(host, "https://" + host, "", "dns", result.startedAtMs, "");
      if (result.items.size() >= kMaxItems) break;
    }
  }

  // The visible window title can expose a site even before history is flushed.
  if (result.items.size() < kMaxItems) {
    const std::string title = ForegroundWindowTitle();
    if (!title.empty()) {
      for (const std::string& host : ExtractHosts(title)) {
        add_item(host, "https://" + host, title, "window", result.startedAtMs, "");
        if (result.items.size() >= kMaxItems) break;
      }
    }
  }
  return result;
}

}  // namespace WebMonitor
