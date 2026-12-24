@echo off
setlocal
cd /d "%~dp0" || exit /b 1
echo Open http://127.0.0.1:12022/ when the server is ready. Keep this window open.
if exist "%USERPROFILE%\.bun\bin\bun.exe" set "PATH=%USERPROFILE%\.bun\bin;%PATH%"
where bun.exe >nul 2>&1
if not errorlevel 1 (
  bun.exe practice/server.mjs
) else (
  where npx.cmd >nul 2>&1
  if errorlevel 1 (
    echo Please install Bun 1.3 from https://bun.sh and try again.
    pause
    exit /b 1
  )
  call npx.cmd bun@1.3.14 practice/server.mjs
)
if errorlevel 1 pause
