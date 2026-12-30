@echo off
setlocal EnableExtensions DisableDelayedExpansion
rem OpenCode Infinite terminal launcher.
rem
rem Starts the local egress controller (if it is not running), points this process at
rem its loopback proxy and runs the stock OpenCode CLI. Interactive launches get
rem --standalone so the TUI keeps the OpenCode Infinite plugin from cli.json.
rem
rem Set OPENCODE_INFINITE_DISABLE=1 to run the stock CLI untouched.
rem Set OPENCODE_INFINITE_NO_STANDALONE=1 to skip adding --standalone.

set "OC_EXE=%LOCALAPPDATA%\OpenCode\bin\opencode.exe"
if not defined LOCALAPPDATA set "OC_EXE="
if defined OPENCODE_INFINITE_EXE set "OC_EXE=%OPENCODE_INFINITE_EXE%"

if "%OPENCODE_INFINITE_DISABLE%"=="1" goto plain
if not defined OC_EXE goto plain
if not exist "%OC_EXE%" goto plain

rem Help and version output need neither the controller nor the proxy.
if /i "%~1"=="--help" goto passthru
if /i "%~1"=="-h" goto passthru
if /i "%~1"=="--version" goto passthru
if /i "%~1"=="-v" goto passthru
if /i "%~1"=="--completions" goto passthru
if /i "%~1"=="--wizard" goto passthru

set "OC_INF_CTL=%LOCALAPPDATA%\opencode-infinite-terminal\app\controller\infinite-controller.mjs"
if not exist "%OC_INF_CTL%" goto plain

where node >nul 2>nul
if errorlevel 1 goto plain

rem Another VPN client or a proxy wrapper can leave HTTP(S)_PROXY / ALL_PROXY in the shell.
rem Clear them first so the controller starts without them, and the CLI only ever sees the
rem controller's proxy below. (The Windows system proxy is ignored too: the CLI, its MCP
rem servers and plugin requests take the environment, not WinINET.)
set "HTTP_PROXY="
set "HTTPS_PROXY="
set "http_proxy="
set "https_proxy="
set "ALL_PROXY="
set "all_proxy="

node "%OC_INF_CTL%" ensure >nul 2>nul
if errorlevel 1 goto no_controller

set "HTTP_PROXY=http://127.0.0.1:41080"
set "HTTPS_PROXY=http://127.0.0.1:41080"
set "http_proxy=http://127.0.0.1:41080"
set "https_proxy=http://127.0.0.1:41080"
set "NO_PROXY=localhost,127.0.0.1,::1"
set "no_proxy=localhost,127.0.0.1,::1"

rem Subcommands run as-is; everything else is an interactive launch.
if "%~1"=="" goto interactive
set "ARG1=%~1"
for %%C in (upgrade update uninstall acp api debug auth mcp plugin models stats mini run session service serve reload machine pair) do if /i "%ARG1%"=="%%C" goto passthru
goto interactive

:interactive
if "%OPENCODE_INFINITE_NO_STANDALONE%"=="1" goto passthru
"%OC_EXE%" --standalone %*
exit /b %ERRORLEVEL%

:passthru
"%OC_EXE%" %*
exit /b %ERRORLEVEL%

:no_controller
rem The controller did not answer: still run the CLI, but say that it is not behind Infinite
rem (otherwise the system's own network - a VPN TUN, the system proxy - would carry it).
echo OpenCode Infinite: egress controller did not start - starting the stock CLI without the Infinite proxy. 1>&2

:plain
if not defined OC_EXE goto plainpath
if not exist "%OC_EXE%" goto plainpath
"%OC_EXE%" %*
exit /b %ERRORLEVEL%

:plainpath
opencode.exe %*
exit /b %ERRORLEVEL%
