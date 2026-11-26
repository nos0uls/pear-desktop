import { type BrowserWindow, globalShortcut } from 'electron';
import is from 'electron-is';
import {
  register as registerElectronLocalShortcut,
  unregister as unregisterElectronLocalShortcut,
} from 'electron-localshortcut';

import { getSongControls } from '@/providers/song-controls';

import { registerMPRIS } from './mpris';

import type { ShortcutMappingType, ShortcutsPluginConfig } from './index';
import type { BackendContext } from '@/types/contexts';

let currentWindow: BrowserWindow | undefined;
// Track what we registered so config changes can re-register without a restart
let registeredGlobalShortcuts: string[] = [];
let registeredLocalShortcuts: string[] = [];

function _registerGlobalShortcut(
  webContents: Electron.WebContents,
  shortcut: string,
  action: (webContents: Electron.WebContents) => void,
) {
  const registered = globalShortcut.register(shortcut, () => {
    action(webContents);
  });
  if (!registered) {
    console.warn('Failed to register global shortcut:', shortcut);
    return;
  }
  registeredGlobalShortcuts.push(shortcut);
}

function _registerLocalShortcut(
  win: BrowserWindow,
  shortcut: string,
  action: (webContents: Electron.WebContents) => void,
) {
  registerElectronLocalShortcut(win, shortcut, () => {
    action(win.webContents);
  });
  registeredLocalShortcuts.push(shortcut);
}

function unregisterShortcuts(win: BrowserWindow) {
  for (const shortcut of registeredGlobalShortcuts) {
    globalShortcut.unregister(shortcut);
  }
  registeredGlobalShortcuts = [];

  for (const shortcut of registeredLocalShortcuts) {
    unregisterElectronLocalShortcut(win, shortcut);
  }
  registeredLocalShortcuts = [];
}

function registerShortcuts(win: BrowserWindow, config: ShortcutsPluginConfig) {
  const songControls = getSongControls(win);
  const { playPause, next, previous } = songControls;

  if (config.overrideMediaKeys) {
    _registerGlobalShortcut(win.webContents, 'MediaPlayPause', playPause);
    _registerGlobalShortcut(win.webContents, 'MediaNextTrack', next);
    _registerGlobalShortcut(win.webContents, 'MediaPreviousTrack', previous);
  }

  const { global, local } = config;

  // A global binding shadows the same accelerator registered locally —
  // surface the conflict instead of letting the local one fail silently
  const globalAccelerators = new Set(
    Object.values(global).filter((accelerator) => accelerator),
  );
  for (const [action, accelerator] of Object.entries(local)) {
    if (accelerator && globalAccelerators.has(accelerator)) {
      console.warn(
        `Local shortcut "${accelerator}" (${action}) is shadowed by a global shortcut`,
      );
    }
  }

  const shortcutOptions = { global, local };

  for (const optionType in shortcutOptions) {
    registerAllShortcuts(
      shortcutOptions[optionType as 'global' | 'local'],
      optionType,
    );
  }

  function registerAllShortcuts(container: ShortcutMappingType, type: string) {
    for (const _action in container) {
      // HACK: _action is detected as string, but it's actually a key of ShortcutMappingType
      const action = _action as keyof ShortcutMappingType;

      if (!container[action]) {
        continue; // Action accelerator is empty
      }

      console.debug(
        `Registering ${type} shortcut`,
        container[action],
        ':',
        action,
      );
      const actionCallback: () => void = songControls[action];
      if (typeof actionCallback !== 'function') {
        console.warn('Invalid action', action);
        continue;
      }

      if (type === 'global') {
        _registerGlobalShortcut(
          win.webContents,
          container[action],
          actionCallback,
        );
      } else {
        // Type === "local"
        _registerLocalShortcut(win, local[action], actionCallback);
      }
    }
  }
}

export const onMainLoad = async ({
  getConfig,
  window,
}: BackendContext<ShortcutsPluginConfig>) => {
  const config = await getConfig();
  currentWindow = window;

  registerShortcuts(window, config);

  if (is.linux()) {
    registerMPRIS(window);
  }
};

export const onConfigChange = (newConfig: ShortcutsPluginConfig) => {
  // Re-register shortcuts live instead of requiring a restart
  if (!currentWindow || currentWindow.isDestroyed()) return;

  unregisterShortcuts(currentWindow);
  registerShortcuts(currentWindow, newConfig);
};
