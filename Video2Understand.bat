@echo off
chcp 65001 >nul
title Video2Understand - Video to Knowledge
cd /d "%~dp0"

where node >nul 2>nul
if errorlevel 1 (
    echo [ERROR] Node.js not found. Please install Node.js 24+ first.
    echo.
    pause
    exit /b 1
)

echo ============================================================
echo   Video2Understand - download video then transcribe to text
echo   Paste a Bilibili / YouTube video URL and press Enter.
echo   Example: https://www.bilibili.com/video/BV1HA8K68EVB/
echo   Only download content you are authorized to keep.
echo ============================================================
echo.

node --experimental-strip-types src/cli.ts %*

if errorlevel 1 (
    echo.
    echo [FAILED] Something went wrong - see the log above.
    echo Press any key to close this window...
    pause >nul
)
