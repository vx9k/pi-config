@echo off
rem pi-sandbox — Windows entry point (delegates into WSL when configured).
setlocal
node "%~dp0pi-sandbox.mjs" %*
exit /b %ERRORLEVEL%
