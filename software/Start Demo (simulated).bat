@echo off
rem Windows: demo mode, 5 simulated buoys on Lake Mendota, live data, no radio needed.
cd /d "%~dp0"
where py >nul 2>nul
if %errorlevel%==0 (
  py -3 run.py --simulate %*
) else (
  python run.py --simulate %*
)
echo.
pause
