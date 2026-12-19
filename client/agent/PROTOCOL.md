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
{"type":"info","data":{"version":"0.1.0","serverUrl":"http://…","connected":true,"deviceId":"…","hostname":"…","username":"…","isDev":false,"locked":true}}
{"type":"conn","data":{"state":"connected","connected":true,"serverUrl":"http://…","error":null}}
{"type":"lock","data":{"locked":true,"source":"schedule","scheduleName":"晚自习","scheduleEnd":"…","scheduleId":3,"override":null,"overrideUntil":null,"nextChangeAt":"…","nextLocked":false,"licenseNotice":"…","schoolName":"…","lockPersonalization":false,"globalWallpaper":null,"serverConfigSynced":true,"scheduleActive":true}}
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

Commands:

```json
{"type":"open","target":"lock"}
{"type":"open","target":"settings"}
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
{"type":"windows","lock":true,"settings":false,"message":false}
{"type":"rpc","id":12,"method":"unlock.attempt","params":{"password":"123456"}}
```

The UI sends `windows` whenever the set of open windows changes and right before
it exits. When `lock`, `settings` and `message` are all false the UI exits itself;
the agent may also terminate a UI process that did not exit after `close lock`
when its last reported window state had no settings/message windows.

### RPC methods

| method | params | result |
| --- | --- | --- |
| `unlock.attempt` | `{password}` | `{ok, error?, unlockUntil?}` |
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
| `connection.set-server` | `{serverUrl, enrollmentKey?}` | `{ok, serverUrl, credentialsReset, bootstrapUpdated}` — updates proxy config and reconnects immediately |
| `system.shutdown` | `{}` | `{ok, error?}` |
| `system.restart` | `{}` | `{ok, error?}` |

`unlock.attempt` waits for the server's `unlock:result` for that request (8 s
timeout). On success the agent immediately treats the device as unlocked and
pushes a `lock` event. `unlock.request` maps to the server's `unlock:request`.
All server credentials and protocol logic stay in the agent; the UI never opens a
WebSocket.

## Tray menu

- title entry (disabled): connection/lock status
- **打开设置** → ensure UI, send `open settings`
- **锁屏时置顶** (checkbox, synced to `prefs.alwaysOnTop`; disabled while locked)
- **保持锁屏焦点** (checkbox, synced to `prefs.keepFocus`; default true)
- separator
- **退出 iLock** (disabled while locked) → send `quit`, stop network, exit

Left-click the tray icon opens settings. A second agent instance signals the first
one to open settings and exits. The agent itself has no window.

## Lifecycle

- Lock becomes required → ensure UI, send `open lock`; the UI opens the full-screen
  lock window. If the UI is already running for settings, reuse that process.
- Lock ends → send `close lock`; the UI destroys the lock window. If no settings or
  message window is open, the UI exits and the agent must terminate it if it has
  not exited within a short grace period.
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

## Files

`%APPDATA%\iLockClient`:

- `state.json`: preserve and update `serverUrl`, `deviceId`, `deviceSecret`,
  `enrollmentKey`, `deviceName`, `lastScheduleCache`, `messageCache`,
  `localUnlock` — keep unknown keys when rewriting.
- `prefs.json`: the complete preferences object (opaque to the agent except
  `alwaysOnTop` and `keepFocus`).
- `device.json`: stable `machineId`.
- `client.log`.

`bootstrap.json` (next to `iLockAgent.exe`) supplies `serverUrl` and
`enrollmentKey`; the agent must not overwrite it.
