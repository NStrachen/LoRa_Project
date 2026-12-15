@echo off
rem Windows: double-click to start the collector + map.
cd /d "%~dp0"
where py >nul 2>nul
if %errorlevel%==0 (
  py -3 run.py %*
) else (
  where python >nul 2>nul || (echo Python is not installed. Get it from python.org and tick "Add python.exe to PATH". & pause & exit /b)
  python run.py %*
)
echo.
pause
