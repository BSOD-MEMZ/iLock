#include "config.h"

#include "util.h"

#include <shlobj.h>
#include <algorithm>
#include <fstream>
#include <system_error>

#include "log.h"

namespace Config {

static std::wstring GetExeDirectoryW() {
  std::wstring buf(MAX_PATH, L'\0');
  for (;;) {
    DWORD n = GetModuleFileNameW(nullptr, buf.data(), static_cast<DWORD>(buf.size()));
    if (n == 0) return std::wstring();
    if (n < buf.size() - 1) {
      buf.resize(n);
      break;
    }
    buf.resize(buf.size() * 2);
  }
  size_t slash = buf.find_last_of(L"\\/");
  return slash == std::wstring::npos ? std::wstring() : buf.substr(0, slash);
}

static std::wstring GetRoamingAppDataW() {
  // Honour an APPDATA override (used by tests and portable setups) exactly like
  // the Electron client did through app.getPath("appData").
  std::wstring env = GetEnvWide(L"APPDATA");
  if (!env.empty()) return env;
  wchar_t buf[MAX_PATH] = {0};
  if (SUCCEEDED(SHGetFolderPathW(nullptr, CSIDL_APPDATA | CSIDL_FLAG_CREATE, nullptr, SHGFP_TYPE_CURRENT, buf)) && buf[0]) {
    return std::wstring(buf);
  }
  return std::wstring();
}

static std::filesystem::path MakeAbsolute(const std::filesystem::path& p) {
  if (p.empty() || p.is_absolute()) return p;
  std::error_code ec;
  auto abs = std::filesystem::absolute(p, ec);
  return ec ? p : abs;
}

std::wstring ExePath() {
  std::wstring buf(MAX_PATH, L'\0');
  for (;;) {
    DWORD n = GetModuleFileNameW(nullptr, buf.data(), static_cast<DWORD>(buf.size()));
    if (n == 0) return std::wstring();
    if (n < buf.size() - 1) {
      buf.resize(n);
      return buf;
    }
    buf.resize(buf.size() * 2);
  }
}

std::filesystem::path BinDir() {
  std::wstring dir = GetExeDirectoryW();
  return std::filesystem::path(dir);
}

static std::wstring ResolveUiExe(const std::filesystem::path& exeDir) {
  std::wstring overridePath = GetEnvWide(L"ILOCK_UI_EXE");
  if (!overridePath.empty()) {
    while (!overridePath.empty() && (overridePath.front() == L'"' || overridePath.front() == L' ' || overridePath.front() == L'\t')) {
      overridePath.erase(overridePath.begin());
    }
    while (!overridePath.empty() && (overridePath.back() == L'"' || overridePath.back() == L' ' || overridePath.back() == L'\t')) {
      overridePath.pop_back();
    }
    if (!overridePath.empty()) {
      std::filesystem::path p = MakeAbsolute(std::filesystem::path(overridePath));
      return p.wstring();
    }
  }
  return (exeDir / L"iLockClient.exe").wstring();
}

static std::filesystem::path FindInstallRoot(const std::filesystem::path& exeDir) {
  std::filesystem::path current = exeDir;
  for (int depth = 0; depth < 4 && !current.empty(); ++depth) {
    std::error_code ec;
    if (std::filesystem::is_regular_file(current / L"active.json", ec) &&
        std::filesystem::is_directory(current / L"versions", ec)) {
      return current;
    }
    const std::filesystem::path parent = current.parent_path();
    if (parent == current) break;
    current = parent;
  }
  return exeDir;
}

Paths ResolvePaths() {
  Paths paths;
  paths.exeDir = BinDir();
  paths.installDir = FindInstallRoot(paths.exeDir);
  std::wstring appData = GetRoamingAppDataW();
  std::filesystem::path dataDir;
  if (!appData.empty()) {
    dataDir = std::filesystem::path(appData) / L"iLockClient";
  } else {
    dataDir = paths.exeDir / L"iLockClient-data";
  }
  paths.dataDir = dataDir;
  std::error_code ec;
  std::filesystem::create_directories(paths.dataDir, ec);
  paths.bootstrapFile = paths.installDir / L"bootstrap.json";
  paths.stateFile = paths.dataDir / L"state.json";
  paths.prefsFile = paths.dataDir / L"prefs.json";
  paths.deviceFile = paths.dataDir / L"device.json";
  paths.logFile = paths.dataDir / L"client.log";
  paths.uiExe = std::filesystem::path(ResolveUiExe(paths.exeDir));
  return paths;
}

std::string NormalizeServerUrl(const std::string& value) {
  std::string s = TrimAscii(value);
  while (!s.empty() && s.back() == '/') s.pop_back();
  return s;
}

bool ReadFileUtf8(const std::filesystem::path& path, std::string& out, bool stripBom) {
  out.clear();
  std::ifstream f(path, std::ios::binary);
  if (!f) return false;
  f.seekg(0, std::ios::end);
  std::streamoff size = f.tellg();
  if (size < 0) return false;
  f.seekg(0, std::ios::beg);
  out.resize(static_cast<size_t>(size));
  if (size > 0) f.read(out.data(), size);
  if (!f && !f.eof()) return false;
  if (stripBom && out.size() >= 3 && static_cast<unsigned char>(out[0]) == 0xEF &&
      static_cast<unsigned char>(out[1]) == 0xBB && static_cast<unsigned char>(out[2]) == 0xBF) {
    out.erase(0, 3);
  }
  return true;
}

bool WriteFileAtomic(const std::filesystem::path& path, const std::string& data) {
  std::error_code ec;
  if (path.has_parent_path()) std::filesystem::create_directories(path.parent_path(), ec);
  std::filesystem::path tmp = path;
  tmp += L".tmp";
  {
    std::ofstream f(tmp, std::ios::binary | std::ios::trunc);
    if (!f) return false;
    f.write(data.data(), static_cast<std::streamsize>(data.size()));
    f.flush();
    if (!f) {
      f.close();
      std::filesystem::remove(tmp, ec);
      return false;
    }
  }
  if (!MoveFileExW(tmp.wstring().c_str(), path.wstring().c_str(),
                   MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH)) {
    std::filesystem::remove(tmp, ec);
    return false;
  }
  return true;
}

bool ReadJsonFile(const std::filesystem::path& path, nlohmann::json& out) {
  std::string text;
  if (!ReadFileUtf8(path, text, true)) return false;
  try {
    out = nlohmann::json::parse(text);
  } catch (...) {
    return false;
  }
  return true;
}

bool WriteJsonFile(const std::filesystem::path& path, const nlohmann::json& value, int indent) {
  std::string text;
  try {
    text = value.dump(indent, ' ', false);
  } catch (...) {
    return false;
  }
  return WriteFileAtomic(path, text);
}

BootstrapConfig ReadBootstrap(const std::filesystem::path& exeDir) {
  BootstrapConfig out;
  nlohmann::json data;
  if (!ReadJsonFile(exeDir / L"bootstrap.json", data)) return out;
  if (!data.is_object()) return out;
  if (data.contains("serverUrl") && data["serverUrl"].is_string()) out.serverUrl = data["serverUrl"].get<std::string>();
  // `enrollmentKey` from older installers is deliberately ignored.
  if (data.contains("deviceName") && data["deviceName"].is_string()) out.deviceName = data["deviceName"].get<std::string>();
  if (!out.serverUrl.empty()) out.serverUrls.push_back(out.serverUrl);
  if (data.contains("serverUrls") && data["serverUrls"].is_array()) {
    for (const auto& item : data["serverUrls"]) {
      if (!item.is_string()) continue;
      const std::string url = item.get<std::string>();
      if (url.empty()) continue;
      if (std::find(out.serverUrls.begin(), out.serverUrls.end(), url) == out.serverUrls.end()) {
        out.serverUrls.push_back(url);
      }
    }
  }
  return out;
}

std::string GetOrCreateMachineId(const std::filesystem::path& dataDir) {
  std::filesystem::path file = dataDir / L"device.json";
  nlohmann::json data;
  bool loaded = ReadJsonFile(file, data) && data.is_object();
  if (!loaded) data = nlohmann::json::object();
  if (data.contains("machineId") && data["machineId"].is_string()) {
    std::string existing = data["machineId"].get<std::string>();
    if (!existing.empty()) return existing;
  }
  std::string id = NewUuid();
  data["machineId"] = id;
  if (!WriteJsonFile(file, data, 2)) {
    Log::Info("failed to persist device.json machineId");
  }
  return id;
}

}  // namespace Config
