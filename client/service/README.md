# iLockService

`iLockService.exe` is the privileged uninstall helper that the per-machine
Inno setup registers as the `iLockService` Windows service (LocalSystem,
automatic start). Per-user installations do not register it; their agent uses
the copied temporary cleanup helper instead.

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

The service accepts a connection only from the installed
`<service dir>\iLockAgent.exe` image. Any authenticated user can open the pipe,
so the image check and the server-side token verification are both required.
The server endpoint is:

```
POST /api/client/uninstall/authorize
{"deviceId": "…", "deviceSecret": "…", "token": "…"}
```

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
