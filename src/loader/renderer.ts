import { deepmerge } from 'deepmerge-ts';
import {
  rendererPluginDefaultEnabled,
  rendererPluginLoaders,
} from 'virtual:plugins';

import { t } from '@/i18n';
import { LoggerPrefix, startPlugin, stopPlugin } from '@/utils';

import type { RendererContext } from '@/types/contexts';
import type { PluginConfig, PluginDef } from '@/types/plugins';

const unregisterStyleMap: Record<string, (() => void)[]> = {};
const loadedPluginMap: Record<
  string,
  PluginDef<unknown, unknown, unknown>
> = {};
const ipcListenerMap: Record<
  string,
  { event: string; listener: (event: unknown, ...args: unknown[]) => void }[]
> = {};

const removeIpcListeners = (id: string) => {
  ipcListenerMap[id]?.forEach(({ event, listener }) => {
    window.ipcRenderer.removeListener(event, listener);
  });
  delete ipcListenerMap[id];
};

export const createContext = <Config extends PluginConfig>(
  id: string,
): RendererContext<Config> => ({
  getConfig: () =>
    window.ipcRenderer.invoke('peard:get-config', id) as Promise<Config>,
  setConfig: async (newConfig) => {
    await window.ipcRenderer.invoke('peard:set-config', id, newConfig);
  },
  ipc: {
    send: (event: string, ...args: unknown[]) => {
      window.ipcRenderer.send(event, ...args);
    },
    invoke: (event: string, ...args: unknown[]) =>
      window.ipcRenderer.invoke(event, ...args),
    on: (event: string, listener: CallableFunction) => {
      const ipcListener = (_: unknown, ...args: unknown[]) => {
        // oxlint-disable-next-line typescript/no-unsafe-call
        listener(...args);
      };
      window.ipcRenderer.on(event, ipcListener);
      (ipcListenerMap[id] ??= []).push({ event, listener: ipcListener });

      return () => {
        window.ipcRenderer.removeListener(event, ipcListener);
        const list = ipcListenerMap[id];
        const index = list?.findIndex((l) => l.listener === ipcListener) ?? -1;
        if (index !== -1) list?.splice(index, 1);
      };
    },
    removeAllListeners: (event: string) => {
      // Scoped: only remove THIS plugin's tracked listeners — a global
      // removeAllListeners would nuke other plugins on shared channels
      const own = ipcListenerMap[id]?.filter((l) => l.event === event);
      own?.forEach(({ listener }) =>
        window.ipcRenderer.removeListener(event, listener),
      );
      if (own?.length) {
        ipcListenerMap[id] = ipcListenerMap[id]?.filter(
          (l) => l.event !== event,
        );
      }
    },
  },
});

export const forceUnloadRendererPlugin = async (id: string) => {
  unregisterStyleMap[id]?.forEach((unregister) => unregister());

  delete unregisterStyleMap[id];

  const plugin = loadedPluginMap[id];
  delete loadedPluginMap[id];

  try {
    if (!plugin) return;

    const hasStopped = await stopPlugin(id, plugin, {
      ctx: 'renderer',
      context: createContext(id),
    });
    if (plugin?.stylesheets) {
      document.querySelector(`style#plugin-${id}`)?.remove();
    }
    if (
      hasStopped !== false ||
      !plugin.renderer ||
      typeof plugin.renderer === 'function'
    ) {
      console.log(
        LoggerPrefix,
        t('common.console.plugins.unloaded', { pluginName: id }),
      );
    } else {
      console.error(
        LoggerPrefix,
        t('common.console.plugins.unload-failed', { pluginName: id }),
      );
    }
  } finally {
    removeIpcListeners(id);
  }
};

export const forceLoadRendererPlugin = async (id: string) => {
  const plugin = await rendererPluginLoaders[id]?.();
  if (!plugin) return;

  const hasEvaled = await startPlugin(id, plugin, {
    ctx: 'renderer',
    context: createContext(id),
  });

  if (
    hasEvaled ||
    plugin?.stylesheets ||
    (hasEvaled === null &&
      typeof plugin?.renderer !== 'function' &&
      plugin?.renderer)
  ) {
    loadedPluginMap[id] = plugin;

    if (plugin?.stylesheets) {
      const styleSheetList = plugin.stylesheets.map((style) => {
        const styleSheet = new CSSStyleSheet();
        styleSheet.replaceSync(style);

        return styleSheet;
      });

      document.adoptedStyleSheets = [
        ...document.adoptedStyleSheets,
        ...styleSheetList,
      ];

      (unregisterStyleMap[id] ??= []).push(() => {
        document.adoptedStyleSheets = document.adoptedStyleSheets.filter(
          (sheet) => !styleSheetList.includes(sheet),
        );
      });
    }

    console.log(
      LoggerPrefix,
      t('common.console.plugins.loaded', { pluginName: id }),
    );
  } else {
    // The plugin isn't tracked as loaded — drop any ipc listeners its
    // start() registered before failing so they can't fire as zombies
    removeIpcListeners(id);
    console.log(
      LoggerPrefix,
      t('common.console.plugins.initialize-failed', { pluginName: id }),
    );
  }
};

export const loadAllRendererPlugins = async () => {
  const pluginConfigs = window.mainConfig.plugins.getPlugins();
  const queue: Promise<void>[] = [];

  for (const pluginId of Object.keys(rendererPluginLoaders)) {
    // Fast path: the user's explicit setting wins; otherwise the build-time
    // extracted default decides — without importing the plugin's chunk.
    let enabled =
      pluginConfigs[pluginId]?.enabled ??
      rendererPluginDefaultEnabled[pluginId];

    if (enabled === undefined) {
      // Extraction failed (non-literal `enabled`) — fall back to importing
      // the module and reading its real config
      const plugin = await rendererPluginLoaders[pluginId]?.();
      if (!plugin) continue;

      const config = deepmerge(
        plugin.config ?? { enabled: false },
        pluginConfigs[pluginId] ?? {},
      );
      enabled = config.enabled;
    }

    if (enabled) {
      queue.push(forceLoadRendererPlugin(pluginId));
    } else if (loadedPluginMap[pluginId]) {
      queue.push(forceUnloadRendererPlugin(pluginId));
    }
  }

  await Promise.allSettled(queue);
};

export const unloadAllRendererPlugins = async () => {
  for (const id of Object.keys(loadedPluginMap)) {
    await forceUnloadRendererPlugin(id);
  }
};

export const getLoadedRendererPlugin = (
  id: string,
): PluginDef<unknown, unknown, unknown> | undefined => {
  return loadedPluginMap[id];
};

export const getAllLoadedRendererPlugins = () => {
  return loadedPluginMap;
};
