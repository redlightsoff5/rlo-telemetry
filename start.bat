@echo off
REM ============================================================
REM  RLO-TELEMETRY - local launcher
REM  Double-click this file to start the app.
REM ============================================================
setlocal
cd /d "%~dp0"

REM --- create venv on first run ---
if not exist ".venv\Scripts\python.exe" (
  echo First run: creating Python environment...
  python -m venv .venv
  if errorlevel 1 (
    echo.
    echo ERROR: Could not create the environment. Is Python installed?
    echo Download it from https://www.python.org/downloads/ and tick "Add to PATH".
    pause
    exit /b 1
  )
  echo Installing dependencies ^(this happens once, may take a few minutes^)...
  ".venv\Scripts\python.exe" -m pip install --trusted-host pypi.org --trusted-host files.pythonhosted.org -r requirements.txt
)

REM --- open the browser shortly after the server starts ---
start "" /b cmd /c "timeout /t 3 >nul & start http://127.0.0.1:8000"

echo.
echo  RLO-TELEMETRY is starting at http://127.0.0.1:8000
echo  Keep this window open while you use the app. Close it to stop.
echo.
".venv\Scripts\python.exe" backend\app.py

pause
