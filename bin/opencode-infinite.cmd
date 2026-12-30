@echo off
setlocal EnableExtensions DisableDelayedExpansion
rem OpenCode Infinite controller helper: status, ensure, stop, serve.
if "%~1"=="" goto usage

set "OC_INF_CTL=%LOCALAPPDATA%\opencode-infinite-terminal\app\controller\infinite-controller.mjs"
if not exist "%OC_INF_CTL%" (
  echo OpenCode Infinite Terminal is not installed.
  echo Run install.ps1 from the opencode-infinite-terminal folder first.
  exit /b 1
)
where node >nul 2>nul
if errorlevel 1 (
  echo Node.js was not found on PATH. Install Node.js 20 or newer.
  exit /b 1
)
node "%OC_INF_CTL%" %*
exit /b %ERRORLEVEL%

:usage
echo Usage: opencode-infinite ^<serve^|ensure^|status^|stop^> [--port-proxy N] [--port-api N] [--home DIR]
echo.
echo   serve     run the controller in this window
echo   ensure    start it in the background if it is not running
echo   status    show the mode, connection and settings
echo   stop      stop the background controller
exit /b 2
