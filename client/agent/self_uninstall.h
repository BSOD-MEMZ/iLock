#pragma once
#include <string>
#include <vector>
#include <windows.h>

// User-level cleanup path for per-user installations, plus the client side of
// the privileged uninstall service used by per-machine installations.
namespace SelfUninstall {

// Entry point for the copied helper process: iLockAgentCopy.exe
// --uninstall-cleanup <installDir>.
int RunCleanupMode(const std::wstring& installDir);

bool CanWriteDirectory(const std::wstring& dir);
bool ServiceIsInstalled();

// Returns true when the service accepted the request and has started cleanup.
// `serviceUnavailable` is true only when no service pipe exists, which is the
// signal to the agent to try the user-level cleanup helper instead.
bool RequestServiceUninstall(const std::string& deviceId, const std::string& deviceSecret,
                             const std::vector<std::string>& serverUrls, const std::string& token,
                             std::string& error, bool& serviceUnavailable);

// Copies the current executable to %TEMP% under a cleanup name and launches
// it with --uninstall-cleanup. The copied helper outlives the agent and
// removes the agent's files, data, shortcuts and per-user registry entries.
bool SpawnUserCleanup(const std::wstring& installDir, std::string& error);

}  // namespace SelfUninstall
