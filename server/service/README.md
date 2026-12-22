# iLockServerService

`iLockServerService.exe` runs the Python iLock server as a LocalSystem Windows
service. It is installed by `server/installer/ilock-server.iss` (installed
automatically at boot) and removed by the same installer's uninstaller.

```powershell
iLockServerService.exe --install     # create + start an auto-start service
iLockServerService.exe --uninstall   # stop + delete the service
iLockServerService.exe --console     # run the child directly (development)
```

No arguments means "run under the Service Control Manager". The wrapper
expects the installer layout:

```text
C:\Program Files\iLockServer\
  iLockServerService.exe
  runtime\python.exe          # portable Python runtime
  app\ilock_server\...        # server source
  app\web\...                 # admin panel
  data\ilock.db               # persistent data
  data\downloads\             # student installers and packages
```

The service runs `python -m ilock_server --host 0.0.0.0 --port 8000 --data-dir
<install>\data --downloads-dir <install>\data\downloads` with `app` as the
working directory, restarts the child if it exits, and redirects stdout/stderr
to `data\server.out.log` and `data\server.err.log`. `data\service.log` records
start failures and child exits.

Build (same MinGW toolchain as the student agent):

```powershell
cd server/service
powershell -ExecutionPolicy Bypass -File build.ps1
```
