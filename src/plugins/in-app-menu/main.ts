import { BrowserWindow, Menu, type MenuItem, type WebContents } from 'electron';

import type { InAppMenuConfig } from './constants';
import type { BackendContext } from '@/types/contexts';

export const onMainLoad = (ctx: BackendContext<InAppMenuConfig>) => {
  const { handle, send } = ctx.ipc;
  // ctx.window is a live getter retargeted on window recreation — destructuring
  // it once would capture a stale window that gets destroyed on recreate
  const win = ctx.window;
  win.on('close', () => {
    send('close-all-in-app-menu-panel');
  });

  // The '`' toggle is handled in the renderer (TitleBar) so it can be skipped
  // while typing in a text field — a localshortcut would swallow the keypress

  handle('get-menu', () =>
    JSON.parse(
      JSON.stringify(Menu.getApplicationMenu(), (key: string, value: unknown) =>
        key !== 'commandsMap' && key !== 'menu' ? value : undefined,
      ),
    ),
  );

  const getMenuItemById = (commandId: number): MenuItem | null => {
    const menu = Menu.getApplicationMenu();

    let target: MenuItem | null = null;
    const stack = [...(menu?.items ?? [])];
    while (stack.length > 0) {
      const now = stack.shift();
      now?.submenu?.items.forEach((item) => stack.push(item));

      if (now?.commandId === commandId) {
        target = now;
        break;
      }
    }

    return target;
  };

  // Scoped through ctx.ipc so the handler is removed on plugin unload;
  // with a single main window, ctx.window replaces event.sender
  handle('peard:menu-event', (commandId: number) => {
    const target = getMenuItemById(commandId);
    if (target)
      (
        target.click as (
          args0: unknown,
          args1: BrowserWindow | null,
          args3: WebContents,
        ) => void
      )(undefined, ctx.window, ctx.window.webContents);
  });

  handle('get-menu-by-id', (commandId: number) => {
    const result = getMenuItemById(commandId);

    return JSON.parse(
      JSON.stringify(result, (key: string, value: unknown) =>
        key !== 'commandsMap' && key !== 'menu' ? value : undefined,
      ),
    );
  });

  handle('window-is-maximized', () => ctx.window?.isMaximized());

  handle('window-close', () => ctx.window?.close());
  handle('window-minimize', () => ctx.window?.minimize());
  handle('window-maximize', () => ctx.window?.maximize());
  win.on('maximize', () => send('window-maximize'));
  handle('window-unmaximize', () => ctx.window?.unmaximize());
  win.on('unmaximize', () => send('window-unmaximize'));
};
