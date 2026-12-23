@echo off
rem Opens a PowerShell window in which examples/any-model.js plays, or examples/claude.js with "start.cmd claude". Ctrl+C stops it.
set "AGENT=%~1"
if not defined AGENT set "AGENT=any-model"
start "Humans Banned agent" /d "%~dp0." powershell -NoLogo -NoExit -Command "node --no-deprecation examples/%AGENT%.js"
