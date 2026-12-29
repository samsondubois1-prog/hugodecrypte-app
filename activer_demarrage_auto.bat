@echo off
title Installation du demarrage automatique - HugoDecrypte Hub v2
set "STARTUP_DIR=%APPDATA%\Microsoft\Windows\Start Menu\Programs\Startup"
set "VBS_FILE=%STARTUP_DIR%\HugoDecrypteHub.vbs"
set "APP_DIR=%~dp0"

echo Creation du lancement silencieux au demarrage de Windows...
(
  echo Set WshShell = CreateObject^("WScript.Shell"^)
  echo WshShell.CurrentDirectory = "%APP_DIR:~0,-1%"
  echo WshShell.Run "node server.js", 0, False
) > "%VBS_FILE%"

echo.
echo Termine ! Le serveur HugoDecrypte Hub v2 demarrera automatiquement en arriere-plan a chaque ouverture de session Windows.
echo Pour le desactiver, supprime simplement : "%VBS_FILE%"
echo.
pause
