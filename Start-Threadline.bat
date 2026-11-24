@echo off
title Threadline
cd /d "%~dp0"
where node >nul 2>nul
if errorlevel 1 (
  echo Node.js 22 or newer is required. Download it from https://nodejs.org
  pause
  exit /b 1
)
set THREADLINE_OPEN=1
node server.mjs
if errorlevel 1 pause
