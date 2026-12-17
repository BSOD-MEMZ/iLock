@echo off
setlocal
chcp 65001 >nul
set "PYTHONUTF8=1"
cd /d "%~dp0"
set "PY=%~dp0.venv\Scripts\python.exe"
set "VENV=%~dp0.venv"

if not exist "%PY%" goto create
"%PY%" -c "import sys" >nul 2>nul
if errorlevel 1 goto rebuild
"%PY%" -c "import fastapi, uvicorn, tzdata" >nul 2>nul
if errorlevel 1 goto install
goto run

:create
echo [iLock] Creating Python virtual environment...
py -3 -m venv "%VENV%"
if exist "%PY%" goto install
python -m venv "%VENV%"
if exist "%PY%" goto install
goto venvfail

:rebuild
echo [iLock] Existing virtual environment is unusable; rebuilding...
rmdir /s /q "%VENV%"
goto create

:install
echo [iLock] Installing dependencies...
"%PY%" -m pip install --disable-pip-version-check -q -r requirements.txt
if errorlevel 1 goto pipfail
goto run

:run
echo [iLock] Starting server...
"%PY%" -m ilock_server --open-browser %*
set "RC=%ERRORLEVEL%"
endlocal & exit /b %RC%

:venvfail
echo [iLock] Failed to create .venv. Install Python 3.10+ and retry.
exit /b 1

:pipfail
echo [iLock] Failed to install dependencies. Check network access to PyPI and retry.
exit /b 1