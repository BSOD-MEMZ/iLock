#pragma once
#include <string>
#include <vector>
#include <windows.h>

// Shared by the student agent's self-cleanup helper and the privileged
// iLockService. Anything freed here must be safe to run more than once.
namespace UninstallCleanup {

constexpr wchar_t kServiceName[] = L"iLockService";
constexpr wchar_t kServicePipeName[] = L"\\\\.\\pipe\\iLockService";
// Stable Inno Setup AppId from client/installer/ilock.iss.
constexpr wchar_t kInnoAppKey[] = L"{EAAD68C0-4683-4FAB-BD18-280A1618E41F}_is1";

void RestoreTaskbar();
// Locking kills explorer.exe; the uninstall helpers restore it when they run
// in the interactive user session (no-op from the LocalSystem service).
void RestoreExplorerIfMissing();
void KillILockProcesses();
bool DeleteTree(const std::wstring& path, int attempts = 12);
bool DeleteFileRetry(const std::wstring& path, int attempts = 10);

std::vector<std::wstring> ProfileDirectories();
void CleanUserData(const std::wstring& appDataDir, const std::wstring& localAppDataDir);
void CleanProfile(const std::wstring& profileDir, bool removePerUserPrograms);
void CleanUserHive(HKEY root);
void CleanLoadedUserHives();
void CleanPublicShortcuts();
void CleanCurrentUserShortcuts();

}  // namespace UninstallCleanup
