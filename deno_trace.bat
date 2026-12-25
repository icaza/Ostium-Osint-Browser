@echo off

echo ======================================================
echo       TraceRoute by ICAZA MEDIA
echo ======================================================
echo.

REM Check for the presence of deno.exe in the current directory.
if not exist "%~dp0deno.exe" (
    echo [ERROR] deno.exe not found in the application directory!
    echo Download it from https://deno.com and place deno.exe here.
    pause
    exit /b 1
)

"%~dp0deno.exe" run --unstable-no-legacy-abort --allow-net=127.0.0.1:8000,ip-api.com:80 --allow-read="%~dp0TraceRoute" --allow-run=tracert "%~dp0TraceRoute\server.ts"
