#include "util.h"

#include <objbase.h>

#include <algorithm>
#include <chrono>
#include <cstdio>
#include <cstdlib>
#include <vector>

std::wstring Utf8ToWide(const std::string& text) {
  if (text.empty()) return std::wstring();
  int len = MultiByteToWideChar(CP_UTF8, 0, text.data(), static_cast<int>(text.size()), nullptr, 0);
  if (len <= 0) return std::wstring();
  std::wstring out(static_cast<size_t>(len), L'\0');
  MultiByteToWideChar(CP_UTF8, 0, text.data(), static_cast<int>(text.size()), out.data(), len);
  return out;
}

std::string WideToUtf8(const std::wstring& text) {
  if (text.empty()) return std::string();
  int len = WideCharToMultiByte(CP_UTF8, 0, text.data(), static_cast<int>(text.size()), nullptr, 0, nullptr, nullptr);
  if (len <= 0) return std::string();
  std::string out(static_cast<size_t>(len), '\0');
  WideCharToMultiByte(CP_UTF8, 0, text.data(), static_cast<int>(text.size()), out.data(), len, nullptr, nullptr);
  return out;
}

std::string GetEnvUtf8(const wchar_t* name) {
  return WideToUtf8(GetEnvWide(name));
}

std::wstring GetEnvWide(const wchar_t* name) {
  DWORD need = GetEnvironmentVariableW(name, nullptr, 0);
  if (need == 0) return std::wstring();
  std::wstring out(need, L'\0');
  DWORD got = GetEnvironmentVariableW(name, out.data(), need);
  if (got == 0) return std::wstring();
  out.resize(got);
  return out;
}

std::string TrimAscii(const std::string& value) {
  size_t begin = 0, end = value.size();
  auto isSpace = [](unsigned char c) { return c == ' ' || c == '\t' || c == '\r' || c == '\n'; };
  while (begin < end && isSpace(static_cast<unsigned char>(value[begin]))) ++begin;
  while (end > begin && isSpace(static_cast<unsigned char>(value[end - 1]))) --end;
  return value.substr(begin, end - begin);
}

std::string ToLowerAscii(std::string value) {
  for (char& c : value) {
    if (c >= 'A' && c <= 'Z') c = static_cast<char>(c - 'A' + 'a');
  }
  return value;
}

bool StartsWithNoCase(const std::string& value, const std::string& prefix) {
  if (value.size() < prefix.size()) return false;
  for (size_t i = 0; i < prefix.size(); ++i) {
    char a = value[i], b = prefix[i];
    if (a >= 'A' && a <= 'Z') a = static_cast<char>(a - 'A' + 'a');
    if (b >= 'A' && b <= 'Z') b = static_cast<char>(b - 'A' + 'a');
    if (a != b) return false;
  }
  return true;
}

int64_t NowMs() {
  using namespace std::chrono;
  return duration_cast<milliseconds>(system_clock::now().time_since_epoch()).count();
}

uint64_t NowTickMs() {
  return GetTickCount64();
}

// Howard Hinnant's civil-calendar algorithms (public domain).
static int64_t DaysFromCivil(int y, unsigned m, unsigned d) {
  y -= m <= 2;
  const int64_t era = (y >= 0 ? y : y - 399) / 400;
  const unsigned yoe = static_cast<unsigned>(y - era * 400);
  const unsigned doy = (153 * (m + (m > 2 ? -3 : 9)) + 2) / 5 + d - 1;
  const unsigned doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
  return era * 146097 + static_cast<int64_t>(doe) - 719468;
}

static void CivilFromDays(int64_t z, int& y, unsigned& m, unsigned& d) {
  z += 719468;
  const int64_t era = (z >= 0 ? z : z - 146096) / 146097;
  const unsigned doe = static_cast<unsigned>(z - era * 146097);
  const unsigned yoe = (doe - doe / 1460 + doe / 36524 - doe / 146096) / 365;
  y = static_cast<int>(yoe) + static_cast<int>(era * 400);
  const unsigned doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
  const unsigned mp = (5 * doy + 2) / 153;
  d = doy - (153 * mp + 2) / 5 + 1;
  m = mp + (mp < 10 ? 3 : -9);
  y += (m <= 2);
}

static int64_t FloorDiv(int64_t a, int64_t b) {
  int64_t q = a / b;
  if ((a % b != 0) && ((a < 0) != (b < 0))) --q;
  return q;
}

std::string IsoFromMs(int64_t ms) {
  int64_t totalSec = FloorDiv(ms, 1000);
  int millis = static_cast<int>(ms - totalSec * 1000);
  int64_t days = FloorDiv(totalSec, 86400);
  int64_t secOfDay = totalSec - days * 86400;
  int year = 0;
  unsigned month = 0, day = 0;
  CivilFromDays(days, year, month, day);
  int hour = static_cast<int>(secOfDay / 3600);
  int minute = static_cast<int>((secOfDay % 3600) / 60);
  int second = static_cast<int>(secOfDay % 60);
  char buf[64];
  std::snprintf(buf, sizeof(buf), "%04d-%02u-%02uT%02d:%02d:%02d.%03dZ", year, month, day, hour, minute, second, millis);
  return std::string(buf);
}

bool EpochMsToUtcSystemTime(int64_t ms, SYSTEMTIME& out) {
  const int64_t kEpochDeltaMs = 11644473600000LL;  // 1601 -> 1970
  int64_t fileMs = ms + kEpochDeltaMs;
  if (fileMs < 0) return false;
  ULARGE_INTEGER uli;
  uli.QuadPart = static_cast<ULONGLONG>(fileMs) * 10000ULL;
  FILETIME ft;
  ft.dwLowDateTime = uli.LowPart;
  ft.dwHighDateTime = uli.HighPart;
  out = SYSTEMTIME{};
  return FileTimeToSystemTime(&ft, &out) != FALSE;
}

bool ParseIsoMs(const std::string& input, int64_t& outMs) {
  std::string s = TrimAscii(input);
  auto digit = [&](size_t i) { return i < s.size() && s[i] >= '0' && s[i] <= '9'; };
  auto readInt = [&](size_t pos, size_t len, int& v) -> bool {
    if (pos + len > s.size()) return false;
    int n = 0;
    for (size_t i = 0; i < len; ++i) {
      if (!digit(pos + i)) return false;
      n = n * 10 + (s[pos + i] - '0');
    }
    v = n;
    return true;
  };
  int year = 0, month = 0, day = 0;
  if (s.size() < 10) return false;
  if (!readInt(0, 4, year) || s[4] != '-' || !readInt(5, 2, month) || s[7] != '-' || !readInt(8, 2, day)) return false;
  if (month < 1 || month > 12 || day < 1 || day > 31) return false;
  size_t pos = 10;
  int hour = 0, minute = 0, second = 0, millis = 0;
  bool hasZone = false;
  int offsetSec = 0;
  if (pos < s.size() && (s[pos] == 'T' || s[pos] == ' ' || s[pos] == 't')) {
    ++pos;
    if (!readInt(pos, 2, hour) || pos + 3 > s.size() || s[pos + 2] != ':') return false;
    pos += 2;
    ++pos;
    if (!readInt(pos, 2, minute)) return false;
    pos += 2;
    if (pos < s.size() && s[pos] == ':') {
      ++pos;
      if (!readInt(pos, 2, second)) return false;
      pos += 2;
      if (pos < s.size() && (s[pos] == '.' || s[pos] == ',')) {
        ++pos;
        int digits = 0;
        int value = 0;
        while (pos < s.size() && digit(pos) && digits < 9) {
          if (digits < 3) value = value * 10 + (s[pos] - '0');
          ++digits;
          ++pos;
        }
        while (digits < 3) {
          value *= 10;
          ++digits;
        }
        millis = value;
        if (pos < s.size() && digit(pos)) {
          // More than 9 fractional digits are extremely unusual; reject.
          return false;
        }
      }
    }
    if (hour < 0 || hour > 24 || minute < 0 || minute > 59 || second < 0 || second > 60) return false;
    if (hour == 24 && (minute != 0 || second != 0 || millis != 0)) return false;
    if (pos < s.size()) {
      char z = s[pos];
      if (z == 'Z' || z == 'z') {
        hasZone = true;
        offsetSec = 0;
        ++pos;
      } else if (z == '+' || z == '-') {
        hasZone = true;
        int sign = z == '-' ? -1 : 1;
        ++pos;
        int oh = 0, om = 0;
        if (pos + 2 > s.size()) return false;
        if (!readInt(pos, 2, oh)) return false;
        pos += 2;
        if (pos < s.size() && s[pos] == ':') ++pos;
        if (pos + 2 <= s.size()) {
          if (!readInt(pos, 2, om)) return false;
          pos += 2;
        }
        offsetSec = sign * (oh * 3600 + om * 60);
      } else {
        return false;
      }
    }
  }
  if (pos != s.size()) return false;
  if (year < 1970 || year > 9999) return false;

  if (hasZone) {
    int64_t days = DaysFromCivil(year, static_cast<unsigned>(month), static_cast<unsigned>(day));
    int64_t totalSec = days * 86400 + hour * 3600 + minute * 60 + second - offsetSec;
    outMs = totalSec * 1000 + millis;
    return true;
  }
  // No zone: interpret as local wall-clock time.
  SYSTEMTIME local{};
  local.wYear = static_cast<WORD>(year);
  local.wMonth = static_cast<WORD>(month);
  local.wDay = static_cast<WORD>(day);
  local.wHour = static_cast<WORD>(hour);
  local.wMinute = static_cast<WORD>(minute);
  local.wSecond = static_cast<WORD>(second);
  local.wMilliseconds = static_cast<WORD>(millis);
  SYSTEMTIME utc{};
  if (!TzSpecificLocalTimeToSystemTime(nullptr, &local, &utc)) return false;
  FILETIME ft{};
  if (!SystemTimeToFileTime(&utc, &ft)) return false;
  ULARGE_INTEGER uli;
  uli.LowPart = ft.dwLowDateTime;
  uli.HighPart = ft.dwHighDateTime;
  outMs = static_cast<int64_t>(uli.QuadPart / 10000ULL) - 11644473600000LL;
  return true;
}

std::string Base64Encode(const unsigned char* data, size_t len) {
  static const char kTable[] = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  if (data == nullptr || len == 0) return std::string();
  std::string out;
  out.reserve(((len + 2) / 3) * 4);
  size_t i = 0;
  for (; i + 3 <= len; i += 3) {
    uint32_t n = (static_cast<uint32_t>(data[i]) << 16) | (static_cast<uint32_t>(data[i + 1]) << 8) | data[i + 2];
    out.push_back(kTable[(n >> 18) & 63]);
    out.push_back(kTable[(n >> 12) & 63]);
    out.push_back(kTable[(n >> 6) & 63]);
    out.push_back(kTable[n & 63]);
  }
  if (i < len) {
    uint32_t n = static_cast<uint32_t>(data[i]) << 16;
    if (i + 1 < len) n |= static_cast<uint32_t>(data[i + 1]) << 8;
    out.push_back(kTable[(n >> 18) & 63]);
    out.push_back(kTable[(n >> 12) & 63]);
    out.push_back(i + 1 < len ? kTable[(n >> 6) & 63] : '=');
    out.push_back('=');
  }
  return out;
}

std::string NewUuid() {
  GUID guid{};
  if (FAILED(CoCreateGuid(&guid))) {
    // Extremely unlikely; fall back to a timestamp/random-ish value that is
    // still unique enough for a request id.
    char buf[64];
    std::snprintf(buf, sizeof(buf), "req-%016llx-%08x", static_cast<unsigned long long>(NowMs()), static_cast<unsigned>(GetCurrentProcessId()));
    return std::string(buf);
  }
  char buf[64];
  std::snprintf(buf, sizeof(buf),
                "%08lx-%04x-%04x-%02x%02x-%02x%02x%02x%02x%02x%02x",
                static_cast<unsigned long>(guid.Data1), static_cast<unsigned>(guid.Data2),
                static_cast<unsigned>(guid.Data3), static_cast<unsigned>(guid.Data4[0]),
                static_cast<unsigned>(guid.Data4[1]), static_cast<unsigned>(guid.Data4[2]),
                static_cast<unsigned>(guid.Data4[3]), static_cast<unsigned>(guid.Data4[4]),
                static_cast<unsigned>(guid.Data4[5]), static_cast<unsigned>(guid.Data4[6]),
                static_cast<unsigned>(guid.Data4[7]));
  return ToLowerAscii(std::string(buf));
}
