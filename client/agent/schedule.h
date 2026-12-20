#pragma once
#include <cstdint>
#include <optional>
#include <set>
#include <string>
#include <vector>
#include <nlohmann/json.hpp>

// Offline lock-schedule evaluation, ported from client/src/shared/schedule.js.
// Windows timezone APIs replace Intl.DateTimeFormat; an unknown IANA zone
// falls back to the machine's local timezone.
namespace schedule {

struct ZonedParts {
  int isoDay = 1;  // Monday = 1 ... Sunday = 7
  int minutes = 0; // 0..1439
  int seconds = 0;
  int hour = 0;
  int minute = 0;
};

struct Boundary {
  int64_t at = 0;
  bool locked = false;
};

struct LocalState {
  bool locked = false;
  std::string source = "none";
  nlohmann::json scheduleId = nullptr;
  nlohmann::json scheduleName = nullptr;
  nlohmann::json overrideState = nullptr;
  nlohmann::json overrideUntil = nullptr;
  nlohmann::json nextChangeAt = nullptr;
  nlohmann::json nextLocked = nullptr;
};

std::set<int> ParseDays(const nlohmann::json& raw);
std::optional<int> ParseHHMM(const std::string& value);
ZonedParts ZonedPartsFor(int64_t ms, const std::string& timeZone);

// Keep only schedules that apply to this device. A missing/empty deviceIds
// list (or a non-array value) means the schedule applies to every device.
// Older servers sent schedules without deviceIds, so those stay global.
nlohmann::json SchedulesForDevice(const nlohmann::json& schedules, const std::string& deviceId);

bool AnyScheduleActive(const nlohmann::json& schedules, int64_t nowMs, const std::string& timeZone);
std::optional<Boundary> NextBoundary(const nlohmann::json& schedules, int64_t nowMs, const std::string& timeZone);
std::optional<Boundary> NextLockStart(const nlohmann::json& schedules, int64_t nowMs, const std::string& timeZone);

LocalState ComputeLocalState(const nlohmann::json& schedules, const std::string& overrideState,
                             const std::string& overrideUntil, int64_t nowMs, const std::string& timeZone);

// The active schedule's id/name (latest start first), or null when none.
nlohmann::json ActiveScheduleSummary(const nlohmann::json& schedules, int64_t nowMs, const std::string& timeZone);

}  // namespace schedule
