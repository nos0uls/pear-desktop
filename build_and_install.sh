#!/bin/bash
# Автосборка pear-desktop: git pull -> pnpm install -> сборка -> установка в ~/Apps.
# Запускай когда хочешь обновиться на новую версию или собрать свои правки.
set -e
cd "$(dirname "$0")"

git pull --ff-only || echo "[warn] git pull failed — собираю локальные изменения"
pnpm install

# Чистая сборка + electron-builder -> pack/*.AppImage (только x64)
pnpm clean && pnpm build && pnpm electron-builder --linux AppImage:x64 -p never

APPIMAGE=$(ls -t pack/*.AppImage dist/*.AppImage 2>/dev/null | head -1)
if [ -z "$APPIMAGE" ]; then
    echo "[error] AppImage не найден в dist/"; exit 1
fi
mkdir -p ~/Apps
cp "$APPIMAGE" ~/Apps/pear-desktop.AppImage
chmod +x ~/Apps/pear-desktop.AppImage
echo "[ok] Установлено: ~/Apps/pear-desktop.AppImage"
echo "Запуск: из меню приложений 'Pear Desktop' или напрямую."
