import { deepmerge } from 'deepmerge-ts';
import { allPlugins } from 'virtual:plugins';

import * as config from '@/config';
import { t } from '@/i18n';
import { setApplicationMenu } from '@/menu';
import { LoggerPrefix } from '@/utils';

import type { MenuContext } from '@/types/contexts';
import type { PluginConfig } from '@/types/plugins';
import type { BrowserWindow, MenuItemConstructorOptions } from 'electron';

const menuTemplateMap: Record<string, MenuItemConstructorOptions[]> = {};
const createContext = (
  id: string,
  win: BrowserWindow,
): MenuContext<PluginConfig> => ({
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
  window: win,
  refresh: async () => {
    await setApplicationMenu(win);

    if (await config.plugins.isEnabled('in-app-menu')) {
      win.webContents.send('refresh-in-app-menu');
    }
  },
});

export const forceLoadMenuPlugin = async (id: string, win: BrowserWindow) => {
  try {
    const plugin = (await allPlugins())[id];
    if (!plugin) return;

    const menu = plugin.menu?.(createContext(id, win));
    const result = menu ? await menu : undefined;
    if (result && result.length > 0) {
      menuTemplateMap[id] = result;
    } else {
      // Clear any stale entry — a plugin that now returns an empty menu
      // must not keep rendering its previous items
      delete menuTemplateMap[id];
      return;
    }

    console.log(
      LoggerPrefix,
      t('common.console.plugins.loaded', { pluginName: `${id}::menu` }),
    );
  } catch (err) {
    console.error(
      LoggerPrefix,
      t('common.console.plugins.initialize-failed', {
        pluginName: `${id}::menu`,
      }),
    );
    console.trace(err);
  }
};

export const loadAllMenuPlugins = async (win: BrowserWindow) => {
  const pluginConfigs = config.plugins.getPlugins();
  const plugins = await allPlugins();

  for (const id of Object.keys(menuTemplateMap)) {
    if (!plugins[id]) {
      delete menuTemplateMap[id];
    }
  }

  for (const [pluginId, pluginDef] of Object.entries(plugins)) {
    const config = deepmerge(
      pluginDef.config ?? { enabled: false },
      pluginConfigs[pluginId] ?? {},
    );

    if (config.enabled) {
      await forceLoadMenuPlugin(pluginId, win);
    } else {
      delete menuTemplateMap[pluginId];
    }
  }
};

export const getMenuTemplate = (
  id: string,
): MenuItemConstructorOptions[] | undefined => {
  return menuTemplateMap[id];
};

export const getAllMenuTemplate = () => {
  return menuTemplateMap;
};
