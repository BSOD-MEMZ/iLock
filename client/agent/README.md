# iLock native agent

`iLockAgent.exe` is the always-resident C++17 student client. It owns the server
WebSocket, offline schedule evaluation, the tray menu and the lock screen UI
process (`iLockClient.exe`). Electron is started only while a lock screen,
settings window or teacher-message popup is needed. The agent has no visible
window. The UI contract is in [PROTOCOL.md](PROTOCOL.md).

## Build

Requirements: Windows 10/11 x64 and a MinGW-compatible C++17 toolchain with
`g++`/`clang++` and `windres` on `PATH` (the repository uses LLVM-MinGW). No
package manager is involved.

```powershell
cd client/agent
powershell -ExecutionPolicy Bypass -File build.ps1          # -> bin\iLockAgent.exe
powershell -ExecutionPolicy Bypass -File build.ps1 -Tests   # also runs schedule unit tests
```

The script also honours `$env:CXX` and `$env:WINDRES`. The executable is linked
with `-mwindows`, static libgcc/libstdc++/winpthread and only imports system
DLLs (WinHTTP, GDI+, Shell32, User32, GDI32, OLE32, ADVAPI32 and the Windows UCRT
API sets). The tray/window icon comes from `../src/renderer/icon.ico`, compiled
through `resources.rc`. `build.ps1 -Clean` removes objects and binaries first.

## Run

Put `iLockAgent.exe` next to `iLockClient.exe` (one version directory). The
installed layout keeps `bootstrap.json` and `active.json` in the install root:
`iLockLauncher.exe` starts `versions\<version>\iLockAgent.exe`; when no version
layout exists the agent treats its own directory as the install root. A single
instance runs per login session; a second launch signals the first to open
settings via `WM_COPYDATA` and exits.

Data lives in `%APPDATA%\iLockClient`:

- `state.json` — device credentials, device name, the ordered server address
  list (`serverUrl`/`serverUrls`), the server instance id (`serverId`),
  `everConnected`, schedule cache, the last 50 teacher messages
  (`messageCache`), `localUnlock`, the DPAPI-protected `offlineUnlock`
  verifier, `offlinePasswordUntil`, legacy `unlockedUntil` and any unknown
  fields. A legacy `enrollmentKey` is ignored and removed.
- `prefs.json` — opaque preference object; the agent only reads `alwaysOnTop`
  and `keepFocus` for the tray.
- `device.json` — persistent `machineId`.
- `client.log` — append-only log.
- `agent-status.json` — latest version, connection and lock state (read by
  `iLockUpdater.exe` during the 90-second post-update health check).
- `updates/client-<version>.zip` — verified downloaded package awaiting apply.
- `update-result.json` — updater result consumed on the next agent start.

`bootstrap.json` is read (UTF-8 BOM tolerated) from the install root and
supplies `serverUrl` and/or an ordered `serverUrls` list (plus optional
`deviceName`; the installer wizard writes this and it replaces the saved
`state.json` name). A legacy `enrollmentKey` is ignored; devices register
automatically and no installation key is needed. When no address is configured
(or the known addresses keep failing), the agent probes the LAN over UDP 47800
and verifies the announced address with `/api/health`'s instance id; the
freshly installed client therefore needs no server IP at all. The deployment's
fixed server address (currently `10.0.68.207`) is tried direct-first; if it
does not answer, broadcast runs. If the broadcast gets no reply, the initial
discovery and adapter-change discovery also sweep the active private IPv4
subnets directly (prefix lengths of `/20` or longer, capped at 4096 addresses). See [PROTOCOL.md](PROTOCOL.md#lan-discovery). Development
overrides:
`ILOCK_SERVER_URL`, `ILOCK_UI_EXE` (UI executable instead of
`<agent dir>\iLockClient.exe`), `ILOCK_DISCOVERY=0` (disable LAN discovery;
with no server URL the settings window opens immediately) and
`ILOCK_SHELL_GUARD=0` (test/dev only: do not stop/restart explorer.exe during
lock-screen tests). `ILOCK_ENROLLMENT_KEY` is no longer read.

## Design

- `main.cpp` — mutex/single-instance signalling, DPI awareness, message loop.
- `agent_app.*` — hidden window, tray, lock state, schedule timers, state
  reporting, Wi-Fi-less server protocol handling and lifecycle.
- `agent_app_ui.cpp` — UI snapshots, UI process/pipe lifecycle, RPC dispatch and
  unlock request tracking. All mutable state is confined to the window thread;
  worker threads post messages to it.
- `discovery.*` — UDP LAN discovery, reply validation and `/api/health`
  instance-id verification.
- `webmonitor.*` — browser history / DNS cache / foreground-title scan,
  host-rule matching and per-host throttling for the website alerts.
- `self_uninstall.*` / `uninstall_cleanup.*` — remote uninstall forwarding to
  `iLockService`, the `--uninstall-cleanup` temporary helper for per-user
  installs, and the shared recursive cleanup used by both the agent and the
  privileged service.
- `agent_update.*` / `update_client.*` — silent-update offers, background
  WinHTTP download, size and SHA-256 verification, safe-apply timing (only when
  unlocked and no settings/message/confirm window is open), and handing off to
  `iLockUpdater.exe`. The updater switches versions, checks that the new agent
  reconnects, and rolls back on failure; failed versions are reported to the
  server and not retried automatically.
- `offline_unlock.h` — DPAPI-protected PBKDF2 verifier of the current
  lock-screen password. The server sends it as `config.offlineUnlock`; the agent
  caches it in `state.json` and uses it for offline unlock, exit and settings
  verification, while the local uninstaller reads the same field. Heartbeats
  sent in reply to server pings carry `offlineSalt` so the server re-pushes
  `config` when the configured password changes.
- `connection.*` — WinHTTP WebSocket client. One receiver thread uses blocking
  `WinHttpWebSocketReceive`; a sender thread serializes `WinHttpWebSocketSend`;
  a monitor thread sends the 15 s heartbeat, aborts a silent link after 45 s
  without any message, and cancels a blocked receive on stop/reconnect by
  starting a close handshake under the session's send lock. Reconnect uses
  `min(15000ms, 800ms * 1.6^attempt)`. Hello fields and the
  `welcome`/`config`/`lock` handling mirror the former Electron client's logic.
  The hello never carries an installation key and includes `ips` (every active
  non-loopback IPv4 adapter address, Wi-Fi/Ethernet/virtual). Multiple
  `serverUrls` are tried in order without waiting for the backoff between
  addresses; the backoff starts only after every address has failed, and a
  successful connection resets the next cycle to the first address. Fatal
  server errors (`disabled`, `blocked`, other protocol errors) stop the retry
  loop and surface the error. Changing the address set to one with no address
  in common with the old set (bootstrap, environment or `connection.set-server`)
  clears the old device credentials so the next hello registers again; adding,
  removing or reordering addresses of the same server keeps the device
  identity. `NotifyIpInterfaceChange` updates the hello snapshot, sends an
  `ips` update while connected and wakes the connection immediately when a
  network interface comes back, skipping the remaining reconnect backoff.
- `schedule.*` — port of `client/src/shared/schedule.js` (weekday sets,
  cross-midnight windows, minute resolution, overrides, `nextChangeAt`). IANA
  names map to Windows time zones via the registry (`TZI` blob and classic
  layout); unmapped zones fall back to the machine timezone.
- `ui_ipc.*` — byte-mode named pipe `\\.\pipe\iLockAgentUI` with
  `PIPE_REJECT_REMOTE_CLIENTS`. A single overlapped-I/O thread handles accept,
  reads, line parsing and the outbound queue.
- `ui_process.*` — spawns the configured UI executable and tracks its handle.
  An externally started `iLockClient.exe` is adopted only after its image path
  matches the configured UI path.
- `capture.*` — primary-display GDI capture and GDI+ JPEG encoding on a demand
  thread (`screen:start`/`screen:stop`), clamped to width 160–640, height 500,
  quality 20–50, interval 400–10000 ms.
- `config.*`, `util.*`, `system_helpers.*`, `log.*`, `tray.*` — files/paths,
  time/encoding helpers, host info, power commands, logging and tray menu.
  The agent hides the Windows taskbar and exits the current session's
  `explorer.exe` while locked (restoring both on unlock, UI fallback, shutdown,
  or agent crash via the taskbar guard). This removes the Start menu, action
  center and other shell surfaces that touchscreen edge gestures can open. The
  Electron lock surface can stay non-topmost and still cover the whole display
  without hiding ClassIsland-like topmost tools.

Electron is spawned when opening a lock/settings/message window and reused while
it is running. Snapshots are sent on every UI handshake in the protocol order;
window opens are queued until then. When the lock closes with no settings or
message window, the agent asks the UI to quit and force-terminates its owned
process if it does not exit. A UI disconnect while locked causes a respawn.

Unlock attempts/requests are forwarded with generated request IDs and 8 s
timeouts. Successful password unlocks are applied locally immediately. The
settings Connection tab uses the read-only `unlock.verify` RPC: the agent
forwards `unlock:verify` to the server and returns `{ok}`/`{ok:false,error}`
without touching lock state, overrides, local unlock, events or notifications;
a disconnect while pending fails immediately and a silent server times out
after 8 s. While disconnected, `unlock.attempt` and `unlock.verify` are checked
locally against the cached `offlineUnlock`; a successful unlock attempt stores a
local `offlinePasswordUntil`. Without that cache, offline unlock attempts fail.

Tray exit is password-gated: the tray opens an Electron exit-confirmation window
(`open exit-confirm`), whose `security.confirm` RPC sends
`action:authorize {action:"exit", password}`. Online, the server validates the
current lock-screen password and records a `client_exit` notify event; only then
does the agent exit, even while locked. Offline, the same RPC is checked against
the cached `offlineUnlock` and the agent exits without a `client_exit` event. A
device that has never connected exits directly; a managed device without a
cached verifier is refused. Cancelling (`security.cancel`) or a wrong password
never exits. The uninstaller performs the equivalent HTTP call
(`POST /api/client/action`), falling back to the same cached verifier when the
server is unreachable, and is handled outside the agent.
`unlock:accident` stores a local unlock (until the next scheduled lock start),
syncs it with `unlock:accident`, and clears it when the server confirms the
device is locked again. Teacher messages are persisted (50 maximum), deduplicated
by server id, acknowledged to the server, pushed to the UI, and shown via a popup
only while unlocked. Unlock requests carry the optional reason entered by the
student; an administrator's rejection is pushed to the lock UI as
`unlock-request:decision`.

Background toast capture is intentionally left to the on-demand Electron UI
process. Website monitoring runs in `webmonitor.*`: every 10 s it reads Chromium
and Firefox history databases (read-only via the system `winsqlite3.dll`), the
Windows DNS client cache and the foreground window title, matches hosts against
the server's `webMonitor.patterns`, and sends `web:report` for matches only.
Screen capture only uses the primary display.

## Tests

Close any running `iLockAgent.exe` first: the single-instance mutex/window is
per login session. Tests use a throw-away `APPDATA`, loopback servers and
never invoke the real shutdown/restart commands.

```text
build.ps1 -Tests          # C++ schedule tests (bin\schedule_tests.exe)
node tests/mock_ui.js     # UI-pipe snapshots, prefs, windows, second instance, exit
node tests/integration_test.js  # mock WebSocket server + mock UI: lock/unlock,
                                # messages, unlock RPCs, screen, heartbeat,
                                # reconnect, fatal error, clean shutdown
node tests/server_config_test.js # connection.set-server + bootstrap/state: ignore legacy
                                 # keys, reject bad URL, serverUrls persistence, keep creds
                                 # while address sets overlap, clear on server switch
node tests/multi_server_test.js  # ordered serverUrls fallback: dead -> A -> B, back to A
node tests/unlock_verify_test.js # unlock.verify: read-only server round-trip, timeout,
                                 # disconnect, cached-verifier offline verify/unlock/exit,
                                 # no lock/unlock side effects
node tests/exit_confirm_test.js # security.confirm action:authorize round-trip, wrong
                                # password rejection, cancel, exit while locked
node tests/web_monitor_test.js # seeded browser history -> web:report; allowed and
                               # old visits are not reported
```

`tests/wm_close_agent.ps1` posts `WM_CLOSE` to the hidden tray window so the Node
tests can exercise the clean-shutdown path; the tray's real "退出 iLock" item now
opens the Electron password dialog instead of quitting directly.
The tests fall back to killing the process if shutdown fails. The integration
test reports a warning but continues if the current session has no capturable
desktop. These tests connect to the pipe directly; they do not launch the real
Electron client. Point `ILOCK_UI_EXE` at the packaged `iLockClient.exe` to
exercise the spawn/terminate path end to end.

## Protocol interpretation notes

- `prefs.set` merges the supplied object into the current preferences so unknown
  keys are never lost; the UI normally sends the whole object.
- `messages.dismiss-all` clears the history, matching the old Electron
  implementation. `messages.dismiss` sets `dismissed: true`.
- Unlock RPC failures are returned with `ok:false`/`error` at the RPC envelope
  level *and* with `result:{ok:false,error}`; successful results follow the
  table in PROTOCOL.md. This accommodates both reasonable UI interpretations of
  the documented RPC shape.
- The agent only terminates UI processes it spawned or adopted after checking
  the executable path; a UI it did not start is only asked to quit.
- `connection.set-server` is the one runtime reconfiguration path. It takes an
  ordered `serverUrls` array (legacy `serverUrl` strings, including multi-line
  text, are also accepted), writes `state.json`, best-effort updates an existing
  `bootstrap.json` (`serverUrl` + `serverUrls`, dropping a legacy enrollment
  key), and rebuilds the WinHTTP connection. If the new list shares no address
  with the old list, `deviceId`/`deviceSecret` are cleared so the next hello
  registers again; the server reuses the existing record by `machineId` when it
  recognises the machine. Adding/removing/reordering addresses of the same
  server keeps the current credentials, as does saving the unchanged list.
- The server registers clients without keys: an invalid or stale
  `deviceId`/`secret` falls back to matching by `machineId` (or creating a new
  device) and returns fresh credentials in `welcome`; `disabled` devices are
  still rejected. The agent therefore has no auth-invalid/enroll-denied recovery
  branches and never sends `enrollmentKey`.
