declare module 'virtual:plugins' {
  import type { PluginConfig, PluginDef } from '@/types/plugins';

  type Plugin = PluginDef<unknown, unknown, unknown, PluginConfig>;

  export const mainPlugins: () => Promise<Record<string, Plugin>>;
  export const preloadPlugins: () => Promise<Record<string, Plugin>>;
  export const rendererPlugins: () => Promise<Record<string, Plugin>>;
  export const rendererPluginLoaders: Record<
    string,
    () => Promise<Plugin | null>
  >;
  export const rendererPluginDefaultEnabled: Record<string, boolean>;

  export const allPlugins: () => Promise<
    Record<string, Omit<Plugin, 'backend' | 'preload' | 'renderer'>>
  >;
}

declare module 'virtual:i18n' {
  export const languageCodes: string[];
  export const languageNames: Record<
    string,
    { name?: string; localName?: string }
  >;
  export const loadLanguageResources: (
    lng: string,
  ) => Promise<import('i18next').Resource>;
}
