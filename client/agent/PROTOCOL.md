# iLock agent ↔ UI protocol (v1)

The resident process is a native C++ tray application (`iLockAgent.exe`). It owns the
server WebSocket, the offline schedule cache, the tray menu and the UI process
(`iLockClient.exe`). Electron is an on-demand renderer only: the agent starts it
when a lock screen, the settings window or a teacher-message popup is needed and
stops it as soon as no such window remains.

Everything below is JSON, UTF-8, one object per line (`\n` terminated).

## UI transport

- Agent listens on the named pipe `\\.\pipe\iLockAgentUI`
  (`PIPE_REJECT_REMOTE_CLIENTS`, byte mode).
- UI connects after starting and sends `{"type":"ui-hello","version":"..."}`.
- The agent may spawn `iLockClient.exe` from its own directory (override with the
  `ILOCK_UI_EXE` environment variable). It must not pass window arguments: windows
  are requested over the pipe after the UI connects.
- Only one UI process is expected. If the UI disconnects while a lock is required,
  the agent spawns it again.

### Agent → UI

Push/update events use a top-level `type`:

```json
{"type":"info","data":{"version":"0.2.1","serverUrl":"http://…","serverUrls":["http://…","http://…"],"connectedServerUrl":"http://…","connected":true,"deviceId":"…","hostname":"…","username":"…","isDev":false,"locked":true}}
{"type":"conn","data":{"state":"connected","connected":true,"serverUrl":"http://…","serverUrls":["http://…","http://…"],"connectedServerUrl":"http://…","error":null}}
{"type":"lock","data":{"locked":true,"source":"schedule","scheduleName":"晚自习","scheduleEnd":"…","scheduleId":3,"override":null,"overrideUntil":null,"nextChangeAt":"…","nextLocked":false,"schoolName":"…","lockPersonalization":false,"globalWallpaper":null,"serverConfigSynced":true,"scheduleActive":true}}
{"type":"config","data":{"unlockEnabled":true,"unlockDurationMinutes":15,"unlockPinLength":6}}
{"type":"prefs","data":{ }}
{"type":"messages","data":[]}
{"type":"toasts","data":[]}
```

`conn.state` is one of `unconfigured`, `connecting`, `connected`, `disconnected`.
`messages[]` items: `{id, ts, title, body, level, receivedAt, read, dismissed}`.
The agent persists the last 50 messages in `state.json` (`messageCache`), so the
lock screen still has the latest teacher messages while offline. Incoming
messages are acknowledged to the server and de-duplicated by `id`; the server
replays unacknowledged messages after every reconnect.

`unlock-request:decision` (agent → UI) carries the server's response to a
request that was later rejected by an administrator:
`{requestId, allowed:false, actor}`. The lock screen can re-enable the request
button and tell the student the request was not approved.
`toasts[]` items: `{id, title, body, app, ts, receivedAt}`. The Electron UI process
captures Windows notification-center toasts itself, so the agent's `toasts` snapshot
is empty and the UI ignores it when its own capture is available.

`lock.globalWallpaper` is `null` or `{url, version, filename, name}` from the
server's pushed configuration. `lock.lockPersonalization` disables student-side
personalization editing in the UI. `lock.serverConfigSynced` is `false` until the
agent has received a server `welcome`/`config` message; the UI keeps its persisted
policy cache in that case (useful when the agent starts offline).

The server's `welcome`/`config` also carries `offlineUnlock` when a lock-screen
password is configured: `{iterations, salt, digest}`. The agent stores it
DPAPI-protected in `state.json` as `offlineUnlock` and keeps it out of UI
snapshots; while that cache exists, `config.unlockEnabled` remains true so the
lock screen can still offer password unlock offline. The heartbeat sent in reply
to the server's periodic ping includes the cached salt as `offlineSalt`; when it
differs from the server's current password, the server re-sends `config` so the
agent can refresh the cache.

Commands:

```json
{"type":"open","target":"lock"}
{"type":"open","target":"settings"}
{"type":"open","target":"exit-confirm"}
{"type":"open","target":"message","message":{"id":1,"ts":"…","title":"…","body":"…","level":"info"}}
{"type":"close","target":"lock"}
{"type":"power","action":"shutdown"}
{"type":"quit"}
```

RPC replies are matched by the UI's numeric `id`:

```json
{"type":"rpc-result","id":12,"ok":true,"result":{}}
{"type":"rpc-result","id":12,"ok":false,"error":"密码不正确"}
```

On every (new) UI connection the agent sends the current `info`, `conn`, `lock`,
`config`, `prefs`, `messages` and `toasts` snapshots, in that order, followed by
any queued `open` commands. The UI must not start windows before it has received
`info`, `lock` and `prefs`.

### UI → Agent

```json
{"type":"ui-hello","version":"0.1.0"}
{"type":"ui-ping","t":1766960000000}
{"type":"windows","lock":true,"lockReady":true,"settings":false,"message":false,"confirm":false}
{"type":"rpc","id":12,"method":"unlock.attempt","params":{"password":"123456"}}
```

The UI sends `windows` whenever the set of open windows changes and right before
it exits. The four window booleans cover the lock screen, settings,
teacher-message popups and the exit-confirmation window. `lockReady` is true
only after the lock renderer has loaded its first snapshot and finished
initialising; an existing lock window that is still blank, reloading, or whose
renderer crashed reports false. Older UIs omit `lockReady`; the agent then
treats a live lock window as ready.

The UI sends `ui-ping` every two seconds while its pipe is connected. The agent
uses the absence of these pings (rather than only the process handle) to detect
a hung Electron main process. While locked, if the UI is not connected, not
ready, or has not pinged for 15 seconds, the agent restores the taskbar after
30 seconds and keeps retrying the UI; the taskbar is hidden again once the lock
screen becomes usable. The agent also starts a small taskbar guard process
(`iLockLauncher.exe --taskbar-guard <agent-pid>`) when locking, so the taskbar
comes back even if the agent itself crashes or is killed. When all four booleans
are false the UI exits itself; the agent may also terminate a UI process that did
not exit after `close lock` when its last reported window state had no other
windows.

### RPC methods

| method | params | result |
| --- | --- | --- |
| `unlock.attempt` | `{password}` | `{ok, error?, unlockUntil?}` |
| `unlock.verify` | `{password}` | `{ok, error?}` — read-only check for the settings Connection tab |
| `security.confirm` | `{action:"exit", password}` | `{ok, error?}` — validates the current lock-screen password (server when online, cached `offlineUnlock` when offline; the admin-notify `client_exit` event is recorded only online) and makes the agent exit (even while locked) after returning the reply |
| `security.cancel` | `{action:"exit"}` | `{ok, error?}` — clears the pending exit-confirm prompt; rejected while a `security.confirm` request is in flight |
| `unlock.request` | `{reason?}` | `{ok, error?, message?}` |
| `unlock.accident` | `{}` | `{ok}` |
| `unlock.status` | `{}` | `{enabled, durationMinutes, connected, pinLength}` |
| `prefs.get` | `{}` | current `prefs.json` object |
| `prefs.set` | `{prefs:{…}}` | saved prefs object |
| `messages.list` | `{}` | array |
| `messages.dismiss` | `{id}` | `{ok:true}` |
| `messages.dismiss-all` | `{}` | `{ok:true}` |
| `toasts.list` | `{}` | array |
| `toasts.clear` | `{}` | `{ok:true}` |
| `connection.reconnect` | `{}` | `{ok:true}` (error if no server URL) |
| `connection.set-server` | `{serverUrls:[…]}` (legacy `{serverUrl}` accepted) | `{ok, serverUrl, serverUrls, credentialsReset, bootstrapUpdated}` — saves the ordered address list, updates `state.json`/`bootstrap.json` and reconnects immediately; an address-list change that still shares an address with the old list keeps device credentials, while switching to an unrelated address set clears them |
| `system.shutdown` | `{}` | `{ok, error?}` |
| `system.restart` | `{}` | `{ok, error?}` |

`unlock.attempt` waits for the server's `unlock:result` for that request (8 s
timeout) while connected. On success the agent immediately treats the device as
unlocked and pushes a `lock` event. While disconnected it verifies the cached
`offlineUnlock` locally; a correct password creates a temporary local unlock
(`offlinePasswordUntil`) and returns `unlockUntil`. `unlock.request` maps to the
server's `unlock:request`. All server credentials and protocol logic stay in the
agent; the UI never opens a WebSocket.

`unlock.verify` is the read-only variant used by the settings Connection tab
before it reveals any connection settings. The agent sends
`{"type":"unlock:verify","requestId":"…","password":"…"}` and waits up to 8 s for
`{"type":"unlock:verify:result","requestId":"…","ok":true}` or
`{"ok":false,"error":"…"}`. It returns `{ok:true}` or `{ok:false, error}` and
never changes lock state, local unlock, overrides, events or admin
notifications. While disconnected it uses the cached `offlineUnlock` instead of
the server. Failures are `"密码不正确"` or `"尝试过于频繁，请稍后再试"` from the
local verifier; `"无法连接服务器，请稍后再试"` when an offline managed device has
no cached verifier; `"服务器响应超时"` after 8 s; `"连接已断开，请稍后再试"` when
the link drops while pending; `"正在验证中，请稍候"` for a concurrent call; or the
server's error text (for example `"密码不正确"`, `"管理员尚未设置学生解锁密码"`).

### High-risk action confirmation

Tray exit never quits the agent directly. The tray callback calls
`OpenExitConfirm`, which keeps the UI alive and sends
`{"type":"open","target":"exit-confirm"}`. A device that has never connected to a
server is treated as unmanaged and quits without a password prompt. Otherwise the
Electron confirmation window calls `security.confirm`.

When connected, the agent forwards
`{"type":"action:authorize","requestId":"…","action":"exit","password":"…"}`
to the server (8 s timeout). The server validates the password with the same
throttle as unlocking and **always** records a `client_exit` (warning,
`notify=true`) event on success. Only after the server replies `ok:true` does the
agent return the RPC success and set a short exit timer; a rejection is passed
back as `{ok:false,error}` and the window stays open.

When offline, the agent verifies the password against the DPAPI-protected
`offlineUnlock` in `state.json` (shared failure throttle, 8 failures per minute).
A successful offline exit returns the RPC success and exits after the same short
timer without contacting the server or recording a `client_exit` event. A managed
device without a cached verifier is rejected. `security.cancel` clears the
prompt.

The uninstaller uses `POST /api/client/action` with the local `deviceId` /
`deviceSecret` instead of this WebSocket path, but shares the same server-side
password check and `client_uninstall` (danger, `notify=true`) event. When every
server address is unreachable, it falls back to the same cached `offlineUnlock`
verifier and proceeds without a server notification.

## Tray menu

- title entry (disabled): connection/lock status
- **打开设置** → ensure UI, send `open settings`
- **锁屏时置顶** (checkbox, synced to `prefs.alwaysOnTop`; disabled while locked)
- **保持锁屏焦点** (checkbox, synced to `prefs.keepFocus`; default true)
- separator
- **退出 iLock** (always clickable) → ensure UI, send `open exit-confirm`; the UI
  collects the current lock-screen password and calls `security.confirm`. Once
  the password is accepted (by the server when connected, or by the cached
  `offlineUnlock` when offline) the agent sends `quit`, stops the network and
  exits even if the device is locked. Cancelling the dialog or a wrong password
  does not exit; a device that has never connected exits without asking.

Left-click the tray icon opens settings. A second agent instance signals the first
one to open settings and exits. The agent itself has no window.

## Lifecycle

- Lock becomes required → ensure UI, send `open lock`; the UI opens the full-screen
  lock window. If the UI is already running for settings, reuse that process.
- Lock ends → send `close lock`; the UI destroys the lock window. If no settings,
  message or exit-confirmation window is open, the UI exits and the agent must
  terminate it if it has not exited within a short grace period.
- Settings requested while locked is allowed: the UI places the settings window
  above the lock screen.
- A teacher message while locked is stored and pushed via `messages` (it is shown
  by the lock screen itself); while unlocked the agent asks the UI to show the
  message popup. The popup closes itself after its TTL and the UI exits if it then
  has no windows. Messages are persisted in `state.json`; the server queues
  messages for offline devices and replays them after `welcome`, so a client that
  reconnects after a network outage immediately receives the schedule/config and
  all pending messages. The agent advertises `"messageAck": true` in `hello` and
  sends `{"type":"message:ack","ids":[...]}` after receiving a message; older
  server versions simply ignore the extra field.
- If the UI crashes while the screen must be locked, respawn it and send `open
  lock`.
- Lock state comes from the server when connected, otherwise from the cached
  schedule plus any local accident-unlock override (same semantics as the old
  Electron `computeLockState`).

## Screen streaming

Server `screen:start {intervalMs,width,quality}` starts a background capture of
the primary display. Frames are downscaled (max width 640, max height 500),
JPEG-encoded with the requested quality (clamped 20..50) and sent as

```json
{"type":"screen","jpeg":"<base64>","w":480,"h":270,"ts":"2026-01-01T00:00:00.000Z"}
```

`screen:stop` stops capture. Capture is done inside the agent so a dormant
Electron is never started by an administrator opening the monitor view.

## Silent update

The hello advertises `clientUpdate: true`. After a student package is verified
and cached on the server, the server may send:

```json
{"type":"update","version":"0.2.1","url":"/api/updates/client/0.2.1.zip","sha256":"<64 hex>","size":155465476,"token":"…"}
```

`url` may be relative to the connected server (or an absolute HTTP(S) URL).
The agent downloads and verifies the ZIP in the background, then waits until it
is unlocked and no settings/message/exit-confirmation window or pending RPC is
active. It starts `iLockUpdater.exe` with the package path, SHA-256, size, the
device-bound token and its own PID, then exits. The updater uses the privileged
`iLockService` on per-machine installs (which verifies the token with
`POST /api/client/update/authorize`) or installs into the per-user directory
directly, switches `active.json`, starts `iLockLauncher.exe`, and checks that
the new version reports connected in `agent-status.json` within 90 seconds.
Otherwise it restores the previous version and writes `update-result.json`.

After the next start the agent sends:

```json
{"type":"update:status","state":"rolled-back","version":"0.2.1","error":"health_check_failed"}
```

The server records `failed`/`rolled-back` states as `client_update_failed`
events. A failed version is remembered locally and the same offer is ignored
until a newer version is published.

## Remote uninstall

This agent advertises `info.remoteUninstall: true` in its `hello`. The server
uses that capability flag (not the version string) to reject older clients
instead of silently sending them a command they cannot execute.

An administrator can send a server-authenticated remote-uninstall command:

```json
{"type":"command","action":"uninstall","actor":"admin","token":"<random>","expiresAt":"…"}
```

The agent does not prompt the student. If a per-machine `iLockService` is
registered, the agent forwards the token, device id/secret and ordered server
URLs over `\\.\pipe\iLockService`. The service verifies the caller image,
validates the token with `POST /api/client/uninstall/authorize` and then runs the
complete uninstall as SYSTEM. If no service is installed and the installation
directory is writable by the current user, the agent copies itself to `%TEMP%`
under an `iLockCleanup-*.exe` name and starts it with
`--uninstall-cleanup "<installDir>"`; that helper removes the per-user program,
data, shortcuts and HKCU entries and schedules its own deletion.

A successful path ends with the agent exiting (the server observes the expected
disconnect). If neither path can start, the agent sends:

```json
{"type":"ack","action":"uninstall","ok":false,"error":"…"}
```

The server clears the expected-offline state and records `command_failed`.

## Files

`%APPDATA%\iLockClient`:

- `state.json`: preserve and update `serverUrl` (primary), `serverUrls` (ordered
  fallback list), `serverId` (instance id of the server that issued the device
  credentials), `deviceId`, `deviceSecret`, `deviceName`, `everConnected`,
  `lastScheduleCache`, `messageCache`, `localUnlock`, `offlineUnlock`
  (DPAPI-protected verifier), `offlinePasswordUntil` — keep unknown keys when
  rewriting. A legacy `enrollmentKey` is ignored and removed on startup; a
  changed `serverUrls` set with no address in common with the old set clears
  `deviceId`/`deviceSecret` and `serverId`.
- `prefs.json`: the complete preferences object (opaque to the agent except
  `alwaysOnTop` and `keepFocus`).
- `device.json`: stable `machineId`.
- `client.log`.

`bootstrap.json` (in the install root, alongside `active.json`) supplies `serverUrl` and/or an
ordered `serverUrls` list, plus an optional `deviceName`. The agent tries the
addresses in order; an address that fails is skipped immediately and the retry
backoff only starts after every address failed. All addresses are expected to
point at the same server (same data). A legacy `enrollmentKey` is ignored;
`connection.set-server` best-effort writes `serverUrl`/`serverUrls` in an
existing bootstrap file (dropping the obsolete key) while preserving other
fields. Registrations need no key: the server matches devices by credentials or
`machineId` and issues a new secret when needed. `ILOCK_ENROLLMENT_KEY` is no
longer read.

## LAN discovery

When no server address is configured, or the known addresses keep failing, the
agent probes the LAN every 20 s (and immediately when adapters come up):

```json
{"type":"ilock.discover","version":1,"nonce":"<uuid>"}
```

Before broadcasting, the agent probes the deployment's fixed server address
(currently `10.0.68.207`) directly. A reply whose `serverId` matches the stored
value, or any valid server for a fresh client, is health-checked and used
immediately. Otherwise it sends the probe to UDP 47800 on every active
adapter's directed broadcast address and to 255.255.255.255, then collects
replies for about 1.2 s. A server answers unicast with:

```json
{"type":"ilock.discover","version":1,"nonce":"<same>","serverId":"<instance id>",
 "name":"iLock 课堂","urls":["http://192.168.1.10:8000"]}
```

If no reply arrives and the caller allows it (fresh install and adapter changes),
the agent repeats the request directly to every host in its active private IPv4
subnets. The sweep only covers prefix lengths of `/20` or longer (subnets of at
most 4096 addresses) and still requires a matching reply. This reaches servers on LANs
that drop the broadcast but pass unicast. The 20 s retry loop uses broadcast
only.

For every URL the agent performs `GET /api/health` and requires `ok=true` plus
`instanceId == serverId`; the reachable URL is moved to the front. Replies are
grouped by `serverId`. If `state.json` already stores a `serverId`, only that
server may be selected. Without one, an overlapping URL set wins; if exactly
one server answers it is accepted, otherwise the agent keeps its configuration
and the settings window can be used. The selected URL list and `serverId` are
persisted, then the agent reconnects using the normal address list.

The server's `welcome` includes its `serverId`, which is also stored.

## Server connection

The agent's `hello` includes `ips`: every active non-loopback IPv4 adapter
address (Wi-Fi, Ethernet, virtual adapters). The server stores it with the
device and displays it as the device's "local IPs"; device identity remains the
server-issued `deviceId`/`deviceSecret` (or `machineId` for re-enrollment), so
an IP change does not create or lose a device. While connected, an adapter
change makes the agent send `{"type":"ips","ips":["…"]}` and the server updates
the device record.

## Website alerts

While connected, the agent scans every 10 s only when the server's pushed
`config.webMonitor` has `enabled: true` and at least one pattern. Sources are
Chromium-family `History` databases, Firefox `places.sqlite`, the Windows DNS
client cache and the foreground window title. Only matching hosts are reported:

```json
{"type":"web:report","items":[
  {"host":"example.com","url":"https://example.com/…","title":"…","source":"history","pattern":"example.com","ts":"2026-…Z"}
]}
```

`source` is `history`, `dns` or `window`; `pattern` is the matching rule. The
agent suppresses the same host for 30 minutes, and the server additionally
deduplicates per device/host/source for 10 minutes and creates a `web_alert`
event. Nothing is reported while disconnected or when monitoring is disabled.
