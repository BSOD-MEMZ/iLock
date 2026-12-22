#pragma once
#include <filesystem>
#include <string>
#include <vector>
#include <nlohmann/json.hpp>

// Paths and JSON persistence helpers. All data lives in
// %APPDATA%\iLockClient except bootstrap.json (next to the executable).

// Legacy bootstrap.json files may still carry an `enrollmentKey`; it is
// ignored because devices register automatically.
struct BootstrapConfig {
  std::string serverUrl;
  // Ordered fallback list (serverUrl first when both are present). Each entry
  // normally points at the same server through a different local address.
  std::vector<std::string> serverUrls;
  std::string deviceName;
};

namespace Config {

struct Paths {
  std::filesystem::path exeDir;
  // Root of the versioned installation (the directory containing active.json
  // and versions\); equals exeDir for legacy/portable layouts.
  std::filesystem::path installDir;
  std::filesystem::path dataDir;
  std::filesystem::path bootstrapFile;
  std::filesystem::path stateFile;
  std::filesystem::path prefsFile;
  std::filesystem::path deviceFile;
  std::filesystem::path logFile;
  std::filesystem::path uiExe;
};

Paths ResolvePaths();
BootstrapConfig ReadBootstrap(const std::filesystem::path& exeDir);

std::string NormalizeServerUrl(const std::string& value);

bool ReadFileUtf8(const std::filesystem::path& path, std::string& out, bool stripBom);
bool WriteFileAtomic(const std::filesystem::path& path, const std::string& data);
bool ReadJsonFile(const std::filesystem::path& path, nlohmann::json& out);
bool WriteJsonFile(const std::filesystem::path& path, const nlohmann::json& value, int indent = 2);

// Reads device.json (creating it with a fresh UUID when missing/invalid).
std::string GetOrCreateMachineId(const std::filesystem::path& dataDir);

std::wstring ExePath();
std::filesystem::path BinDir();

}  // namespace Config
