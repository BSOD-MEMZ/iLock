#include "schedule.h"

#include "util.h"

#include <algorithm>
#include <cmath>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <cwchar>
#include <mutex>
#include <unordered_map>

namespace {

// ---------------------------------------------------------------- timezone --
struct TzCacheEntry {
  bool attempted = false;
  bool usable = false;
  DYNAMIC_TIME_ZONE_INFORMATION info{};
};

std::mutex g_tzMutex;
std::unordered_map<std::string, TzCacheEntry> g_tzCache;

const wchar_t* MapIanaToWindows(const std::string& tz) {
  static const std::unordered_map<std::string, const wchar_t*> kMap = {
      {"Asia/Shanghai", L"China Standard Time"},
      {"Asia/Chongqing", L"China Standard Time"},
      {"Asia/Harbin", L"China Standard Time"},
      {"Asia/Hong_Kong", L"China Standard Time"},
      {"Asia/Macau", L"China Standard Time"},
      {"Asia/Urumqi", L"China Standard Time"},
      {"Asia/Taipei", L"Taipei Standard Time"},
      {"Asia/Tokyo", L"Tokyo Standard Time"},
      {"Asia/Seoul", L"Korea Standard Time"},
      {"Asia/Singapore", L"Singapore Standard Time"},
      {"Asia/Kuala_Lumpur", L"Singapore Standard Time"},
      {"Asia/Manila", L"Singapore Standard Time"},
      {"Asia/Bangkok", L"SE Asia Standard Time"},
      {"Asia/Jakarta", L"SE Asia Standard Time"},
      {"Asia/Ho_Chi_Minh", L"SE Asia Standard Time"},
      {"Asia/Saigon", L"SE Asia Standard Time"},
      {"Asia/Phnom_Penh", L"SE Asia Standard Time"},
      {"Asia/Vientiane", L"SE Asia Standard Time"},
      {"Asia/Yangon", L"Myanmar Standard Time"},
      {"Asia/Rangoon", L"Myanmar Standard Time"},
      {"Asia/Kolkata", L"India Standard Time"},
      {"Asia/Calcutta", L"India Standard Time"},
      {"Asia/Dubai", L"Arabian Standard Time"},
      {"Asia/Muscat", L"Arabian Standard Time"},
      {"Asia/Karachi", L"Pakistan Standard Time"},
      {"Asia/Dhaka", L"Bangladesh Standard Time"},
      {"Asia/Kathmandu", L"Nepal Standard Time"},
      {"Asia/Colombo", L"Sri Lanka Standard Time"},
      {"Asia/Tehran", L"Iran Standard Time"},
      {"Asia/Jerusalem", L"Israel Standard Time"},
      {"Asia/Riyadh", L"Arab Standard Time"},
      {"Asia/Kuwait", L"Arab Standard Time"},
      {"Asia/Baghdad", L"Arabic Standard Time"},
      {"Asia/Almaty", L"Central Asia Standard Time"},
      {"Asia/Bishkek", L"Central Asia Standard Time"},
      {"Asia/Tashkent", L"West Asia Standard Time"},
      {"Asia/Ashgabat", L"West Asia Standard Time"},
      {"Asia/Yekaterinburg", L"Ekaterinburg Standard Time"},
      {"Asia/Omsk", L"Omsk Standard Time"},
      {"Asia/Novosibirsk", L"N. Central Asia Standard Time"},
      {"Asia/Krasnoyarsk", L"North Asia Standard Time"},
      {"Asia/Irkutsk", L"North Asia East Standard Time"},
      {"Asia/Yakutsk", L"Yakutsk Standard Time"},
      {"Asia/Vladivostok", L"Vladivostok Standard Time"},
      {"Asia/Magadan", L"Magadan Standard Time"},
      {"Asia/Kamchatka", L"Kamchatka Standard Time"},
      {"Europe/London", L"GMT Standard Time"},
      {"Europe/Dublin", L"GMT Standard Time"},
      {"Europe/Lisbon", L"GMT Standard Time"},
      {"Europe/Paris", L"Romance Standard Time"},
      {"Europe/Madrid", L"Romance Standard Time"},
      {"Europe/Brussels", L"Romance Standard Time"},
      {"Europe/Copenhagen", L"Romance Standard Time"},
      {"Europe/Berlin", L"W. Europe Standard Time"},
      {"Europe/Amsterdam", L"W. Europe Standard Time"},
      {"Europe/Rome", L"W. Europe Standard Time"},
      {"Europe/Vienna", L"W. Europe Standard Time"},
      {"Europe/Zurich", L"W. Europe Standard Time"},
      {"Europe/Stockholm", L"W. Europe Standard Time"},
      {"Europe/Oslo", L"W. Europe Standard Time"},
      {"Europe/Prague", L"Central Europe Standard Time"},
      {"Europe/Warsaw", L"Central Europe Standard Time"},
      {"Europe/Budapest", L"Central Europe Standard Time"},
      {"Europe/Belgrade", L"Central Europe Standard Time"},
      {"Europe/Bratislava", L"Central Europe Standard Time"},
      {"Europe/Ljubljana", L"Central Europe Standard Time"},
      {"Europe/Athens", L"GTB Standard Time"},
      {"Europe/Bucharest", L"GTB Standard Time"},
      {"Europe/Sofia", L"FLE Standard Time"},
      {"Europe/Helsinki", L"FLE Standard Time"},
      {"Europe/Kyiv", L"FLE Standard Time"},
      {"Europe/Kiev", L"FLE Standard Time"},
      {"Europe/Riga", L"FLE Standard Time"},
      {"Europe/Tallinn", L"FLE Standard Time"},
      {"Europe/Vilnius", L"FLE Standard Time"},
      {"Europe/Moscow", L"Russian Standard Time"},
      {"Europe/Istanbul", L"Turkey Standard Time"},
      {"America/New_York", L"Eastern Standard Time"},
      {"America/Toronto", L"Eastern Standard Time"},
      {"America/Detroit", L"Eastern Standard Time"},
      {"US/Eastern", L"Eastern Standard Time"},
      {"America/Chicago", L"Central Standard Time"},
      {"America/Winnipeg", L"Central Standard Time"},
      {"US/Central", L"Central Standard Time"},
      {"America/Denver", L"Mountain Standard Time"},
      {"America/Edmonton", L"Mountain Standard Time"},
      {"America/Phoenix", L"US Mountain Standard Time"},
      {"America/Los_Angeles", L"Pacific Standard Time"},
      {"America/Vancouver", L"Pacific Standard Time"},
      {"US/Pacific", L"Pacific Standard Time"},
      {"America/Anchorage", L"Alaskan Standard Time"},
      {"Pacific/Honolulu", L"Hawaiian Standard Time"},
      {"America/Halifax", L"Atlantic Standard Time"},
      {"America/St_Johns", L"Newfoundland Standard Time"},
      {"America/Mexico_City", L"Central Standard Time (Mexico)"},
      {"America/Monterrey", L"Central Standard Time (Mexico)"},
      {"America/Bogota", L"SA Pacific Standard Time"},
      {"America/Lima", L"SA Pacific Standard Time"},
      {"America/Caracas", L"Venezuela Standard Time"},
      {"America/Sao_Paulo", L"E. South America Standard Time"},
      {"America/Argentina/Buenos_Aires", L"Argentina Standard Time"},
      {"America/Santiago", L"Pacific SA Standard Time"},
      {"America/Guatemala", L"Central America Standard Time"},
      {"America/Panama", L"Central America Standard Time"},
      {"Africa/Cairo", L"Egypt Standard Time"},
      {"Africa/Johannesburg", L"South Africa Standard Time"},
      {"Africa/Lagos", L"W. Central Africa Standard Time"},
      {"Africa/Nairobi", L"E. Africa Standard Time"},
      {"Africa/Casablanca", L"Morocco Standard Time"},
      {"Australia/Sydney", L"AUS Eastern Standard Time"},
      {"Australia/Melbourne", L"AUS Eastern Standard Time"},
      {"Australia/Brisbane", L"E. Australia Standard Time"},
      {"Australia/Perth", L"W. Australia Standard Time"},
      {"Australia/Adelaide", L"Cen. Australia Standard Time"},
      {"Australia/Darwin", L"AUS Central Standard Time"},
      {"Australia/Hobart", L"Tasmania Standard Time"},
      {"Pacific/Auckland", L"New Zealand Standard Time"},
      {"Pacific/Fiji", L"Fiji Standard Time"},
  };
  auto it = kMap.find(tz);
  if (it != kMap.end()) return it->second;
  return nullptr;
}

bool IsUtcAlias(const std::string& tz) {
  return tz == "UTC" || tz == "Etc/UTC" || tz == "Etc/GMT" || tz == "GMT" || tz == "Zulu";
}

bool ReadRegDword(HKEY key, const wchar_t* name, DWORD& out) {
  DWORD type = 0, size = sizeof(DWORD), value = 0;
  if (RegQueryValueExW(key, name, nullptr, &type, reinterpret_cast<LPBYTE>(&value), &size) != ERROR_SUCCESS) return false;
  if (type != REG_DWORD) return false;
  out = value;
  return true;
}

void ReadRegString(HKEY key, const wchar_t* name, WCHAR* dest, size_t cap) {
  dest[0] = 0;
  DWORD type = 0, size = 0;
  if (RegQueryValueExW(key, name, nullptr, &type, nullptr, &size) != ERROR_SUCCESS) return;
  if ((type != REG_SZ && type != REG_EXPAND_SZ) || size == 0) return;
  std::wstring buf(size / sizeof(WCHAR) + 1, L'\0');
  if (RegQueryValueExW(key, name, nullptr, &type, reinterpret_cast<LPBYTE>(buf.data()), &size) != ERROR_SUCCESS) return;
  buf.resize(size / sizeof(WCHAR));
  while (!buf.empty() && buf.back() == L'\0') buf.pop_back();
  std::wcsncpy(dest, buf.c_str(), cap - 1);
  dest[cap - 1] = 0;
}

void ReadRegSystemTime(HKEY key, const wchar_t* name, SYSTEMTIME& out) {
  ZeroMemory(&out, sizeof(out));
  BYTE buf[sizeof(SYSTEMTIME)] = {0};
  DWORD type = 0, size = sizeof(buf);
  if (RegQueryValueExW(key, name, nullptr, &type, buf, &size) != ERROR_SUCCESS) return;
  if (type != REG_BINARY || size < sizeof(SYSTEMTIME)) return;
  std::memcpy(&out, buf, sizeof(SYSTEMTIME));
}

bool LoadWindowsZone(const std::wstring& winId, DYNAMIC_TIME_ZONE_INFORMATION& out) {
  if (winId.empty()) return false;
  const std::wstring sub =
      L"SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion\\Time Zones\\" + winId;
  HKEY key = nullptr;
  if (RegOpenKeyExW(HKEY_LOCAL_MACHINE, sub.c_str(), 0, KEY_READ, &key) != ERROR_SUCCESS) return false;
  ZeroMemory(&out, sizeof(out));
  bool loaded = false;
  // Classic layout: individual Bias / *Start values. Newer Windows builds
  // (and some Server images) only expose a single REG_TZI_FORMAT "TZI" blob.
  DWORD bias = 0;
  if (ReadRegDword(key, L"Bias", bias)) {
    out.Bias = static_cast<LONG>(bias);
    DWORD stdBias = 0, dstBias = 0;
    if (ReadRegDword(key, L"StandardBias", stdBias)) out.StandardBias = static_cast<LONG>(stdBias);
    if (ReadRegDword(key, L"DaylightBias", dstBias)) out.DaylightBias = static_cast<LONG>(dstBias);
    ReadRegSystemTime(key, L"StandardStart", out.StandardDate);
    ReadRegSystemTime(key, L"DaylightStart", out.DaylightDate);
    loaded = true;
  } else {
    BYTE tzi[64] = {0};
    DWORD type = 0, size = sizeof(tzi);
    if (RegQueryValueExW(key, L"TZI", nullptr, &type, tzi, &size) == ERROR_SUCCESS &&
        type == REG_BINARY && size >= 44) {
      LONG fileBias = 0, standardBias = 0, daylightBias = 0;
      SYSTEMTIME standardStart{}, daylightStart{};
      std::memcpy(&fileBias, tzi + 0, sizeof(LONG));
      std::memcpy(&standardBias, tzi + 4, sizeof(LONG));
      std::memcpy(&daylightBias, tzi + 8, sizeof(LONG));
      std::memcpy(&standardStart, tzi + 12, sizeof(SYSTEMTIME));
      std::memcpy(&daylightStart, tzi + 28, sizeof(SYSTEMTIME));
      out.Bias = fileBias;
      out.StandardBias = standardBias;
      out.DaylightBias = daylightBias;
      out.StandardDate = standardStart;
      out.DaylightDate = daylightStart;
      loaded = true;
    }
  }
  if (!loaded) {
    RegCloseKey(key);
    return false;
  }
  ReadRegString(key, L"StandardName", out.StandardName, 32);
  if (out.StandardName[0] == 0) ReadRegString(key, L"Std", out.StandardName, 32);
  ReadRegString(key, L"DaylightName", out.DaylightName, 32);
  if (out.DaylightName[0] == 0) ReadRegString(key, L"Dlt", out.DaylightName, 32);
  DWORD dynDisabled = 0;
  if (ReadRegDword(key, L"DynamicDaylightTimeDisabled", dynDisabled)) out.DynamicDaylightTimeDisabled = dynDisabled ? TRUE : FALSE;
  std::wstring keyName;
  {
    WCHAR nameBuf[128] = {0};
    DWORD type = 0, size = sizeof(nameBuf);
    if (RegQueryValueExW(key, L"TimeZoneKeyName", nullptr, &type, reinterpret_cast<LPBYTE>(nameBuf), &size) == ERROR_SUCCESS &&
        (type == REG_SZ || type == REG_EXPAND_SZ) && nameBuf[0])
      keyName = nameBuf;
  }
  if (keyName.empty()) keyName = winId;
  std::wcsncpy(out.TimeZoneKeyName, keyName.c_str(), 127);
  out.TimeZoneKeyName[127] = 0;
  RegCloseKey(key);
  return true;
}

bool GetZoneInfo(const std::string& tz, DYNAMIC_TIME_ZONE_INFORMATION& out) {
  if (tz.empty()) return false;
  std::lock_guard<std::mutex> lock(g_tzMutex);
  auto it = g_tzCache.find(tz);
  if (it == g_tzCache.end()) {
    TzCacheEntry entry;
    entry.attempted = true;
    const wchar_t* mapped = MapIanaToWindows(tz);
    if (mapped != nullptr) entry.usable = LoadWindowsZone(mapped, entry.info);
    if (!entry.usable) {
      // Allow the config to carry a Windows timezone id directly.
      std::wstring wide = Utf8ToWide(tz);
      if (!wide.empty()) entry.usable = LoadWindowsZone(wide, entry.info);
    }
    it = g_tzCache.emplace(tz, entry).first;
  }
  if (!it->second.usable) return false;
  out = it->second.info;
  return true;
}

schedule::ZonedParts PartsFromSystemTime(const SYSTEMTIME& st) {
  schedule::ZonedParts parts;
  parts.isoDay = st.wDayOfWeek == 0 ? 7 : static_cast<int>(st.wDayOfWeek);
  parts.hour = st.wHour;
  parts.minute = st.wMinute;
  parts.seconds = st.wSecond;
  parts.minutes = static_cast<int>(st.wHour) * 60 + static_cast<int>(st.wMinute);
  return parts;
}

// ------------------------------------------------------------------ helpers --
struct Prepared {
  nlohmann::json id = nullptr;
  std::string name;
  int startMin = -1;
  int endMin = -1;
  std::set<int> days;
  bool usable = false;
};

bool JsonDisabled(const nlohmann::json& v) {
  if (v.is_boolean() && !v.get<bool>()) return true;
  if (v.is_number() && v.get<double>() == 0.0) return true;
  return false;
}

std::string NumberToString(double value) {
  if (value == std::floor(value) && std::fabs(value) < 1e15) {
    char buf[64];
    std::snprintf(buf, sizeof(buf), "%.0f", value);
    return std::string(buf);
  }
  char buf[64];
  std::snprintf(buf, sizeof(buf), "%.17g", value);
  return std::string(buf);
}

std::string PickTime(const nlohmann::json& raw, const char* primary, const char* secondary) {
  for (const char* key : {primary, secondary}) {
    if (!raw.contains(key)) continue;
    const auto& v = raw[key];
    if (v.is_string()) {
      if (!v.get<std::string>().empty()) return v.get<std::string>();
    } else if (v.is_number()) {
      double num = v.get<double>();
      if (num != 0.0 && std::isfinite(num)) return NumberToString(num);
    } else if (v.is_boolean() && v.get<bool>()) {
      return "true";  // will fail HH:MM parsing; matches a truthy but useless value
    }
  }
  return std::string();
}

std::vector<Prepared> Prepare(const nlohmann::json& schedules) {
  std::vector<Prepared> out;
  if (!schedules.is_array()) return out;
  for (const auto& raw : schedules) {
    if (!raw.is_object()) continue;
    if (raw.contains("enabled") && JsonDisabled(raw["enabled"])) continue;
    Prepared p;
    p.id = raw.contains("id") && !raw["id"].is_null() ? raw["id"] : nlohmann::json(nullptr);
    if (raw.contains("name") && raw["name"].is_string()) p.name = raw["name"].get<std::string>();
    auto startMin = schedule::ParseHHMM(PickTime(raw, "startTime", "start_time"));
    auto endMin = schedule::ParseHHMM(PickTime(raw, "endTime", "end_time"));
    if (!startMin || !endMin) continue;
    p.startMin = *startMin;
    p.endMin = *endMin;
    p.days = schedule::ParseDays(raw.contains("days") ? raw["days"] : nlohmann::json(nullptr));
    if (p.days.empty()) continue;
    p.usable = true;
    out.push_back(std::move(p));
  }
  return out;
}

bool WindowActiveOn(const Prepared& s, bool dayOffset, const schedule::ZonedParts& today) {
  const int curMin = today.minutes;
  const int curDay = today.isoDay;
  const bool sameDayStart = s.days.count(curDay) > 0;
  const bool crosses = s.startMin >= s.endMin;
  if (!crosses && s.startMin < s.endMin) {
    return sameDayStart && curMin >= s.startMin && curMin < s.endMin;
  }
  if (sameDayStart && curMin >= s.startMin) return true;
  if (dayOffset) {
    const int yesterday = curDay == 1 ? 7 : curDay - 1;
    return s.days.count(yesterday) > 0 && curMin < s.endMin;
  }
  return false;
}

bool AnyActive(const std::vector<Prepared>& list, const schedule::ZonedParts& parts) {
  for (const auto& s : list) {
    if (WindowActiveOn(s, true, parts)) return true;
  }
  return false;
}

bool JsonValueGreater(const nlohmann::json& a, const nlohmann::json& b) {
  if (a.is_number() && b.is_number()) return a.get<double>() > b.get<double>();
  if (a.is_string() && b.is_string()) return a.get<std::string>() > b.get<std::string>();
  return a.dump() > b.dump();
}

std::vector<const Prepared*> ActiveList(const std::vector<Prepared>& list, const schedule::ZonedParts& parts) {
  std::vector<const Prepared*> active;
  for (const auto& s : list) {
    if (WindowActiveOn(s, true, parts)) active.push_back(&s);
  }
  std::sort(active.begin(), active.end(), [](const Prepared* a, const Prepared* b) {
    if (a->startMin != b->startMin) return a->startMin > b->startMin;
    return JsonValueGreater(a->id, b->id);
  });
  return active;
}

}  // namespace

namespace schedule {

std::set<int> ParseDays(const nlohmann::json& raw) {
  std::set<int> out;
  if (raw.is_null()) return out;
  auto addNumericLike = [&](const nlohmann::json& v) {
    double n = 0.0;
    bool has = false;
    if (v.is_number()) {
      n = v.get<double>();
      has = true;
    } else if (v.is_boolean()) {
      n = v.get<bool>() ? 1.0 : 0.0;
      has = true;
    } else if (v.is_string()) {
      std::string s = TrimAscii(v.get<std::string>());
      if (s.empty()) {
        n = 0.0;
        has = true;
      } else {
        char* end = nullptr;
        errno = 0;
        n = std::strtod(s.c_str(), &end);
        if (end != nullptr && *end == '\0' && errno == 0) has = true;
      }
    } else if (v.is_null()) {
      n = 0.0;
      has = true;
    }
    if (has && std::isfinite(n) && n == std::floor(n) && n >= 1 && n <= 7) {
      out.insert(static_cast<int>(n));
    }
  };

  if (raw.is_array()) {
    for (const auto& d : raw) addNumericLike(d);
    return out;
  }
  if (raw.is_number()) {
    long long bits = 0;
    if (raw.is_number_unsigned()) {
      bits = static_cast<long long>(raw.get<unsigned long long>());
    } else {
      double d = raw.get<double>();
      if (!std::isfinite(d)) return out;
      bits = static_cast<long long>(static_cast<int32_t>(static_cast<int64_t>(d)));
    }
    for (int i = 0; i < 7; ++i) {
      if (bits & (1LL << i)) out.insert(i + 1);
    }
    return out;
  }
  if (!raw.is_string()) return out;
  std::string text;
  for (char c : raw.get<std::string>()) {
    if (c == ' ' || c == '\t' || c == '\r' || c == '\n') continue;
    text.push_back(c);
  }
  size_t pos = 0;
  while (pos <= text.size()) {
    size_t comma = text.find(',', pos);
    std::string part = comma == std::string::npos ? text.substr(pos) : text.substr(pos, comma - pos);
    if (!part.empty()) {
      size_t dash = part.find('-');
      auto parseWhole = [](const std::string& s, int& value) -> bool {
        if (s.empty()) return false;
        char* end = nullptr;
        errno = 0;
        double d = std::strtod(s.c_str(), &end);
        if (end == nullptr || *end != '\0' || errno != 0 || !std::isfinite(d)) return false;
        if (d != std::floor(d)) return false;
        value = static_cast<int>(d);
        return true;
      };
      if (dash != std::string::npos) {
        int a = 0, b = 0;
        if (parseWhole(part.substr(0, dash), a) && parseWhole(part.substr(dash + 1), b)) {
          int lo = std::min(a, b), hi = std::max(a, b);
          for (int d = lo; d <= hi; ++d) {
            if (d >= 1 && d <= 7) out.insert(d);
          }
        }
      } else {
        int n = 0;
        if (parseWhole(part, n) && n >= 1 && n <= 7) out.insert(n);
      }
    }
    if (comma == std::string::npos) break;
    pos = comma + 1;
  }
  return out;
}

std::optional<int> ParseHHMM(const std::string& value) {
  size_t colon = value.find(':');
  if (colon == std::string::npos) return std::nullopt;
  size_t colon2 = value.find(':', colon + 1);
  std::string hs = TrimAscii(value.substr(0, colon));
  std::string ms = TrimAscii(value.substr(colon + 1, colon2 == std::string::npos ? std::string::npos : colon2 - colon - 1));
  auto toInt = [](const std::string& s, int& out) -> bool {
    if (s.empty()) return false;
    for (char c : s) {
      if (c < '0' || c > '9') return false;
    }
    long long v = 0;
    for (char c : s) {
      v = v * 10 + (c - '0');
      if (v > 100000) return false;
    }
    out = static_cast<int>(v);
    return true;
  };
  int h = 0, m = 0;
  if (!toInt(hs, h) || !toInt(ms, m)) return std::nullopt;
  if (h < 0 || h > 24 || m < 0 || m > 59) return std::nullopt;
  if (h == 24 && m != 0) return std::nullopt;
  return h * 60 + m;
}

ZonedParts ZonedPartsFor(int64_t ms, const std::string& timeZone) {
  SYSTEMTIME utc{};
  if (!EpochMsToUtcSystemTime(ms, utc)) {
    return ZonedParts{};
  }
  if (IsUtcAlias(timeZone)) return PartsFromSystemTime(utc);

  SYSTEMTIME local{};
  BOOL ok = FALSE;
  DYNAMIC_TIME_ZONE_INFORMATION info{};
  if (GetZoneInfo(timeZone, info)) {
    ok = SystemTimeToTzSpecificLocalTimeEx(&info, &utc, &local);
  }
  if (!ok) {
    // Unmapped zone (or Windows API failure): behave like Intl with an invalid
    // timeZone, i.e. use the machine's local timezone.
    ok = SystemTimeToTzSpecificLocalTime(nullptr, &utc, &local);
  }
  if (!ok) {
    return PartsFromSystemTime(utc);
  }
  return PartsFromSystemTime(local);
}

nlohmann::json SchedulesForDevice(const nlohmann::json& schedules, const std::string& deviceId) {
  nlohmann::json out = nlohmann::json::array();
  if (!schedules.is_array()) return out;
  for (const auto& raw : schedules) {
    if (!raw.is_object()) continue;
    bool applies = true;
    auto it = raw.find("deviceIds");
    if (it != raw.end() && it->is_array() && !it->empty()) {
      applies = false;
      if (!deviceId.empty()) {
        for (const auto& id : *it) {
          if (id.is_string()) {
            if (id.get<std::string>() == deviceId) {
              applies = true;
              break;
            }
          } else if (id.is_number_integer()) {
            if (NumberToString(id.get<double>()) == deviceId) {
              applies = true;
              break;
            }
          }
        }
      }
    }
    if (applies) out.push_back(raw);
  }
  return out;
}

bool AnyScheduleActive(const nlohmann::json& schedules, int64_t nowMs, const std::string& timeZone) {
  auto list = Prepare(schedules);
  if (list.empty()) return false;
  return AnyActive(list, ZonedPartsFor(nowMs, timeZone));
}

std::optional<Boundary> NextBoundary(const nlohmann::json& schedules, int64_t nowMs, const std::string& timeZone) {
  auto list = Prepare(schedules);
  if (list.empty()) return std::nullopt;
  const bool current = AnyActive(list, ZonedPartsFor(nowMs, timeZone));
  const int64_t start = (nowMs / 60000) * 60000;
  for (int i = 1; i <= 8 * 24 * 60; ++i) {
    const int64_t at = start + static_cast<int64_t>(i) * 60000;
    const bool active = AnyActive(list, ZonedPartsFor(at, timeZone));
    if (active != current) return Boundary{at, active};
  }
  return std::nullopt;
}

std::optional<Boundary> NextLockStart(const nlohmann::json& schedules, int64_t nowMs, const std::string& timeZone) {
  auto list = Prepare(schedules);
  if (list.empty()) return std::nullopt;
  const int64_t start = (nowMs / 60000) * 60000;
  bool previous = AnyActive(list, ZonedPartsFor(start, timeZone));
  for (int i = 1; i <= 8 * 24 * 60; ++i) {
    const int64_t at = start + static_cast<int64_t>(i) * 60000;
    const bool active = AnyActive(list, ZonedPartsFor(at, timeZone));
    if (active && !previous) return Boundary{at, true};
    previous = active;
  }
  return std::nullopt;
}

nlohmann::json ActiveScheduleSummary(const nlohmann::json& schedules, int64_t nowMs, const std::string& timeZone) {
  auto list = Prepare(schedules);
  if (list.empty()) return nullptr;
  auto active = ActiveList(list, ZonedPartsFor(nowMs, timeZone));
  if (active.empty()) return nullptr;
  nlohmann::json out = nlohmann::json::object();
  out["id"] = active[0]->id;
  out["name"] = active[0]->name;
  return out;
}

LocalState ComputeLocalState(const nlohmann::json& schedules, const std::string& overrideState,
                             const std::string& overrideUntil, int64_t nowMs, const std::string& timeZone) {
  LocalState result;
  const bool hasOverrideUntil = !overrideUntil.empty();
  int64_t until = 0;
  bool untilValid = false;
  if (hasOverrideUntil) {
    untilValid = ParseIsoMs(overrideUntil, until);
  }
  auto untilActive = [&]() -> bool { return untilValid && until > nowMs; };

  if (overrideState == "lock" && (!hasOverrideUntil || untilActive())) {
    result.locked = true;
    result.source = "manual";
    result.overrideState = "lock";
    result.overrideUntil = hasOverrideUntil ? nlohmann::json(overrideUntil) : nlohmann::json(nullptr);
    result.nextChangeAt = hasOverrideUntil && untilValid ? nlohmann::json(IsoFromMs(until)) : nlohmann::json(nullptr);
    result.nextLocked = nullptr;
    return result;
  }
  if (overrideState == "unlock" && (!hasOverrideUntil || untilActive())) {
    result.locked = false;
    result.source = "manual";
    result.overrideState = "unlock";
    result.overrideUntil = hasOverrideUntil ? nlohmann::json(overrideUntil) : nlohmann::json(nullptr);
    bool hasNext = false;
    int64_t nextAt = 0;
    if (hasOverrideUntil) {
      if (AnyScheduleActive(schedules, until, timeZone)) {
        hasNext = true;
        nextAt = until;
      } else {
        auto b = NextLockStart(schedules, std::max(nowMs, until), timeZone);
        if (b) {
          hasNext = true;
          nextAt = b->at;
        }
      }
    } else {
      auto b = NextLockStart(schedules, nowMs, timeZone);
      if (b) {
        hasNext = true;
        nextAt = b->at;
      }
    }
    result.nextChangeAt = hasNext ? nlohmann::json(IsoFromMs(nextAt)) : nlohmann::json(nullptr);
    result.nextLocked = hasNext ? nlohmann::json(true) : nlohmann::json(nullptr);
    return result;
  }

  if (!overrideState.empty() && overrideState != "lock" && overrideState != "unlock") {
    // Unknown override values are ignored, as in the old client.
  }
  auto active = ActiveScheduleSummary(schedules, nowMs, timeZone);
  auto boundary = NextBoundary(schedules, nowMs, timeZone);
  if (!active.is_null()) {
    result.locked = true;
    result.source = "schedule";
    result.scheduleId = active.value("id", nlohmann::json(nullptr));
    std::string name = active.value("name", std::string());
    result.scheduleName = name.empty() ? nlohmann::json(nullptr) : nlohmann::json(name);
    result.nextChangeAt = boundary ? nlohmann::json(IsoFromMs(boundary->at)) : nlohmann::json(nullptr);
    result.nextLocked = boundary ? nlohmann::json(boundary->locked) : nlohmann::json(nullptr);
    return result;
  }
  result.locked = false;
  result.source = "none";
  result.nextChangeAt = boundary ? nlohmann::json(IsoFromMs(boundary->at)) : nlohmann::json(nullptr);
  result.nextLocked = boundary ? nlohmann::json(boundary->locked) : nlohmann::json(nullptr);
  return result;
}

}  // namespace schedule
