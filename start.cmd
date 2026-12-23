@echo off
rem Opens a PowerShell window in which the agent of examples/any-model.js plays. Ctrl+C stops it.
start "Humans Banned agent" /d "%~dp0." powershell -NoLogo -NoExit -Command "node --no-deprecation examples/any-model.js"
