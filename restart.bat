@echo off
chcp 65001 >nul 2>&1
title llm-team-proxy-switcher - Restart

echo.
echo  ╔════════════════════════════════════════════════════════╗
echo  ║   llm-team-proxy-switcher - Restart                    ║
echo  ╚════════════════════════════════════════════════════════╝
echo.

cd /d "%~dp0"

:: ── Check Node.js ──────────────────────────────────────────
where node >nul 2>&1
if %errorlevel% neq 0 (
    echo  [ERROR] Node.js not found. Please install Node.js first.
    echo  Download: https://nodejs.org/
    echo.
    pause
    exit /b 1
)

:: ── Stop existing proxy ────────────────────────────────────
:: Find and kill any node.exe process whose command line contains proxy.js
echo  Stopping existing proxy...
powershell -NoProfile -Command "Get-CimInstance Win32_Process -Filter \"Name='node.exe'\" | Where-Object { $_.CommandLine -like '*proxy.js*' } | ForEach-Object { Write-Host ('  Killed PID ' + $_.ProcessId); Stop-Process -Id $_.ProcessId -Force }" 2>nul
if %errorlevel% neq 0 (
    echo  [INFO] No running proxy found.
)

:: Wait for port to be released
timeout /t 2 /nobreak >nul

:: ── Start in a new window (detached, survives this script's exit) ─
echo.
echo  Starting proxy in a new window...
start "llm-team-proxy-switcher" node proxy.js

echo.
echo  [OK] Proxy restarted.
echo  View logs: type "log\llm-proxy.log"
echo  Stop:      run this script again, or close the proxy window.
echo.
