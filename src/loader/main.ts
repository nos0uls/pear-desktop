import { deepmerge } from 'deepmerge-ts';
import { type BrowserWindow, ipcMain } from 'electron';
import { allPlugins, mainPlugins } from 'virtual:plugins';

import * as config from '@/config';
import { t } from '@/i18n';
import { LoggerPrefix, startPlugin, stopPlugin } from '@/utils';

import type { BackendContext } from '@/types/contexts';
import type { PluginConfig, PluginDef } from '@/types/plugins';

const loadedPluginMap: Record<
  string,
  PluginDef<unknown, unknown, unknown>
> = {};
const ipcListenerMap: Record<
  string,
  { event: string; listener: (event: unknown, ...args: unknown[]) => void }[]
> = {};
const ipcHandlerMap: Record<string, string[]> = {};

// The current main window — shared by all plugin contexts so that a window
// recreation automatically retargets every plugin's `ctx.window`/`ipc.send`
let activeWindow: BrowserWindow | null = null;

const removeIpcListeners = (id: string) => {
  ipcListenerMap[id]?.forEach(({ event, listener }) => {
    ipcMain.removeListener(event, listener);
  });
  delete ipcListenerMap[id];
  ipcHandlerMap[id]?.forEach((event) => {
    ipcMain.removeHandler(event);
  });
  delete ipcHandlerMap[id];
};

const createContext = (id: string): BackendContext<PluginConfig> => ({
  getConfig: async () =>
    deepmerge(
      (await allPlugins())[id].config ?? { enabled: false },
      config.get(`plugins.${id}`) ?? {},
    ) as PluginConfig,
  setConfig: async (newConfig) => {
    config.setPartial(
      `plugins.${id}`,
      newConfig,
      (await allPlugins())[id].config,
    );
  },

  ipc: {
    send: (event: string, ...args: unknown[]) => {
      if (activeWindow && !activeWindow.isDestroyed()) {
        activeWindow.webContents.send(event, ...args);
      }
    },
    handle: (event: string, listener: CallableFunction) => {
      // oxlint-disable-next-line typescript/no-unsafe-return,typescript/no-unsafe-call
      ipcMain.handle(event, (_, ...args: unknown[]) => listener(...args));
      (ipcHandlerMap[id] ??= []).push(event);
    },
    on: (event: string, listener: CallableFunction) => {
      const ipcListener = (_: unknown, ...args: unknown[]) => {
        // oxlint-disable-next-line typescript/no-unsafe-call
        listener(...args);
      };
      ipcMain.on(event, ipcListener);
      (ipcListenerMap[id] ??= []).push({ event, listener: ipcListener });

      return () => {
        ipcMain.removeListener(event, ipcListener);
        const list = ipcListenerMap[id];
        const index = list?.findIndex((l) => l.listener === ipcListener) ?? -1;
        if (index !== -1) list?.splice(index, 1);
      };
    },
    removeHandler: (event: string) => {
      ipcMain.removeHandler(event);
      ipcHandlerMap[id] = ipcHandlerMap[id]?.filter((e) => e !== event);
    },
  },

  get window() {
    return activeWindow as BrowserWindow;
  },
});

export const forceUnloadMainPlugin = async (
  id: string,
  win: BrowserWindow,
): Promise<void> => {
  activeWindow = win;

  const plugin = loadedPluginMap[id];
  if (!plugin) return;

  delete loadedPluginMap[id];

  try {
    const hasStopped = await stopPlugin(id, plugin, {
      ctx: 'backend',
      context: createContext(id),
    });
    if (
      hasStopped !== false ||
      !plugin.backend ||
      typeof plugin.backend === 'function'
    ) {
      console.log(
        LoggerPrefix,
        t('common.console.plugins.unloaded', { pluginName: id }),
      );
      return;
    } else {
      const message = t('common.console.plugins.unload-failed', {
        pluginName: id,
      });
      console.log(LoggerPrefix, message);
      return Promise.reject(new Error(message));
    }
  } catch (err) {
    console.error(
      LoggerPrefix,
      t('common.console.plugins.unload-failed', { pluginName: id }),
    );
    console.trace(err);
    return Promise.reject(err as Error);
  } finally {
    removeIpcListeners(id);
  }
};

export const forceLoadMainPlugin = async (
  id: string,
  win: BrowserWindow,
): Promise<void> => {
  activeWindow = win;

  const plugin = (await mainPlugins())[id];
  if (!plugin) return;

  try {
    const hasStarted = await startPlugin(id, plugin, {
      ctx: 'backend',
      context: createContext(id),
    });
    if (
      hasStarted ||
      (hasStarted === null &&
        typeof plugin.backend !== 'function' &&
        plugin.backend)
    ) {
      loadedPluginMap[id] = plugin;
    } else {
      // The plugin isn't tracked as loaded — drop any ipc listeners its
      // start() registered before failing so they can't fire as zombies
      removeIpcListeners(id);
      const message = t('common.console.plugins.load-failed', {
        pluginName: id,
      });
      console.log(LoggerPrefix, message);
      return Promise.reject(new Error(message));
    }
  } catch (err) {
    removeIpcListeners(id);
    console.error(
      LoggerPrefix,
      t('common.console.plugins.initialize-failed', { pluginName: id }),
    );
    console.trace(err);
    return Promise.reject(err as Error);
  }
};

export const loadAllMainPlugins = async (win: BrowserWindow) => {
  console.log(LoggerPrefix, t('common.console.plugins.load-all'));

  // Retarget every existing plugin context to the new window
  activeWindow = win;

  const pluginConfigs = config.plugins.getPlugins();
  const queue: Promise<void>[] = [];

  for (const [plugin, pluginDef] of Object.entries(await mainPlugins())) {
    const config = deepmerge(pluginDef.config, pluginConfigs[plugin] ?? {});
    // Already-loaded plugins keep their registrations — re-running start()
    // would throw on duplicate ipcMain.handle and then strip the original
    // handlers via the failed-start cleanup
    if (config.enabled) {
      if (!loadedPluginMap[plugin]) {
        queue.push(forceLoadMainPlugin(plugin, win));
      }
    } else if (loadedPluginMap[plugin]) {
      queue.push(forceUnloadMainPlugin(plugin, win));
    }
  }

  await Promise.allSettled(queue);
};

export const unloadAllMainPlugins = async (win: BrowserWindow) => {
  for (const id of Object.keys(loadedPluginMap)) {
    await forceUnloadMainPlugin(id, win);
  }
};

export const getLoadedMainPlugin = (
  id: string,
): PluginDef<unknown, unknown, unknown> | undefined => {
  return loadedPluginMap[id];
};

export const getAllLoadedMainPlugins = () => {
  return loadedPluginMap;
};
