#pragma once
#ifndef WIN32_LEAN_AND_MEAN
#define WIN32_LEAN_AND_MEAN
#endif
#ifndef NOMINMAX
#define NOMINMAX
#endif
#include <windows.h>
#include <cstdint>
#include <string>

// Encoding, time and small helper utilities shared by the agent modules.
// Everything here is self-contained (no JSON dependency) so the schedule
// unit tests can link against it cheaply.

std::wstring Utf8ToWide(const std::string& text);
std::string WideToUtf8(const std::wstring& text);

std::string GetEnvUtf8(const wchar_t* name);
std::wstring GetEnvWide(const wchar_t* name);

std::string TrimAscii(const std::string& value);
std::string ToLowerAscii(std::string value);
bool StartsWithNoCase(const std::string& value, const std::string& prefix);

int64_t NowMs();
uint64_t NowTickMs();
std::string IsoFromMs(int64_t ms);
// Parses the ISO-8601 subset used by the server and the old client:
// YYYY-MM-DDTHH:MM:SS(.fff)?(Z|+HH:MM|-HH:MM)? . A missing zone means local time.
bool ParseIsoMs(const std::string& value, int64_t& outMs);

std::string Base64Encode(const unsigned char* data, size_t len);
std::string NewUuid();

// File-time helpers used by the timezone code.
bool EpochMsToUtcSystemTime(int64_t ms, SYSTEMTIME& out);
