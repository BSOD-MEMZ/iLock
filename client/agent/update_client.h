#pragma once
#include <string>

// Silent-update package download and validation used by the resident agent.
namespace UpdateClient {

bool ValidVersion(const std::string& value);
int CompareVersion(const std::string& a, const std::string& b);
bool ValidSha256(const std::string& value);

struct DownloadResult {
  bool ok = false;
  std::string error;
};

// Downloads one file over HTTP(S), verifies its size and SHA-256, and only
// then atomically replaces `destination`.
DownloadResult Download(const std::string& url, const std::wstring& destination,
                        const std::string& expectedSha256, long long expectedSize);

// SHA-256 of a file, lowercase hex. Returns false if the file cannot be read.
bool FileSha256(const std::wstring& path, std::string& hex);

}  // namespace UpdateClient
