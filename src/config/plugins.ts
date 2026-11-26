import { deepmerge } from 'deepmerge-ts';
import { allPlugins } from 'virtual:plugins';

import { restart } from '@/providers/app-controls';

import { store } from './store';

import type { PluginConfig } from '@/types/plugins';

export function getPlugins() {
  const plugins = store.get('plugins') as Record<string, PluginConfig>;
  return typeof plugins === 'object' &&
    plugins !== null &&
    !Array.isArray(plugins)
    ? plugins
    : {};
}

export function isEnabledSync(plugin: string) {
  const stored = getPlugins()[plugin];
  return typeof stored?.enabled === 'boolean' ? stored.enabled : undefined;
}

export async function isEnabled(plugin: string) {
  // Fast path: enabled flag is already stored, no need to load all plugins
  const enabled = isEnabledSync(plugin);
  if (enabled !== undefined) {
    return enabled;
  }
  const storedConfig = getPlugins()[plugin];
  const pluginConfig = deepmerge(
    (await allPlugins())[plugin]?.config ?? { enabled: false },
    typeof storedConfig === 'object' &&
      storedConfig !== null &&
      !Array.isArray(storedConfig)
      ? storedConfig
      : {},
  );
  return pluginConfig !== undefined && pluginConfig.enabled;
}

/**
 * Set options for a plugin
 * @param plugin Plugin name
 * @param options Options to set
 * @param exclude Options to exclude from the options object
 */
export function setOptions<T>(
  plugin: string,
  options: T,
  exclude: string[] = ['enabled'],
) {
  const plugins = getPlugins() as Record<string, T>;
  // HACK: This is a workaround for preventing changed options from being overwritten
  // Copy first: deleting excluded keys must not mutate the caller's object
  const opts: Partial<T> = { ...options };
  exclude.forEach((key) => {
    if (Object.prototype.hasOwnProperty.call(opts, key)) {
      delete opts[key as keyof T];
    }
  });
  const existing = plugins[plugin];
  store.set('plugins', {
    ...plugins,
    [plugin]: {
      ...(typeof existing === 'object' && existing !== null ? existing : {}),
      ...opts,
    },
  });
}

export function setMenuOptions<T>(
  plugin: string,
  options: T,
  exclude: string[] = ['enabled'],
) {
  setOptions(plugin, options, exclude);
  if (store.get('options.restartOnConfigChanges')) {
    restart();
  }
}

export function getOptions<T>(plugin: string): T {
  return (getPlugins() as Record<string, T>)[plugin];
}

export function enable(plugin: string) {
  setMenuOptions(plugin, { enabled: true }, []);
}

export function disable(plugin: string) {
  setMenuOptions(plugin, { enabled: false }, []);
}
