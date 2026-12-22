#include "agent_app.h"

#include "agent_messages.h"
#include "json_util.h"
#include "log.h"
#include "update_client.h"
#include "util.h"

#include <cmath>
#include <filesystem>
#include <thread>
#include <vector>

namespace {

std::wstring QuoteArg(const std::wstring& value) {
  if (value.empty()) return L"\"\"";
  std::wstring out = L"\"";
  size_t backslashes = 0;
  for (wchar_t c : value) {
    if (c == L'\\') {
      ++backslashes;
      continue;
    }
    if (c == L'"') {
      out.append(backslashes * 2 + 1, L'\\');
      out.push_back(L'"');
      backslashes = 0;
      continue;
    }
    out.append(backslashes, L'\\');
    backslashes = 0;
    out.push_back(c);
  }
  out.append(backslashes * 2, L'\\');
  out.push_back(L'"');
  return out;
}

}  // namespace

void AgentApp::WriteAgentStatus() {
  if (paths_.dataDir.empty()) return;
  nlohmann::json status = nlohmann::json::object();
  status["version"] = kAgentVersion;
  status["connected"] = IsConnectedNow();
  status["locked"] = lockState_.locked;
  status["updatedAt"] = IsoFromMs(NowMs());
  Config::WriteJsonFile(paths_.dataDir / L"agent-status.json", status, 2);
}

void AgentApp::LoadUpdateResult() {
  const std::filesystem::path path = paths_.dataDir / L"update-result.json";
  nlohmann::json result;
  if (!Config::ReadJsonFile(path, result) || !result.is_object()) return;
  std::error_code ec;
  std::filesystem::remove(path, ec);
  const std::string state = ju::String(result, "state", "");
  const std::string version = ju::String(result, "version", "");
  const std::string error = ju::String(result, "error", "");
  if (version.empty() || state.empty()) return;
  state_.erase("updateInProgress");
  const std::string failed = StateString("failedUpdateVersion");
  if (state == "success") {
    if (failed == version) {
      state_.erase("failedUpdateVersion");
    }
  } else if (state == "rolled-back" ||
             (state == "failed" && error.rfind("health_check_failed", 0) == 0)) {
    // Only a release that actually installed and failed health is blocked.
    // Transient install failures (expired token, server unreachable, ...)
    // should be retried when the server offers the release again.
    state_["failedUpdateVersion"] = version;
  }
  pendingUpdateReport_ = nlohmann::json::object();
  pendingUpdateReport_["type"] = "update:status";
  pendingUpdateReport_["state"] = state;
  pendingUpdateReport_["version"] = version;
  pendingUpdateReport_["error"] = error;
  Log::Info("client update result: " + state + " " + version +
            (error.empty() ? std::string() : " (" + error + ")"));
}

void AgentApp::QueueUpdateReport(const std::string& state, const std::string& version,
                                 const std::string& error) {
  pendingUpdateReport_ = nlohmann::json::object();
  pendingUpdateReport_["type"] = "update:status";
  pendingUpdateReport_["state"] = state;
  pendingUpdateReport_["version"] = version;
  pendingUpdateReport_["error"] = error;
  FlushUpdateReport();
}

void AgentApp::FlushUpdateReport() {
  if (!pendingUpdateReport_.is_object() || !IsConnectedNow() || !connection_) return;
  if (connection_->send(pendingUpdateReport_)) {
    pendingUpdateReport_ = nullptr;
  }
}

void AgentApp::HandleUpdateOffer(const nlohmann::json& msg) {
  if (quitting_ || updateApplyStarting_ || !msg.is_object()) return;
  const std::string version = TrimAscii(ju::String(msg, "version", ""));
  const std::string sha256 = ToLowerAscii(TrimAscii(ju::String(msg, "sha256", "")));
  const std::string token = TrimAscii(ju::String(msg, "token", ""));
  const std::string rawUrl = TrimAscii(ju::String(msg, "url", ""));
  const double sizeNumber = ju::Number(msg, "size", 0.0);
  if (!UpdateClient::ValidVersion(version) || !UpdateClient::ValidSha256(sha256) ||
      token.size() < 16 || token.size() > 512 || rawUrl.empty() || rawUrl.size() > 2048 ||
      !std::isfinite(sizeNumber) || sizeNumber < 1 || sizeNumber > 512.0 * 1024 * 1024 ||
      sizeNumber != static_cast<double>(static_cast<long long>(sizeNumber))) {
    Log::Info("update offer ignored: invalid fields");
    return;
  }
  if (UpdateClient::CompareVersion(version, kAgentVersion) <= 0) {
    return;
  }
  const std::string failed = StateString("failedUpdateVersion");
  if (failed == version) {
    Log::Info("update offer ignored: version " + version + " previously failed");
    return;
  }
  std::string url = rawUrl;
  if (StartsWithNoCase(url, "/")) {
    std::string base = ActiveServerUrl();
    if (base.empty()) base = serverUrl_;
    while (!base.empty() && base.back() == '/') base.pop_back();
    if (base.empty()) {
      Log::Info("update offer ignored: no active server URL");
      return;
    }
    url = base + url;
  } else if (!StartsWithNoCase(url, "http://") && !StartsWithNoCase(url, "https://")) {
    Log::Info("update offer ignored: unsupported URL");
    return;
  }

  if (update_.present && update_.version == version) {
    update_.url = url;
    update_.token = token;
    if (update_.downloaded) MaybeApplyUpdate();
    return;
  }

  update_ = UpdateOffer{};
  update_.present = true;
  update_.version = version;
  update_.url = url;
  update_.sha256 = sha256;
  update_.token = token;
  update_.size = static_cast<long long>(sizeNumber);
  const std::filesystem::path dir = paths_.dataDir / L"updates";
  std::error_code ec;
  std::filesystem::create_directories(dir, ec);
  const std::filesystem::path package = dir / (L"client-" + Utf8ToWide(version) + L".zip");
  update_.packagePath = WideToUtf8(package.wstring());
  Log::Info("update offer: version " + version + " size=" + std::to_string(update_.size) +
            " url=" + url);
  StartUpdateDownload();
}

void AgentApp::StartUpdateDownload() {
  if (!update_.present || update_.downloaded || updateDownloadInFlight_ || hwnd_ == nullptr) return;
  updateDownloadInFlight_ = true;
  update_.retryAtMs = 0;
  const UpdateOffer offer = update_;
  const std::wstring destination = Utf8ToWide(offer.packagePath);
  HWND target = hwnd_;
  Log::Info("update download started: " + offer.version);
  std::thread([target, offer, destination]() {
    const UpdateClient::DownloadResult downloaded =
        UpdateClient::Download(offer.url, destination, offer.sha256, offer.size);
    auto* result = new AgentApp::UpdateDownloadResult();
    result->ok = downloaded.ok;
    result->error = downloaded.error;
    result->version = offer.version;
    if (!PostMessageW(target, WM_APP_UPDATE_DOWNLOAD_RESULT, 0,
                      reinterpret_cast<LPARAM>(result))) {
      delete result;
    }
  }).detach();
}

void AgentApp::OnUpdateDownloadResult(UpdateDownloadResult* result) {
  if (result == nullptr) return;
  updateDownloadInFlight_ = false;
  if (update_.present && result->version == update_.version) {
    if (result->ok) {
      update_.downloaded = true;
      update_.retryAtMs = 0;
      Log::Info("update downloaded and verified: " + update_.version);
      MaybeApplyUpdate();
    } else {
      update_.downloaded = false;
      update_.retryAtMs = NowMs() + 5 * 60 * 1000;
      Log::Info("update download failed: " + result->error + "; retrying later");
    }
  }
  delete result;
}

bool AgentApp::CanApplyUpdateNow() const {
  if (quitting_ || updateApplyStarting_ || remoteUninstallStarted_ || lockState_.locked) return false;
  if (pendingUnlock_.active || pendingUnlockRequest_.active || pendingVerify_.active ||
      pendingAction_.active) {
    return false;
  }
  if (pendingLockOpen_ || pendingSettingsOpen_ || pendingExitConfirm_ || !pendingMessages_.empty()) {
    return false;
  }
  if (windowsKnown_) {
    if (windowsLock_ || windowsSettings_ || windowsMessage_ || windowsConfirm_) return false;
  } else if (uiPipeConnected_ || uiReady_ ||
             (uiProcess_ && uiProcess_->HasProcess())) {
    return false;
  }
  return true;
}

void AgentApp::MaybeApplyUpdate() {
  if (!update_.present || !update_.downloaded || updateApplyStarting_) return;
  if (!CanApplyUpdateNow()) return;
  const std::filesystem::path updater = paths_.installDir / L"iLockUpdater.exe";
  const std::filesystem::path script = paths_.installDir / L"iLockUpdater.ps1";
  const std::filesystem::path launcher = paths_.installDir / L"iLockLauncher.exe";
  const std::filesystem::path active = paths_.installDir / L"active.json";
  std::error_code ec;
  if (!std::filesystem::is_regular_file(updater, ec) ||
      !std::filesystem::is_regular_file(script, ec) ||
      !std::filesystem::is_regular_file(launcher, ec) ||
      !std::filesystem::is_regular_file(active, ec) ||
      !std::filesystem::is_regular_file(Utf8ToWide(update_.packagePath), ec)) {
    Log::Info("update apply skipped: updater layout is not installed");
    update_.present = false;
    return;
  }

  std::wstring args;
  auto add = [&args](const std::wstring& value) {
    if (!args.empty()) args.push_back(L' ');
    args += QuoteArg(value);
  };
  args = L"--version ";
  add(Utf8ToWide(update_.version));
  args += L" --package ";
  add(Utf8ToWide(update_.packagePath));
  args += L" --sha256 ";
  add(Utf8ToWide(update_.sha256));
  args += L" --size ";
  add(std::to_wstring(update_.size));
  args += L" --token ";
  add(Utf8ToWide(update_.token));
  args += L" --wait-pid ";
  add(std::to_wstring(GetCurrentProcessId()));
  args += L" --install-dir ";
  add(paths_.installDir.wstring());
  args += L" --data-dir ";
  add(paths_.dataDir.wstring());
  args += L" --state-file ";
  add(paths_.stateFile.wstring());
  args += L" --status-file ";
  add((paths_.dataDir / L"agent-status.json").wstring());
  args += L" --result-file ";
  add((paths_.dataDir / L"update-result.json").wstring());

  std::wstring command = QuoteArg(updater.wstring()) + L" " + args;
  STARTUPINFOW si{};
  si.cb = sizeof(si);
  si.dwFlags = STARTF_USESHOWWINDOW;
  si.wShowWindow = SW_HIDE;
  PROCESS_INFORMATION process{};
  const BOOL started = CreateProcessW(updater.c_str(), command.data(), nullptr, nullptr, FALSE,
                                      CREATE_NO_WINDOW, nullptr, paths_.installDir.c_str(), &si,
                                      &process);
  if (!started) {
    const DWORD error = GetLastError();
    const std::string message = "updater_start_failed_" + std::to_string(error);
    Log::Info("client update failed: " + message);
    state_["failedUpdateVersion"] = update_.version;
    SaveState();
    QueueUpdateReport("failed", update_.version, message);
    update_.present = false;
    return;
  }
  CloseHandle(process.hThread);
  CloseHandle(process.hProcess);
  updateApplyStarting_ = true;
  Log::Info("client update handed to updater: " + update_.version);
  state_["updateInProgress"] = nlohmann::json::object({
      {"version", update_.version},
      {"startedAt", IsoFromMs(NowMs())},
  });
  SaveState();
  // Detach the UI first; the updater waits for this process to exit and only
  // then starts the new version.
  RequestQuit(true);
}
