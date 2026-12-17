@echo off
setlocal
chcp 65001 >nul
set "PYTHONUTF8=1"
cd /d "%~dp0"
set "PY=%~dp0.venv\Scripts\python.exe"

if exist "%PY%" goto checkdeps
echo [iLock] Creating Python virtual environment...
py -3 -m venv .venv
if exist "%PY%" goto install
python -m venv .venv
if exist "%PY%" goto install
goto venvfail

:checkdeps
"%PY%" -c "import fastapi, uvicorn, tzdata" >nul 2>nul
if errorlevel 1 goto install
goto run

:install
echo [iLock] Installing dependencies...
"%PY%" -m pip install --disable-pip-version-check -q -r requirements.txt
if errorlevel 1 goto pipfail
goto run

:run
echo [iLock] Starting server...
"%PY%" -m ilock_server %*
set "RC=%ERRORLEVEL%"
endlocal & exit /b %RC%

:venvfail
echo [iLock] Failed to create .venv. Install Python 3.10+ and retry.
exit /b 1

:pipfail
echo [iLock] Failed to install dependencies. Check network access to PyPI and retry.
exit /b 1