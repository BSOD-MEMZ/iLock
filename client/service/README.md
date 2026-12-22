# iLockService

`iLockService.exe` is the privileged helper that the per-machine Inno setup
registers as the `iLockService` Windows service (LocalSystem, automatic start).
It performs authorized remote uninstall and writes new client releases into
`versions\<version>` for silent updates. Per-user installations do not
register it; their updater writes the user-writable install directory directly.

## Commands

```powershell
iLockService.exe --install     # create/start the service
iLockService.exe --uninstall   # stop/delete the service (also its own exe)
```

No arguments means "run under the Service Control Manager"; that path is only
used by Windows, not by the agent.

## Agent → service protocol

The agent connects to the named pipe `\\.\pipe\iLockService` and sends one
UTF-8 JSON line:

```json
{
  "command": "uninstall",
  "deviceId": "…",
  "deviceSecret": "…",
  "token": "…",
  "serverUrls": ["http://192.168.1.10:8000"]
}
```

The service replies with one JSON line:

```json
{"ok": true}
{"ok": false, "error": "invalid_token"}
```

The service accepts the root `iLockUpdater.exe`, the legacy
`<service dir>\iLockAgent.exe`, or the versioned
`<service dir>\versions\<version>\iLockAgent.exe` image. Any authenticated user
can open the pipe, so the image check and the server-side token verification
are both required. The server endpoint is:

```
POST /api/client/uninstall/authorize
{"deviceId": "…", "deviceSecret": "…", "token": "…"}
```

## Silent-update protocol

After the agent has downloaded and SHA-256-verified a client package, it starts
`iLockUpdater.exe`. The updater sends one JSON line:

```json
{
  "command": "update",
  "action": "install",
  "version": "0.2.0",
  "packagePath": "C:\\Users\\…\\AppData\\Local\\Temp\\iLockClient-….zip",
  "sha256": "<64 hex>",
  "size": 123456,
  "token": "<update offer token>",
  "deviceId": "…",
  "deviceSecret": "…",
  "serverUrls": ["http://192.168.1.10:8000"]
}
```

The service verifies the device credentials and token at
`POST /api/client/update/authorize`, gets the signed package hash/size, verifies
the local ZIP size and lets `iLockUpdater.ps1 -Mode Install` verify the SHA-256
and extract it to `<install>\versions\<version>`. It then atomically updates
`active.json`. A rollback request uses the same command with
`"action":"rollback"`, `version` and the `previous` release; it is accepted from
the installed updater only when both match `active.json` and is deliberately
allowed without a network round-trip so a failed new release can be rolled back
even if the server is unreachable. The updater then starts `iLockLauncher.exe`
and watches `agent-status.json` for a connection from the new version.

Normal uninstall requests and the agent's `IsTrustedClient` check remain
unchanged for legacy installs.

The token is issued only by an authenticated administrator's
`POST /api/devices/command` (`action: "uninstall"`), is bound to the device and
expires after 10 minutes. The admin command also marks the device as expected
offline with reason `uninstall`, so the disconnect event reads
“学生机已卸载” instead of a network alarm. A failed client attempt is reported
through the normal `ack` error path, which clears that expected state and
records a `command_failed` event.

After authorization the service:

1. creates the Inno uninstaller (`unins000.exe`) suspended;
2. replies `ok` and kills `iLockAgent.exe` / `iLockClient.exe`;
3. removes every profile's `%APPDATA%\iLockClient`, `%LOCALAPPDATA%\iLockClient`,
   `%LOCALAPPDATA%\Programs\iLockClient`, and the iLock shortcuts;
4. removes `iLockAgent` / `iLockClient` from loaded user `Run` keys and the old
   iLock uninstall registrations;
5. resumes the Inno uninstaller, which as SYSTEM skips the password window and
   removes the program, ARP entry, HKLM startup entry, shortcuts, and the
   service registration itself.

The Inno uninstaller's gate script checks for `IsSystem` before showing the
password window. A normal user running `unins000.exe` from Windows Settings
still gets the password prompt.

## Build

Requires the same LLVM-MinGW toolchain as the agent:

```powershell
cd client/service
powershell -ExecutionPolicy Bypass -File build.ps1
```

The service compiles `../agent/uninstall_cleanup.cpp` as well, so cleanup
behavior cannot drift between the per-machine and per-user paths.
