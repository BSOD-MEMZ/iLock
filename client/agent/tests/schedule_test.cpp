// Unit tests for the ported schedule / lock-state math.
// Mirrors the old client's client/tests/shared.test.js schedule cases and adds
// timezone / date parsing checks. Build and run with build.ps1 -Tests.
#include "../schedule.h"
#include "../util.h"

#include <chrono>
#include <cstdio>
#include <string>

static int g_failures = 0;
static int g_checks = 0;

#define CHECK(cond)                                                              \
  do {                                                                           \
    ++g_checks;                                                                  \
    if (!(cond)) {                                                               \
      ++g_failures;                                                              \
      std::printf("FAIL %s:%d: %s\n", __FILE__, __LINE__, #cond);                \
    }                                                                            \
  } while (0)

#define CHECK_STR(actual, expected)                                              \
  do {                                                                           \
    std::string _ilock_actual = (actual);                                        \
    std::string _ilock_expected = (expected);                                    \
    ++g_checks;                                                                  \
    if (_ilock_actual != _ilock_expected) {                                      \
      ++g_failures;                                                              \
      std::printf("FAIL %s:%d: got \"%s\" expected \"%s\"\n", __FILE__, __LINE__, _ilock_actual.c_str(), _ilock_expected.c_str()); \
    }                                                                            \
  } while (0)

static std::string OptString(const nlohmann::json& v) {
  return v.is_string() ? v.get<std::string>() : std::string();
}

static std::string NextChange(const schedule::LocalState& s) { return OptString(s.nextChangeAt); }
static std::string OverrideStr(const schedule::LocalState& s) { return OptString(s.overrideState); }
static std::string UntilStr(const schedule::LocalState& s) { return OptString(s.overrideUntil); }

int main() {
  using nlohmann::json;
  std::setvbuf(stdout, nullptr, _IONBF, 0);
  const std::string tz = "Asia/Shanghai";
  try {

  // ---------------------------------------------------------- parse helpers
  {
    auto d = schedule::ParseDays("1,2,3,4,5");
    CHECK((d == std::set<int>{1, 2, 3, 4, 5}));
    auto d2 = schedule::ParseDays("1-3");
    CHECK((d2 == std::set<int>{1, 2, 3}));
    auto d3 = schedule::ParseDays(json::array({1, 2, 3, 4, 5}));
    CHECK((d3 == std::set<int>{1, 2, 3, 4, 5}));
    auto d4 = schedule::ParseDays(31);
    CHECK((d4 == std::set<int>{1, 2, 3, 4, 5}));
    auto d5 = schedule::ParseDays("1-5,7");
    CHECK((d5 == std::set<int>{1, 2, 3, 4, 5, 7}));
    auto d6 = schedule::ParseDays(" 5 - 3 , 0, 8, x");
    CHECK((d6 == std::set<int>{3, 4, 5}));
    auto d7 = schedule::ParseDays(json(nullptr));
    CHECK(d7.empty());
    CHECK(schedule::ParseHHMM("17:00") == 1020);
    CHECK(schedule::ParseHHMM("08:05") == 485);
    CHECK(schedule::ParseHHMM("24:00") == 1440);
    CHECK(!schedule::ParseHHMM("24:30").has_value());
    CHECK(!schedule::ParseHHMM("8").has_value());
    CHECK(!schedule::ParseHHMM("").has_value());
  }

  // ------------------------------------------------------- timezone helpers
  {
    auto p = schedule::ZonedPartsFor(1772443800000LL, tz);  // 2026-03-02T09:30:00Z
    CHECK(p.isoDay == 1);
    CHECK(p.hour == 17);
    CHECK(p.minute == 30);
    CHECK(p.minutes == 1050);

    auto nyWinter = schedule::ZonedPartsFor(1768478400000LL, "America/New_York");  // 2026-01-15T12:00:00Z
    CHECK(nyWinter.hour == 7);
    CHECK(nyWinter.isoDay == 4);
    auto nySummer = schedule::ZonedPartsFor(1784116800000LL, "America/New_York");  // 2026-07-15T12:00:00Z
    CHECK(nySummer.hour == 8);
    // DST switch on 2026-03-08 in New York: 06:59Z is 01:59 EST, 07:00Z is 03:00 EDT.
    auto nyBefore = schedule::ZonedPartsFor(1772953140000LL, "America/New_York");  // 2026-03-08T06:59:00Z
    auto nyAfter = schedule::ZonedPartsFor(1772953200000LL, "America/New_York");   // 2026-03-08T07:00:00Z
    CHECK(nyBefore.hour == 1 && nyBefore.minute == 59);
    CHECK(nyAfter.hour == 3 && nyAfter.minute == 0);
    // Unknown zone silently falls back to local time (no crash, still valid).
    auto unknown = schedule::ZonedPartsFor(1772443800000LL, "Not/AZone");
    CHECK(unknown.hour >= 0 && unknown.hour <= 23);
    CHECK(unknown.isoDay >= 1 && unknown.isoDay <= 7);
    // UTC aliases are exact.
    auto utc = schedule::ZonedPartsFor(1772443800000LL, "UTC");
    CHECK(utc.hour == 9 && utc.minute == 30);
  }

  // ------------------------------------------------------------- ISO dates
  {
    int64_t a = 0, b = 0, c = 0;
    CHECK(ParseIsoMs("2026-03-02T09:30:00.000Z", a));
    CHECK(ParseIsoMs("2026-03-02T17:30:00+08:00", b));
    CHECK(a == b);
    CHECK_STR(IsoFromMs(a), "2026-03-02T09:30:00.000Z");
    CHECK(ParseIsoMs("2026-03-02T09:30:00.123Z", c));
    CHECK(c == a + 123);
    CHECK_STR(IsoFromMs(0), "1970-01-01T00:00:00.000Z");
    CHECK(!ParseIsoMs("not a date", c));
  }

  // ------------------------------------------------------ device-bound cache
  {
    const json listed = json::array({
        {{"id", 1}, {"name", "all"}, {"days", {1}}, {"startTime", "08:00"}, {"endTime", "09:00"}, {"enabled", true}},
        {{"id", 2}, {"name", "a-only"}, {"days", {1}}, {"startTime", "08:00"}, {"endTime", "09:00"}, {"enabled", true}, {"deviceIds", json::array({"dev-a"})}},
        {{"id", 3}, {"name", "empty-list"}, {"days", {1}}, {"startTime", "08:00"}, {"endTime", "09:00"}, {"enabled", true}, {"deviceIds", json::array()}},
        {{"id", 4}, {"name", "null-list"}, {"days", {1}}, {"startTime", "08:00"}, {"endTime", "09:00"}, {"enabled", true}, {"deviceIds", nullptr}},
        {{"id", 5}, {"name", "numeric-id"}, {"days", {1}}, {"startTime", "08:00"}, {"endTime", "09:00"}, {"enabled", true}, {"deviceIds", json::array({42})}},
    });
    auto forA = schedule::SchedulesForDevice(listed, "dev-a");
    CHECK(forA.size() == 4);
    CHECK(!forA.dump().empty());
    auto forB = schedule::SchedulesForDevice(listed, "dev-b");
    CHECK(forB.size() == 3);
    auto forEmpty = schedule::SchedulesForDevice(listed, "");
    CHECK(forEmpty.size() == 3);
    bool sawAOnly = false;
    for (const auto& entry : forB) {
      if (entry.value("name", "") == "a-only") sawAOnly = true;
    }
    CHECK(!sawAOnly);
    auto forNum = schedule::SchedulesForDevice(listed, "42");
    CHECK(forNum.size() == 4);
    auto legacy = schedule::SchedulesForDevice(json::array({{{"id", 1}, {"name", "legacy"}}}), "anything");
    CHECK(legacy.size() == 1);
    CHECK(schedule::SchedulesForDevice(json(nullptr), "dev-a").empty());
  }

  // ------------------------------------------------------------- schedules
  const json s = json::array({{{"id", 1}, {"name", "x"}, {"days", {1, 2, 3, 4, 5}}, {"startTime", "17:00"}, {"endTime", "18:20"}, {"enabled", true}}});
  const json overnight = json::array({{{"id", 2}, {"name", "o"}, {"days", {5}}, {"startTime", "22:00"}, {"endTime", "06:00"}, {"enabled", true}}});
  const int64_t mon1730 = 1772443800000LL;  // 2026-03-02T09:30:00Z
  const int64_t mon1820 = 1772446800000LL;  // 2026-03-02T10:20:00Z
  {
    auto r = schedule::ComputeLocalState(s, "", "", mon1730, tz);
    CHECK(r.locked);
    CHECK_STR(r.source, "schedule");
    CHECK_STR(OptString(r.scheduleName), "x");
    CHECK(r.scheduleId == 1);
    CHECK_STR(NextChange(r), "2026-03-02T10:20:00.000Z");
    CHECK(r.nextLocked.is_boolean() && r.nextLocked.get<bool>() == false);

    auto r2 = schedule::ComputeLocalState(s, "", "", mon1820, tz);
    CHECK(!r2.locked);
    CHECK_STR(r2.source, "none");
    CHECK_STR(NextChange(r2), "2026-03-03T09:00:00.000Z");
    CHECK(r2.nextLocked.is_boolean() && r2.nextLocked.get<bool>() == true);

    auto sunday = schedule::ComputeLocalState(s, "", "", 1772357400000LL, tz);  // 2026-03-01T09:30:00Z
    CHECK(!sunday.locked);
  }
  {
    auto r = schedule::ComputeLocalState(overnight, "", "", 1772811000000LL, tz);  // Fri 23:30 CST
    CHECK(r.locked);
    auto r2 = schedule::ComputeLocalState(overnight, "", "", 1772832600000LL, tz);  // Sat 05:30 CST
    CHECK(r2.locked);
    auto r3 = schedule::ComputeLocalState(overnight, "", "", 1772834400000LL, tz);  // Sat 06:00 CST
    CHECK(!r3.locked);
  }

  // --------------------------------------------------------------- overrides
  {
    auto r = schedule::ComputeLocalState(s, "unlock", "", mon1730, tz);
    CHECK(!r.locked);
    CHECK_STR(r.source, "manual");
    CHECK_STR(OverrideStr(r), "unlock");
    CHECK_STR(NextChange(r), "2026-03-03T09:00:00.000Z");
    CHECK(r.nextLocked.is_boolean() && r.nextLocked.get<bool>() == true);

    auto r2 = schedule::ComputeLocalState(s, "unlock", "2026-03-02T09:10:00.000Z", 1772442300000LL, tz);  // 17:05 CST
    CHECK(!r2.locked);
    CHECK_STR(NextChange(r2), "2026-03-02T09:10:00.000Z");
    CHECK(r2.nextLocked.is_boolean() && r2.nextLocked.get<bool>() == true);

    auto r2b = schedule::ComputeLocalState(s, "unlock", "2026-03-02T09:10:00.000Z", mon1730, tz);
    CHECK(r2b.locked);
    CHECK_STR(r2b.source, "schedule");

    auto r3 = schedule::ComputeLocalState(s, "lock", "", 1772384400000LL, tz);  // Monday 01:00 CST
    CHECK(r3.locked);
    CHECK_STR(r3.source, "manual");
    CHECK_STR(OverrideStr(r3), "lock");
    CHECK(r3.nextChangeAt.is_null());
    CHECK(r3.nextLocked.is_null());

    auto r4 = schedule::ComputeLocalState(s, "lock", "2026-03-02T09:10:00.000Z", 1772442300000LL, tz);  // before lock expiry
    CHECK(r4.locked);
    CHECK_STR(NextChange(r4), "2026-03-02T09:10:00.000Z");

    auto r5 = schedule::ComputeLocalState(s, "lock", "2026-03-02T09:10:00.000Z", 1772447400000LL, tz);  // after expiry, outside window
    CHECK(!r5.locked);
    CHECK_STR(r5.source, "none");

    // unlock with an explicit expiry that lands before the next window; now is
    // still inside the override (16:30 CST, expiry 16:45 CST, window starts 17:00)
    auto r6 = schedule::ComputeLocalState(s, "unlock", "2026-03-02T08:45:00.000Z", 1772440200000LL, tz);
    CHECK(!r6.locked);
    CHECK_STR(NextChange(r6), "2026-03-02T09:00:00.000Z");
    CHECK(r6.nextLocked.is_boolean() && r6.nextLocked.get<bool>() == true);

    auto empty = schedule::ComputeLocalState(json::array(), "", "", mon1730, tz);
    CHECK(!empty.locked);
    CHECK_STR(empty.source, "none");
    CHECK(empty.nextChangeAt.is_null());
  }

  // ------------------------------------------------- other schedule shapes
  {
    // disabled schedule never locks
    const json disabled = json::array({{{"id", 1}, {"days", {1, 2, 3, 4, 5, 6, 7}}, {"startTime", "00:00"}, {"endTime", "23:59"}, {"enabled", false}}});
    CHECK(!schedule::ComputeLocalState(disabled, "", "", mon1730, tz).locked);
    // legacy start_time/end_time field names are accepted from schedule caches
    const json legacy = json::array({{{"id", 3}, {"name", "legacy"}, {"days", {1, 2, 3, 4, 5, 6, 7}}, {"start_time", "00:00"}, {"end_time", "24:00"}, {"enabled", 1}}});
    CHECK(schedule::ComputeLocalState(legacy, "", "", mon1730, tz).locked);
    // all-day window crosses midnight and is active at any minute
    CHECK(schedule::ComputeLocalState(legacy, "", "", 1772400000000LL, tz).locked);
    // day-of-week from the server's arrays
    const json weekend = json::array({{{"id", 9}, {"name", "weekend"}, {"days", {6, 7}}, {"startTime", "08:00"}, {"endTime", "12:00"}, {"enabled", true}}});
    auto sat = schedule::ComputeLocalState(weekend, "", "", mon1730, tz);  // Monday -> inactive
    CHECK(!sat.locked);
    auto nextSat = schedule::ComputeLocalState(weekend, "", "", mon1730, tz);  // next boundary should be Saturday 08:00 CST
    CHECK_STR(NextChange(nextSat), "2026-03-07T00:00:00.000Z");
  }

  // --------------------------------------------------------- speed sanity
  {
    auto t0 = std::chrono::steady_clock::now();
    const json busy = json::array({{{"id", 1}, {"name", "x"}, {"days", {1, 2, 3, 4, 5}}, {"startTime", "08:00"}, {"endTime", "09:00"}, {"enabled", true}},
                                   {{"id", 2}, {"name", "y"}, {"days", {1, 2, 3, 4, 5}}, {"startTime", "14:00"}, {"endTime", "15:00"}, {"enabled", true}}});
    int locks = 0;
    for (int i = 0; i < 50; ++i) {
      locks += schedule::ComputeLocalState(busy, "", "", mon1730 + i * 60000LL, tz).locked ? 1 : 0;
    }
    auto t1 = std::chrono::steady_clock::now();
    auto ms = std::chrono::duration_cast<std::chrono::milliseconds>(t1 - t0).count();
    std::printf("schedule: 50 evaluations in %lld ms (locks=%d)\n", static_cast<long long>(ms), locks);
    CHECK(ms < 5000);
  }

  } catch (const std::exception& ex) {
    std::printf("EXCEPTION: %s\n", ex.what());
    return 2;
  }

  if (g_failures == 0) {
    std::printf("schedule tests: %d checks passed\n", g_checks);
    return 0;
  }
  std::printf("schedule tests: %d of %d checks FAILED\n", g_failures, g_checks);
  return 1;
}
