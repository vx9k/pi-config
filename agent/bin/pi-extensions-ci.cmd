@echo off
rem pi-extensions-ci — Windows entry point for the cross-platform Node runner.
setlocal
node "%~dp0pi-extensions-ci.mjs" %*
exit /b %ERRORLEVEL%
