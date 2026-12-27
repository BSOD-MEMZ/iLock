#include "update_client.h"

#include "agent_messages.h"
#include "util.h"

#include <windows.h>
#include <bcrypt.h>
#include <winhttp.h>

#include <algorithm>
#include <cctype>
#include <cstdlib>
#include <cstring>
#include <fstream>
#include <vector>

namespace {

bool IsHex64(const std::string& value) {
  if (value.size() != 64) return false;
  for (char c : value) {
    if (!((c >= '0' && c <= '9') || (c >= 'a' && c <= 'f') || (c >= 'A' && c <= 'F'))) {
      return false;
    }
  }
  return true;
}

bool ParseUrl(const std::string& url, std::wstring& host, INTERNET_PORT& port,
              std::wstring& path, bool& secure) {
  const std::wstring wide = Utf8ToWide(url);
  if (wide.empty()) return false;
  wchar_t scheme[32] = {0};
  wchar_t hostName[512] = {0};
  wchar_t user[256] = {0};
  wchar_t password[256] = {0};
  wchar_t urlPath[4096] = {0};
  wchar_t extra[2048] = {0};
  URL_COMPONENTS uc{};
  uc.dwStructSize = sizeof(uc);
  uc.lpszScheme = scheme;
  uc.dwSchemeLength = _countof(scheme);
  uc.lpszHostName = hostName;
  uc.dwHostNameLength = _countof(hostName);
  uc.lpszUserName = user;
  uc.dwUserNameLength = _countof(user);
  uc.lpszPassword = password;
  uc.dwPasswordLength = _countof(password);
  uc.lpszUrlPath = urlPath;
  uc.dwUrlPathLength = _countof(urlPath);
  uc.lpszExtraInfo = extra;
  uc.dwExtraInfoLength = _countof(extra);
  if (!WinHttpCrackUrl(wide.c_str(), static_cast<DWORD>(wide.size()), 0, &uc)) return false;
  if (uc.nScheme != INTERNET_SCHEME_HTTP && uc.nScheme != INTERNET_SCHEME_HTTPS) return false;
  if (hostName[0] == 0 || user[0] != 0 || password[0] != 0) return false;
  secure = uc.nScheme == INTERNET_SCHEME_HTTPS;
  host = hostName;
  port = uc.nPort;
  if (port == 0) port = secure ? INTERNET_DEFAULT_HTTPS_PORT : INTERNET_DEFAULT_HTTP_PORT;
  path = urlPath;
  path += extra;
  if (path.empty()) path = L"/";
  return true;
}

std::wstring QuotePart(const std::wstring& dest, const std::wstring& suffix) {
  std::wstring path = dest + suffix;
  return path;
}

}  // namespace

namespace UpdateClient {

bool ValidVersion(const std::string& value) {
  if (value.empty() || value.size() > 24) return false;
  int parts = 0;
  size_t start = 0;
  while (start <= value.size()) {
    const size_t dot = value.find('.', start);
    const size_t end = dot == std::string::npos ? value.size() : dot;
    if (end == start || end - start > 6) return false;
    for (size_t i = start; i < end; ++i) {
      if (value[i] < '0' || value[i] > '9') return false;
    }
    if (++parts > 4) return false;
    if (dot == std::string::npos) break;
    start = dot + 1;
  }
  return parts >= 1;
}

int CompareVersion(const std::string& a, const std::string& b) {
  if (!ValidVersion(a) || !ValidVersion(b)) return 0;
  size_t ai = 0, bi = 0;
  for (int part = 0; part < 4; ++part) {
    unsigned long av = 0, bv = 0;
    while (ai < a.size() && a[ai] != '.') av = av * 10 + static_cast<unsigned long>(a[ai++] - '0');
    while (bi < b.size() && b[bi] != '.') bv = bv * 10 + static_cast<unsigned long>(b[bi++] - '0');
    if (ai < a.size()) ++ai;
    if (bi < b.size()) ++bi;
    if (av < bv) return -1;
    if (av > bv) return 1;
  }
  return 0;
}

bool ValidSha256(const std::string& value) { return IsHex64(value); }

bool FileSha256(const std::wstring& path, std::string& hex) {
  hex.clear();
  BCRYPT_ALG_HANDLE alg = nullptr;
  BCRYPT_HASH_HANDLE hash = nullptr;
  if (BCryptOpenAlgorithmProvider(&alg, BCRYPT_SHA256_ALGORITHM, nullptr, 0) != 0) return false;
  DWORD objectSize = 0;
  DWORD resultSize = 0;
  bool ok = BCryptGetProperty(alg, BCRYPT_OBJECT_LENGTH, reinterpret_cast<PUCHAR>(&objectSize),
                              sizeof(objectSize), &resultSize, 0) == 0;
  std::vector<UCHAR> object(objectSize);
  if (ok) {
    ok = BCryptCreateHash(alg, &hash, object.empty() ? nullptr : object.data(), objectSize,
                          nullptr, 0, 0) == 0;
  }
  HANDLE file = CreateFileW(path.c_str(), GENERIC_READ, FILE_SHARE_READ | FILE_SHARE_WRITE,
                            nullptr, OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, nullptr);
  if (file == INVALID_HANDLE_VALUE) ok = false;
  std::vector<unsigned char> buffer(256 * 1024);
  while (ok) {
    DWORD read = 0;
    if (!ReadFile(file, buffer.data(), static_cast<DWORD>(buffer.size()), &read, nullptr)) {
      ok = false;
      break;
    }
    if (read == 0) break;
    if (BCryptHashData(hash, buffer.data(), read, 0) != 0) {
      ok = false;
      break;
    }
  }
  unsigned char digest[32] = {0};
  if (ok && BCryptFinishHash(hash, digest, sizeof(digest), 0) != 0) ok = false;
  if (file != INVALID_HANDLE_VALUE) CloseHandle(file);
  if (hash != nullptr) BCryptDestroyHash(hash);
  if (alg != nullptr) BCryptCloseAlgorithmProvider(alg, 0);
  if (!ok) return false;
  static const char* kHex = "0123456789abcdef";
  hex.reserve(64);
  for (unsigned char byte : digest) {
    hex.push_back(kHex[byte >> 4]);
    hex.push_back(kHex[byte & 0x0F]);
  }
  return true;
}

DownloadResult Download(const std::string& url, const std::wstring& destination,
                        const std::string& expectedSha256, long long expectedSize) {
  DownloadResult result;
  if (expectedSize <= 0 || expectedSize > 512LL * 1024 * 1024) {
    result.error = "invalid_size";
    return result;
  }
  if (!ValidSha256(expectedSha256)) {
    result.error = "invalid_sha256";
    return result;
  }
  std::wstring host, path;
  INTERNET_PORT port = 0;
  bool secure = false;
  if (!ParseUrl(url, host, port, path, secure)) {
    result.error = "invalid_url";
    return result;
  }
  const std::wstring part = QuotePart(destination, L".part");
  DeleteFileW(part.c_str());

  const std::wstring userAgent = Utf8ToWide(std::string("iLockAgent/") + kAgentVersion);
  HINTERNET session = WinHttpOpen(userAgent.c_str(), WINHTTP_ACCESS_TYPE_NO_PROXY,
                                  WINHTTP_NO_PROXY_NAME, WINHTTP_NO_PROXY_BYPASS, 0);
  HINTERNET connect = nullptr;
  HINTERNET request = nullptr;
  bool ok = false;
  bool receivedAll = false;
  std::string error;
  HANDLE file = INVALID_HANDLE_VALUE;
  if (session == nullptr) {
    error = "winhttp_open_failed";
  } else {
    WinHttpSetTimeouts(session, 15000, 15000, 30000, 60000);
    connect = WinHttpConnect(session, host.c_str(), port, 0);
  }
  if (connect != nullptr) {
    request = WinHttpOpenRequest(connect, L"GET", path.c_str(), nullptr, WINHTTP_NO_REFERER,
                                 WINHTTP_DEFAULT_ACCEPT_TYPES, secure ? WINHTTP_FLAG_SECURE : 0);
  }
  if (request != nullptr) {
    if (!WinHttpSendRequest(request, WINHTTP_NO_ADDITIONAL_HEADERS, 0, nullptr, 0, 0, 0) ||
        !WinHttpReceiveResponse(request, nullptr)) {
      error = "download_request_failed";
    } else {
      DWORD status = 0;
      DWORD statusSize = sizeof(status);
      if (!WinHttpQueryHeaders(request, WINHTTP_QUERY_STATUS_CODE | WINHTTP_QUERY_FLAG_NUMBER,
                               WINHTTP_HEADER_NAME_BY_INDEX, &status, &statusSize,
                               WINHTTP_NO_HEADER_INDEX) ||
          status != 200) {
        error = "download_http_" + std::to_string(status);
      } else {
        wchar_t lengthText[64] = {0};
        DWORD lengthSize = sizeof(lengthText);
        if (WinHttpQueryHeaders(request, WINHTTP_QUERY_CONTENT_LENGTH, WINHTTP_HEADER_NAME_BY_INDEX,
                                lengthText, &lengthSize, WINHTTP_NO_HEADER_INDEX)) {
          const long long declared = _wtoi64(lengthText);
          if (declared > 0 && declared != expectedSize) {
            error = "download_size_mismatch";
          }
        }
        if (error.empty()) {
          file = CreateFileW(part.c_str(), GENERIC_WRITE, 0, nullptr, CREATE_ALWAYS,
                             FILE_ATTRIBUTE_NORMAL, nullptr);
          if (file == INVALID_HANDLE_VALUE) {
            error = "download_file_open_failed";
          }
        }
      }
    }
  } else if (error.empty()) {
    error = "download_request_failed";
  }

  long long received = 0;
  while (error.empty() && request != nullptr) {
    DWORD available = 0;
    if (!WinHttpQueryDataAvailable(request, &available)) {
      error = "download_interrupted";
      break;
    }
    if (available == 0) {
      receivedAll = true;
      break;
    }
    if (received + static_cast<long long>(available) > expectedSize) {
      error = "download_size_mismatch";
      break;
    }
    std::vector<unsigned char> chunk(available);
    DWORD read = 0;
    if (!WinHttpReadData(request, chunk.data(), available, &read)) {
      error = "download_interrupted";
      break;
    }
    if (read == 0) {
      receivedAll = true;
      break;
    }
    DWORD written = 0;
    if (!WriteFile(file, chunk.data(), read, &written, nullptr) || written != read) {
      error = "download_write_failed";
      break;
    }
    received += read;
  }

  if (file != INVALID_HANDLE_VALUE) CloseHandle(file);
  if (request != nullptr) WinHttpCloseHandle(request);
  if (connect != nullptr) WinHttpCloseHandle(connect);
  if (session != nullptr) WinHttpCloseHandle(session);

  if (error.empty() && (!receivedAll || received != expectedSize)) {
    error = "download_incomplete";
  }
  if (error.empty()) {
    std::string actual;
    if (!FileSha256(part, actual)) {
      error = "download_hash_failed";
    } else if (_stricmp(actual.c_str(), expectedSha256.c_str()) != 0) {
      error = "download_checksum_mismatch";
    }
  }
  if (error.empty() && !MoveFileExW(part.c_str(), destination.c_str(),
                                    MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH)) {
    error = "download_move_failed";
  }
  if (!error.empty()) {
    DeleteFileW(part.c_str());
    result.error = error;
    return result;
  }
  result.ok = true;
  return result;
}

}  // namespace UpdateClient
