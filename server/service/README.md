# iLockServerLauncher

`iLockServerLauncher.exe` is the stable LocalSystem Windows service / launcher
installed by `server/installer/ilock-server.iss`. It owns the Python server
child, keeps the active release in a version directory, and switches/rolls back
when the server OTA module requests an update.

```powershell
iLockServerLauncher.exe --install     # create + start the iLockServer auto-start service
iLockServerLauncher.exe --uninstall   # stop + delete the service
iLockServerLauncher.exe --console     # supervise the child directly (development/testing)
```

No arguments means "run under the Service Control Manager". Installer layout:

```text
C:\Program Files\iLockServer\
  iLockServerLauncher.exe
  runtime\python.exe              # shared portable Python runtime
  releases\0.2.0\app\ilock_server\...
  releases\0.2.0\app\web\...
  releases\0.2.0\app\release.json
  releases\0.2.0\installed.json
  active.json                     # {"version":"0.2.0","previous":"","verified":true}
  data\                           # ilock.db, downloads, updates, updater apply/result
```

`active.json` pins the version to start. The legacy `app\` layout is still
accepted as a fallback when no versioned release exists. The launcher runs:

```text
runtime\python.exe -m ilock_server --host 0.0.0.0 --port 8000 \
  --data-dir <install>\data --downloads-dir <install>\data\downloads
```

with `releases\<version>\app` as the working directory and writes stdout/stderr
to `data\server.out.log` / `data\server.err.log`. `data\service.log` records
launcher decisions.

## Automatic switch / rollback

The OTA manager extracts a verified server ZIP to `releases\<version>\app` and
writes `data\update\apply.json` (`version`, `previous`, `sha256`). The launcher
detects it, stops the old Python child, atomically updates `active.json` with
`verified:false`, and starts the new release. It then polls
`http://127.0.0.1:8000/api/health` for up to 45 seconds:

- healthy: writes `verified:true` and `data\update\result.json` with
  `status:"succeeded"`;
- not healthy: restores the previous release (or the legacy `app`), starts it,
  and writes `status:"rolled-back"`.

`data\update\launcher-state.json` reports the current child state, and
`data\update\result.json` is shown by the management panel. The server package
shares `runtime\`; a release that needs new Python packages must be delivered by
the installer, not only OTA.

Build (same MinGW toolchain as the student agent; nlohmann JSON headers are
shared with the client agent):

```powershell
cd server/service
powershell -ExecutionPolicy Bypass -File build.ps1
```
