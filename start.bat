@echo off
chcp 65001 >nul
cd /d "%~dp0"
echo Запускаю сервер GTA Online на http://localhost:8080 ...
start "" http://localhost:8080/
node server.js
pause
