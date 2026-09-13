#!/bin/bash
# Dev-режим pear-desktop: hot-reload, редактирование кода и плагинов.
# Плагины: src/plugins/ (встроенные), внешние — через меню Plugins.
cd "$(dirname "$0")"
unset ELECTRON_RUN_AS_NODE
export ELECTRON_DISABLE_SANDBOX=1
export NODE_ENV=development
exec pnpm dev
