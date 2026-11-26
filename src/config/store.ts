import { blockers } from '@/plugins/do-not-track/types';
import { DefaultPresetList, type Preset } from '@/plugins/downloader/types';

import { defaultConfig as defaults } from './defaults';

import type { TrackerBlockerConfig } from '@/plugins/do-not-track';
import type { SyncedLyricsPluginConfig } from '@/plugins/synced-lyrics/types';

// HACK: electron-store is ESM, but rolldown has a bug that prevents it from being imported properly in CommonJS context, so we have to use require here
/* oxlint-disable typescript/no-require-imports */
const Store = (
  require('electron-store') as {
    default: typeof import('electron-store').default;
  }
).default;
/* oxlint-enable typescript/no-require-imports */

export type IStore = InstanceType<
  typeof import('conf').default<Record<string, unknown>>
>;

const migrations = {
  '>=3.12.1'(store: IStore) {
    // A removed lyrics provider can no longer be the preferred one.
    const key = 'plugins.synced-lyrics.preferredProvider';
    const preferred = store.get(key) as string | undefined;
    const removedProviders = ['MusixMatch'];
    if (preferred && removedProviders.includes(preferred)) {
      store.delete(key);
    }
  },
  '>=3.12.0'(store: IStore) {
    const blockerConfig = store.get(
      'plugins.adblocker',
    ) as TrackerBlockerConfig;
    if (blockerConfig) {
      if (!Object.values(blockers).includes(blockerConfig.blocker)) {
        blockerConfig.blocker = blockers.InPlayer;
      }
      store.set('plugins.do-not-track', blockerConfig);
      store.delete('plugins.adblocker');
    }
  },
  '>=3.10.0'(store: IStore) {
    const lyricGeniusConfig = store.get('plugins.lyrics-genius') as
      | {
          enabled?: boolean;
          romanizedLyrics?: boolean;
        }
      | undefined;

    if (lyricGeniusConfig) {
      const syncedLyricsConfig = store.get('plugins.synced-lyrics') as
        | SyncedLyricsPluginConfig
        | undefined;

      if (
        !syncedLyricsConfig ||
        syncedLyricsConfig?.enabled !== lyricGeniusConfig?.enabled
      ) {
        store.set('plugins.synced-lyrics', {
          ...syncedLyricsConfig,
          enabled: lyricGeniusConfig.enabled,
        });
      }

      store.delete('plugins.lyrics-genius');
    }
  },
  '>=3.3.0'(store: IStore) {
    const lastfmConfig = store.get('plugins.lastfm') as {
      enabled?: boolean;
      token?: string;
      session_key?: string;
      api_root?: string;
      api_key?: string;
      secret?: string;
    };
    if (lastfmConfig) {
      let scrobblerConfig = store.get('plugins.scrobbler') as
        | {
            enabled?: boolean;
            scrobblers?: {
              lastfm?: {
                enabled?: boolean;
                token?: string;
                sessionKey?: string;
                apiRoot?: string;
                apiKey?: string;
                secret?: string;
              };
            };
          }
        | undefined;

      if (!scrobblerConfig) {
        scrobblerConfig = {
          enabled: lastfmConfig.enabled,
        };
      }

      if (!scrobblerConfig.scrobblers) {
        scrobblerConfig.scrobblers = {
          lastfm: {},
        };
      }

      scrobblerConfig.scrobblers.lastfm = {
        enabled: lastfmConfig.enabled,
        token: lastfmConfig.token,
        sessionKey: lastfmConfig.session_key,
        apiRoot: lastfmConfig.api_root,
        apiKey: lastfmConfig.api_key,
        secret: lastfmConfig.secret,
      };
      store.set('plugins.scrobbler', scrobblerConfig);
      store.delete('plugins.lastfm');
    }
  },
  '>=3.0.0'(store: IStore) {
    const discordConfig = store.get('plugins.discord') as Record<
      string,
      unknown
    >;
    if (discordConfig) {
      const oldActivityTimoutEnabled = store.get(
        'plugins.discord.activityTimoutEnabled',
      ) as boolean | undefined;
      const oldActivityTimoutTime = store.get(
        'plugins.discord.activityTimoutTime',
      ) as number | undefined;
      if (oldActivityTimoutEnabled !== undefined) {
        discordConfig.activityTimeoutEnabled = oldActivityTimoutEnabled;
        store.set('plugins.discord', discordConfig);
      }
      if (oldActivityTimoutTime !== undefined) {
        discordConfig.activityTimeoutTime = oldActivityTimoutTime;
        store.set('plugins.discord', discordConfig);
      }
    }
  },
  '>=2.1.3'(store: IStore) {
    const listenAlong = store.get('plugins.discord.listenAlong');
    if (listenAlong !== undefined) {
      store.set(
        'plugins.discord.playOn\u0059\u006f\u0075\u0054\u0075\u0062\u0065\u004d\u0075\u0073\u0069\u0063',
        listenAlong,
      );
      store.delete('plugins.discord.listenAlong');
    }
  },
  '>=2.1.0'(store: IStore) {
    const originalPreset = store.get('plugins.downloader.preset') as
      | string
      | undefined;
    if (originalPreset) {
      if (originalPreset !== 'opus') {
        store.set('plugins.downloader.selectedPreset', 'Custom');
        store.set('plugins.downloader.customPresetSetting', {
          extension: 'mp3',
          ffmpegArgs:
            (store.get('plugins.downloader.ffmpegArgs') as string[]) ??
            DefaultPresetList['mp3 (256kbps)'].ffmpegArgs,
        } satisfies Preset);
      } else {
        store.set('plugins.downloader.selectedPreset', 'Source');
        store.set('plugins.downloader.customPresetSetting', {
          extension: null,
          ffmpegArgs:
            (store.get('plugins.downloader.ffmpegArgs') as string[]) ?? [],
        } satisfies Preset);
      }
      store.delete('plugins.downloader.preset');
      store.delete('plugins.downloader.ffmpegArgs');
    }
  },
  '>=1.20.0'(store: IStore) {
    store.delete('plugins.visualizer'); // default value is now in the plugin

    if (store.get('plugins.notifications.toastStyle') === undefined) {
      const pluginOptions = store.get('plugins.notifications') || {};
      store.set('plugins.notifications', {
        ...pluginOptions,
      });
    }

    if (store.get('options.ForceShowLikeButtons')) {
      store.delete('options.ForceShowLikeButtons');
      store.set('options.likeButtons', 'force');
    }
  },
  '>=1.17.0'(store: IStore) {
    store.delete('plugins.picture-in-picture'); // default value is now in the plugin

    if (store.get('plugins.video-toggle.mode') === undefined) {
      store.set('plugins.video-toggle.mode', 'custom');
    }
  },
  '>=1.14.0'(store: IStore) {
    if (
      typeof store.get('plugins.precise-volume.globalShortcuts') !== 'object'
    ) {
      store.set('plugins.precise-volume.globalShortcuts', {});
    }

    if (store.get('plugins.hide-video-player.enabled')) {
      store.delete('plugins.hide-video-player');
      store.set('plugins.video-toggle.enabled', true);
    }
  },
  '>=1.13.0'(store: IStore) {
    if (store.get('plugins.discord.listenAlong') === undefined) {
      store.set('plugins.discord.listenAlong', true);
    }
  },
  '>=1.12.0'(store: IStore) {
    const options = store.get('plugins.shortcuts') as
      | Record<
          string,
          | {
              action: string;
              shortcut: unknown;
            }[]
          | Record<string, unknown>
        >
      | undefined;
    if (options) {
      let updated = false;
      for (const optionType of ['global', 'local']) {
        if (
          Object.hasOwn(options, optionType) &&
          Array.isArray(options[optionType])
        ) {
          const optionsArray = options[optionType] as {
            action: string;
            shortcut: unknown;
          }[];
          const updatedOptions: Record<string, unknown> = {};
          for (const optionObject of optionsArray) {
            if (optionObject.action && optionObject.shortcut) {
              updatedOptions[optionObject.action] = optionObject.shortcut;
            }
          }

          options[optionType] = updatedOptions;
          updated = true;
        }
      }
      if (updated) {
        store.set('plugins.shortcuts', options);
      }
    }
  },
  '>=1.11.0'(store: IStore) {
    if (store.get('options.resumeOnStart') === undefined) {
      store.set('options.resumeOnStart', true);
    }
  },
  '>=1.7.0'(store: IStore) {
    const enabledPlugins = store.get('plugins') as string[];
    if (!Array.isArray(enabledPlugins)) {
      console.warn('Plugins are not in array format, cannot migrate');
      return;
    }

    // Include custom options
    // oxlint-disable-next-line typescript/no-explicit-any
    const plugins: Record<string, any> = {
      adblocker: {
        enabled: true,
        cache: true,
        additionalBlockLists: [],
      },
      downloader: {
        enabled: false,
        ffmpegArgs: [], // E.g. ["-b:a", "192k"] for an audio bitrate of 192kb/s
        downloadFolder: undefined, // Custom download folder (absolute path)
      },
    };

    for (const enabledPlugin of enabledPlugins) {
      // oxlint-disable-next-line typescript/no-unsafe-assignment
      plugins[enabledPlugin] = {
        ...plugins[enabledPlugin],
        enabled: true,
      };
    }

    store.set('plugins', plugins);
  },
};

// The same module is bundled into both main and preload. Migrations rewrite
// the config file, so only the main process may run them — preload starting
// concurrently would race the same migration writes. Reads in preload are
// tolerant of an unmigrated snapshot (defaults are merged), and `watch`
// resyncs it once main finishes migrating.
const isPreloadProcess =
  typeof process !== 'undefined' &&
  (process as NodeJS.Process & { type?: string }).type === 'renderer';

const innerStore = new Store({
  defaults: {
    ...defaults,
    // README: 'plugin' uses deepmerge to populate the default values, so it is not necessary to include it here
  },
  clearInvalidConfig: false,
  migrations: isPreloadProcess ? {} : migrations,
  // Watch the file so external writes (e.g. the other bundled store copy in
  // preload/main) propagate here through the onDidAnyChange resnapshot below
  watch: true,
}) as IStore;

// In-memory cache: conf performs readFileSync + JSON.parse on EVERY get/set,
// so reads go through a cached snapshot and writes keep it in sync eagerly.
let cachedStore = innerStore.store;

// Resnapshot on any change — conf emits 'change' both for own writes and for
// file-watch events, so this keeps the cache fresh and is idempotent
innerStore.onDidAnyChange(() => {
  cachedStore = innerStore.store;
});

const disallowedKeys = new Set(['__proto__', 'prototype', 'constructor']);

const assertSafeKeyPath = (path: string) => {
  for (const key of path.split('.')) {
    if (disallowedKeys.has(key)) {
      throw new Error(`Invalid config key path: ${path}`);
    }
  }
};

const getPathValue = (obj: Record<string, unknown>, path: string): unknown => {
  let current: unknown = obj;
  for (const key of path.split('.')) {
    if (disallowedKeys.has(key)) return undefined;
    if (current === null || typeof current !== 'object') return undefined;
    current = (current as Record<string, unknown>)[key];
  }
  return current;
};

const setPathValue = (
  obj: Record<string, unknown>,
  path: string,
  value: unknown,
) => {
  assertSafeKeyPath(path);
  const keys = path.split('.');
  let current = obj;
  for (const key of keys.slice(0, -1)) {
    const next = current[key];
    if (next === null || typeof next !== 'object') {
      current[key] = {};
    }
    current = current[key] as Record<string, unknown>;
  }
  current[keys[keys.length - 1]] = value;
};

const deletePathValue = (obj: Record<string, unknown>, path: string) => {
  assertSafeKeyPath(path);
  const keys = path.split('.');
  let current: unknown = obj;
  for (const key of keys.slice(0, -1)) {
    if (current === null || typeof current !== 'object') return;
    current = (current as Record<string, unknown>)[key];
  }
  if (current !== null && typeof current === 'object') {
    delete (current as Record<string, unknown>)[keys[keys.length - 1]];
  }
};

// The object below intentionally implements only this subset of conf's API.
// A Pick<IStore, ...> can't express it (conf's `set` is overloaded and the
// facade only provides the (key, value) signature), so declare the real shape
// explicitly instead of asserting `as unknown as IStore`
type StoreFacade = {
  readonly path: string;
  readonly size: number;
  store: Record<string, unknown>;
  get(key: string, defaultValue?: unknown): unknown;
  set(key: string, value: unknown): void;
  delete(key: string): void;
  has(key: string): boolean;
  clear(): void;
  reset(...keys: string[]): void;
  onDidChange: IStore['onDidChange'];
  onDidAnyChange: IStore['onDidAnyChange'];
  openInEditor(): void;
};

export const store: StoreFacade = {
  get path() {
    return innerStore.path;
  },
  get size() {
    return innerStore.size;
  },
  get store() {
    return cachedStore;
  },
  set store(value: Record<string, unknown>) {
    innerStore.store = value;
    cachedStore = innerStore.store;
  },
  get(key: string, defaultValue?: unknown) {
    const value = getPathValue(cachedStore, key);
    return value === undefined ? defaultValue : value;
  },
  set(key: string, value: unknown) {
    // Validate before touching disk — dot-prop silently no-ops on unsafe
    // segments but would still rewrite the file
    assertSafeKeyPath(key);
    // Write first, then update the cache — if innerStore.set throws, the
    // cache must not diverge from what's actually persisted on disk
    innerStore.set(key, value);
    setPathValue(cachedStore, key, value);
  },
  delete(key: string) {
    assertSafeKeyPath(key);
    innerStore.delete(key);
    deletePathValue(cachedStore, key);
  },
  has(key: string) {
    return getPathValue(cachedStore, key) !== undefined;
  },
  clear() {
    innerStore.clear();
    cachedStore = innerStore.store;
  },
  reset(...keys: string[]) {
    innerStore.reset(...keys);
    cachedStore = innerStore.store;
  },
  onDidChange: ((...args: unknown[]) =>
    (innerStore.onDidChange as (...a: unknown[]) => unknown)(
      ...args,
    )) as IStore['onDidChange'],
  onDidAnyChange: ((...args: unknown[]) =>
    (innerStore.onDidAnyChange as (...a: unknown[]) => unknown)(
      ...args,
    )) as IStore['onDidAnyChange'],
  // openInEditor exists on ElectronStore but not on its Conf base (IStore)
  openInEditor: () =>
    (innerStore as unknown as { openInEditor(): Promise<void> }).openInEditor(),
};
