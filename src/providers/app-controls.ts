import fs from 'node:fs';
import path from 'node:path';

import { app, BrowserWindow, ipcMain } from 'electron';
import is from 'electron-is';

import * as config from '@/config';

export const restart = () => restartInternal();

export const setupAppControls = () => {
  ipcMain.on('peard:restart', restart);
  ipcMain.handle('peard:get-downloads-folder', () => app.getPath('downloads'));
  ipcMain.on('peard:reload', () =>
    BrowserWindow.getFocusedWindow()?.webContents.loadURL(config.get('url')),
  );
  ipcMain.on('peard:unmute-audio', (event) =>
    event.sender.setAudioMuted(false),
  );
  ipcMain.handle('peard:get-path', (_, ...args: string[]) =>
    path.join(...args),
  );
};

function restartInternal() {
  const appImagePath = process.env.APPIMAGE ?? findAppImagePath();
  if (appImagePath) {
    // Re-mounting via FUSE fails for a process spawned during shutdown
    // (inherited fds) — extract and run instead
    app.relaunch({
      execPath: appImagePath,
      args: ['--appimage-extract-and-run', ...process.argv.slice(1)],
    });
  } else {
    // execPath is undefined for regular installs — default relaunch is fine
    app.relaunch({ execPath: process.env.PORTABLE_EXECUTABLE_FILE });
  }
  // Let the relaunched process take the single-instance lock even if it starts
  // before this process fully exits
  app.releaseSingleInstanceLock();
  app.quit();
}

// In an AppImage, process.execPath points into a temporary FUSE mount
// (/tmp/.mount_*) that disappears on exit, so relaunching it silently fails.
// The runtime process holding the mount stays alive and its exe points at the
// real .AppImage file — find it by the mount source name.
function findAppImagePath() {
  if (!app.isPackaged || !is.linux()) return undefined;
  try {
    const execDir = path.dirname(process.execPath);
    const mountSource = fs
      .readFileSync('/proc/mounts', 'utf8')
      .split('\n')
      .map((line) => line.split(' '))
      .find((fields) => fields[1] === execDir)?.[0];
    const sourceName = mountSource && path.basename(mountSource);
    if (!sourceName?.endsWith('.AppImage')) return undefined;
    for (const pid of fs.readdirSync('/proc')) {
      if (!/^\d+$/.test(pid)) continue;
      try {
        const exe = fs.readlinkSync(path.join('/proc', pid, 'exe'));
        if (path.basename(exe) === sourceName) return exe;
      } catch {
        // process gone or not readable
      }
    }
  } catch {
    // /proc unavailable
  }
  return undefined;
}

function sendToFrontInternal(channel: string, ...args: unknown[]) {
  for (const win of BrowserWindow.getAllWindows()) {
    win.webContents.send(channel, ...args);
  }
}

export const sendToFront =
  process.type === 'browser'
    ? sendToFrontInternal
    : () => {
        console.error('sendToFront called from renderer');
      };
