import path from 'node:path';
import url from 'node:url';

import ErrorHtmlAsset from '@assets/error.html?asset';
import SplashHtmlAsset from '@assets/splash.html?asset';
import {
  enhanceWebRequest,
  type BetterSession,
} from '@jellybrick/electron-better-web-request';
import { deepmerge } from 'deepmerge-ts';
import {
  BrowserWindow,
  app,
  screen,
  globalShortcut,
  net,
  session,
  shell,
  dialog,
  ipcMain,
  protocol,
  type BrowserWindowConstructorOptions,
} from 'electron';
import is from 'electron-is';
import unhandled from 'electron-unhandled';
import electronUpdater from 'electron-updater';
import { deepEqual } from 'fast-equals';
import { languageCodes } from 'virtual:i18n';
import { allPlugins, mainPlugins } from 'virtual:plugins';

import * as config from '@/config';
import { APPLICATION_NAME, loadI18n, setLanguage, t } from '@/i18n';
import {
  forceLoadMainPlugin,
  forceUnloadMainPlugin,
  getAllLoadedMainPlugins,
  loadAllMainPlugins,
} from '@/loader/main';
import { refreshMenu } from '@/menu';
import musicPlayerCss from '@/music-player.css?inline';
import { defaultAuthProxyConfig } from '@/plugins/auth-proxy-adapter/config';
import { fileExists, injectCSS, injectCSSAsFile } from '@/plugins/utils/main';
import { restart, setupAppControls } from '@/providers/app-controls';
import {
  APP_PROTOCOL,
  handleProtocol,
  setupProtocolHandler,
} from '@/providers/protocol-handler';
import { setupSongInfo } from '@/providers/song-info';
import { setUpTray } from '@/tray';
import { LoggerPrefix } from '@/utils';
import { isTesting } from '@/utils/testing';

import type { PluginConfig } from '@/types/plugins';

// Catch errors and log them
unhandled({
  logger: console.error,
  showDialog: false,
});

// Prevent window being garbage collected
let mainWindow: Electron.BrowserWindow | null = null;
electronUpdater.autoUpdater.autoDownload = false;

const gotTheLock = app.requestSingleInstanceLock();
if (!gotTheLock) {
  app.exit();
}

protocol.registerSchemesAsPrivileged([
  {
    scheme: 'http',
    privileges: {
      standard: true,
      bypassCSP: true,
      allowServiceWorkers: true,
      supportFetchAPI: true,
      corsEnabled: true,
      stream: true,
      codeCache: true,
    },
  },
  {
    scheme: 'https',
    privileges: {
      standard: true,
      bypassCSP: true,
      allowServiceWorkers: true,
      supportFetchAPI: true,
      corsEnabled: true,
      stream: true,
      codeCache: true,
    },
  },
  { scheme: 'mailto', privileges: { standard: true } },
  {
    // Serves the built renderer bundle so the preload can inject it with a
    // plain <script> tag instead of a 6MB synchronous IPC string + eval;
    // codeCache lets V8 cache compilation across launches
    scheme: 'peard',
    privileges: {
      standard: true,
      secure: true,
      supportFetchAPI: true,
      corsEnabled: true,
      stream: true,
      codeCache: true,
    },
  },
]);

// Ozone platform hint: Required for Wayland support
app.commandLine.appendSwitch('ozone-platform-hint', 'auto');

// SharedArrayBuffer: Required for downloader (@ffmpeg/core-mt)
// OverlayScrollbar: Required for overlay scrollbars
// UseOzonePlatform: Required for Wayland support
// WaylandWindowDecorations: Required for Wayland decorations
app.commandLine.appendSwitch(
  'enable-features',
  'OverlayScrollbar,SharedArrayBuffer,UseOzonePlatform,WaylandWindowDecorations',
);

// Disable Fluent Scrollbar (for OverlayScrollbar)
const disabledFeatures = ['FluentScrollbar'];
let disableHardwareAcceleration = config.get(
  'options.disableHardwareAcceleration',
);

// Linux specific fixes
if (is.linux()) {
  // Stops chromium from launching its own MPRIS service
  if (await config.plugins.isEnabled('shortcuts')) {
    disabledFeatures.push('MediaSessionService');
  }

  // https://github.com/electron/electron/issues/15947
  if (await config.plugins.isEnabled('transparent-player')) {
    disableHardwareAcceleration = true;
    app.commandLine.appendSwitch('enable-transparent-visuals');
    app.commandLine.appendSwitch('enable-unsafe-swiftshader');
  }

  // Overrides WM_CLASS for X11 to correspond to icon filename
  app.setName(
    'com.github.th-ch.\u0079\u006f\u0075\u0074\u0075\u0062\u0065\u002d\u006d\u0075\u0073\u0069\u0063',
  );
  // for wayland
  app.commandLine.appendSwitch(
    'class',
    'com.github.th-ch.\u0079\u006f\u0075\u0074\u0075\u0062\u0065\u002d\u006d\u0075\u0073\u0069\u0063',
  );
}

if (disableHardwareAcceleration) {
  if (is.dev()) console.log('Disabling hardware acceleration');
  app.disableHardwareAcceleration();
}

// Apply disabled features
app.commandLine.appendSwitch('disable-features', disabledFeatures.join(','));

const authProxyEnabled = await config.plugins.isEnabled('auth-proxy-adapter');
let proxyToUse = config.get('options.proxy');

if (authProxyEnabled) {
  // Use proxy from Auth-Proxy-Adapter plugin
  const authProxyConfig = deepmerge(
    defaultAuthProxyConfig,
    config.get('plugins.auth-proxy-adapter') ?? {},
  ) as typeof defaultAuthProxyConfig;

  const { hostname, port } = authProxyConfig;
  proxyToUse = `socks5://${hostname}:${port}`;
}

if (proxyToUse) {
  console.log(LoggerPrefix, `Using proxy: ${proxyToUse}`);
  app.commandLine.appendSwitch('proxy-server', proxyToUse);
}

// Adds debug features like hotkeys for triggering dev tools and reload —
// loaded asynchronously to keep it off the startup import path
import('electron-debug')
  .then(({ default: electronDebug }) => {
    electronDebug({
      showDevTools: false, // Disable automatic devTools on new window
    });
  })
  .catch((err: unknown) => {
    console.error(LoggerPrefix, err);
  });

// Startup instrumentation — temporary, for measuring where cold-start
// time actually goes (bundle eval vs network vs window lifecycle)
let startupT0 = 0;
const mark = (label: string) => {
  console.log(LoggerPrefix, `[startup] ${label}: +${Date.now() - startupT0}ms`);
};

// The ES module build emits a fixed entry name; lazy chunks (locales, heavy
// plugin dependencies) live next to it with content hashes
const rendererDir = (): string => path.join(__dirname, '..', 'renderer');

const MIME_TYPES: Record<string, string> = {
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.svg': 'image/svg+xml',
  '.woff2': 'font/woff2',
};

let icon = 'assets/icon.png';
if (process.platform === 'win32') {
  icon = 'assets/generated/icons/win/icon.ico';
} else if (process.platform === 'darwin') {
  icon = 'assets/generated/icons/mac/icon.icns';
}

function onClosed() {
  // Dereference the window
  // For multiple Windows store them in an array
  mainWindow = null;
}

ipcMain.handle('peard:get-main-plugin-names', async () =>
  Object.keys(await mainPlugins()),
);

// Plugin stubs are prewarmed in app.whenReady() so the dynamic plugin
// imports run in parallel with window creation instead of blocking it
let pluginsPromise: ReturnType<typeof allPlugins> | undefined;

const initHook = async () => {
  await (pluginsPromise ?? allPlugins());
};

// Once-only registrations — ipcMain.handle throws when a handler is
// registered twice, so these must not run per window
const initPluginHooks = () => {
  pluginsPromise ??= allPlugins();
  const plugins = pluginsPromise;

  ipcMain.handle(
    'peard:get-config',
    async (_, id: string) =>
      deepmerge(
        (await plugins)[id]?.config ?? { enabled: false },
        config.get(`plugins.${id}`) ?? {},
      ) as PluginConfig,
  );
  ipcMain.handle('peard:set-config', async (_, name: string, obj: object) => {
    // `name` is renderer-supplied and lands in the `plugins.${name}` config
    // key — reject path segments, prototype-polluting keys and unknown ids
    const pluginConfig = (await plugins)[name]?.config;
    if (
      typeof name !== 'string' ||
      !name.trim() ||
      name.includes('.') ||
      /^(__proto__|constructor|prototype)$/.test(name) ||
      pluginConfig === undefined
    ) {
      throw new Error(`Invalid plugin id: ${name}`);
    }
    if (typeof obj !== 'object' || obj === null || Array.isArray(obj)) {
      throw new Error(`Invalid config object for plugin: ${name}`);
    }

    // `enabled` is owned by the menu/main process — page scripts must not
    // toggle plugins, and callers echoing getConfig() must not materialize
    // the resolved flag into the stored config (it triggers spurious
    // enable/unload diffs in config.watch)
    const rest = { ...(obj as Record<string, unknown>) };
    delete rest.enabled;
    config.setPartial(`plugins.${name}`, rest, pluginConfig);
  });

  plugins
    .then((allPluginStubs) => {
      config.watch((newValue, oldValue) => {
        const newPluginConfigList = (newValue?.plugins ?? {}) as Record<
          string,
          unknown
        >;
        const oldPluginConfigList = (oldValue?.plugins ?? {}) as Record<
          string,
          unknown
        >;

        Object.entries(newPluginConfigList).forEach(([id, newPluginConfig]) => {
          // A throw here propagates into the caller's config.set and would
          // skip the remaining plugins — isolate each iteration
          try {
            const isEqual = deepEqual(oldPluginConfigList[id], newPluginConfig);

            if (!isEqual) {
              const oldConfig = oldPluginConfigList[id] as PluginConfig;
              const config = deepmerge(
                allPluginStubs[id]?.config ?? { enabled: false },
                newPluginConfig ?? {},
              ) as PluginConfig;

              if (config.enabled !== oldConfig?.enabled) {
                if (allPluginStubs[id]?.restartNeeded) {
                  // Cannot be hot-loaded/unloaded — requires a full restart
                  showNeedToRestartDialog(id).catch((err: unknown) =>
                    console.error(LoggerPrefix, err),
                  );
                } else if (mainWindow && !mainWindow.isDestroyed()) {
                  if (config.enabled) {
                    mainWindow.webContents.send('plugin:enable', id);
                    forceLoadMainPlugin(id, mainWindow).catch((err: unknown) =>
                      console.error(LoggerPrefix, err),
                    );
                  } else {
                    mainWindow.webContents.send('plugin:unload', id);
                    forceUnloadMainPlugin(id, mainWindow).catch(
                      (err: unknown) => console.error(LoggerPrefix, err),
                    );
                  }
                }
              }

              const mainPlugin = getAllLoadedMainPlugins()[id];
              if (mainPlugin) {
                if (
                  config.enabled &&
                  typeof mainPlugin.backend !== 'function'
                ) {
                  mainPlugin.backend?.onConfigChange?.call(
                    mainPlugin.backend,
                    config,
                  );
                }
              }

              if (mainWindow && !mainWindow.isDestroyed()) {
                mainWindow.webContents.send('config-changed', id, config);
              }
            }
          } catch (err) {
            console.error(LoggerPrefix, err);
          }
        });
      });
    })
    .catch((err: unknown) => {
      console.error(err);
    });
};

const showNeedToRestartDialog = async (id: string) => {
  const plugin = (await allPlugins())[id];

  const dialogOptions: Electron.MessageBoxOptions = {
    type: 'info',
    buttons: [
      t('main.dialog.need-to-restart.buttons.restart-now'),
      t('main.dialog.need-to-restart.buttons.later'),
    ],
    title: t('main.dialog.need-to-restart.title'),
    message: t('main.dialog.need-to-restart.message', {
      pluginName: plugin?.name?.() ?? id,
    }),
    detail: t('main.dialog.need-to-restart.detail', {
      pluginName: plugin?.name?.() ?? id,
    }),
    defaultId: 0,
    cancelId: 1,
  };

  let dialogPromise: Promise<Electron.MessageBoxReturnValue>;
  if (mainWindow) {
    dialogPromise = dialog.showMessageBox(mainWindow, dialogOptions);
  } else {
    dialogPromise = dialog.showMessageBox(dialogOptions);
  }

  dialogPromise
    .then((dialogOutput) => {
      switch (dialogOutput.response) {
        case 0: {
          restart();
          break;
        }

        // Ignore
        default: {
          break;
        }
      }
    })
    .catch((err: unknown) => {
      console.error(LoggerPrefix, err);
    });
};

function initTheme(win: BrowserWindow) {
  injectCSS(win.webContents, musicPlayerCss);
  // Load user CSS
  const themes: string[] = config.get('options.themes');
  if (Array.isArray(themes)) {
    for (const cssFile of themes) {
      fileExists(
        cssFile,
        () => {
          injectCSSAsFile(win.webContents, cssFile);
        },
        () => {
          console.warn(
            LoggerPrefix,
            t('main.console.theme.css-file-not-found', { cssFile }),
          );
        },
      );
    }
  }

  win.webContents.once('did-finish-load', () => {
    if (is.dev()) {
      console.debug(LoggerPrefix, t('main.console.did-finish-load.dev-tools'));
      win.webContents.openDevTools();
    }
  });
}

async function createMainWindow() {
  mark('createMainWindow');
  const windowSize = config.get('window-size');
  const windowMaximized = config.get('window-maximized');
  const windowPosition: Electron.Point = config.get('window-position');
  const useInlineMenu = await config.plugins.isEnabled('in-app-menu');

  const defaultTitleBarOverlayOptions: Electron.TitleBarOverlay = {
    color: '#00000000',
    symbolColor: '#ffffff',
    height: 32,
  };

  const decorations: Partial<BrowserWindowConstructorOptions> = {
    frame: !is.macOS() && !useInlineMenu,
    titleBarOverlay: defaultTitleBarOverlayOptions,
    titleBarStyle: useInlineMenu
      ? 'hidden'
      : is.macOS()
        ? 'hiddenInset'
        : 'default',
    autoHideMenuBar: config.get('options.hideMenu'),
  };

  // Note: on linux, for some weird reason, having these extra properties with 'frame: false' does not work
  if (is.linux() && useInlineMenu) {
    delete decorations.titleBarOverlay;
    delete decorations.titleBarStyle;
  }

  const electronWindowSettings: Electron.BrowserWindowConstructorOptions = {
    icon,
    width: windowSize.width,
    height: windowSize.height,
    minWidth: 325,
    minHeight: 425,
    backgroundColor: '#030303',
    show: false,
    webPreferences: {
      contextIsolation: true,
      v8CacheOptions: 'bypassHeatCheck',
      preload: path.join(__dirname, '..', 'preload', 'preload.cjs'),
      ...(isTesting()
        ? undefined
        : {
            // Sandbox is only enabled in tests for now
            // See https://www.electronjs.org/docs/latest/tutorial/sandbox#preload-scripts
            sandbox: false,
          }),
    },
    ...decorations,
  };

  const win = new BrowserWindow(electronWindowSettings);
  mark('BrowserWindow created');

  // Mute startup audio when disable-autoplay is enabled — the plugin unmutes
  // via peard:unmute-audio after pausing the resumed track, hiding the
  // audible autoplay blip before 'dataloaded' fires
  if (config.plugins.isEnabledSync('disable-autoplay')) {
    win.webContents.setAudioMuted(true);
    // Failsafe: never leave the window muted if the plugin fails to load
    setTimeout(() => {
      if (!win.isDestroyed() && win.webContents.isAudioMuted()) {
        win.webContents.setAudioMuted(false);
      }
    }, 60_000);
  }

  // External links (target=_blank) would otherwise open bare Electron
  // windows without preload or styling
  win.webContents.setWindowOpenHandler(({ url: targetUrl }) => {
    if (targetUrl.startsWith('https://music.youtube.com/')) {
      win.webContents.loadURL(targetUrl).catch((error: unknown) => {
        console.error(LoggerPrefix, 'Failed to load URL', error);
      });
    } else if (
      targetUrl.startsWith('https://') ||
      targetUrl.startsWith('http://')
    ) {
      shell.openExternal(targetUrl);
    }
    return { action: 'deny' };
  });

  // Plugin stub prewarm — already kicked off by initPluginHooks in
  // whenReady; not needed before navigation, keep it off the critical path
  initHook().catch((error: unknown) => {
    console.error(LoggerPrefix, 'Failed to warm up plugins', error);
  });
  initTheme(win);

  // Load plugin backends in parallel with page navigation — they are not
  // needed for the page itself to start loading
  loadAllMainPlugins(win).catch((error: unknown) => {
    console.error(LoggerPrefix, 'Failed to load main plugins', error);
  });

  if (windowPosition) {
    const { x: windowX, y: windowY } = windowPosition;
    const winSize = win.getSize();
    const display = screen.getDisplayNearestPoint(windowPosition);
    const primaryDisplay = screen.getPrimaryDisplay();

    const scaleFactor = is.windows()
      ? primaryDisplay.scaleFactor / display.scaleFactor
      : 1;
    const scaledWidth = Math.floor(windowSize.width * scaleFactor);
    const scaledHeight = Math.floor(windowSize.height * scaleFactor);

    const scaledX = windowX;
    const scaledY = windowY;
    const scaledHalfWidth = scaledWidth / 2;
    const scaledHalfHeight = scaledHeight / 2;

    if (
      scaledX + scaledHalfWidth < display.bounds.x - 8 || // Left
      scaledX + scaledHalfWidth > display.bounds.x + display.bounds.width || // Right
      scaledY < display.bounds.y - 8 || // Top
      scaledY + scaledHalfHeight > display.bounds.y + display.bounds.height // Bottom
    ) {
      // Window is offscreen
      if (is.dev()) {
        console.warn(
          LoggerPrefix,
          t('main.console.window.tried-to-render-offscreen', {
            windowSize: String(winSize),
            displaySize: JSON.stringify(display.bounds),
            position: JSON.stringify(windowPosition),
          }),
        );
      }
    } else {
      win.setSize(scaledWidth, scaledHeight);
      win.setPosition(scaledX, scaledY);
    }
  }

  if (windowMaximized) {
    win.maximize();
  }

  if (config.get('options.alwaysOnTop')) {
    win.setAlwaysOnTop(true);
  }

  const urlToLoad = config.get('options.resumeOnStart')
    ? config.get('url')
    : config.defaultConfig.url;
  win.on('closed', onClosed);

  win.on('move', () => {
    if (win.isMaximized()) {
      return;
    }

    const [x, y] = win.getPosition();
    lateSave('window-position', { x, y });
  });

  let winWasMaximized: boolean;

  win.on('resize', () => {
    const [width, height] = win.getSize();
    const isMaximized = win.isMaximized();

    if (winWasMaximized !== isMaximized) {
      winWasMaximized = isMaximized;
      config.set('window-maximized', isMaximized);
    }

    if (isMaximized) {
      return;
    }

    lateSave('window-size', {
      width,
      height,
    });
  });

  const savedTimeouts: Record<string, NodeJS.Timeout | undefined> = {};

  function lateSave(
    key: string,
    value: unknown,
    fn: (key: string, value: unknown) => void = config.set,
  ) {
    if (savedTimeouts[key]) {
      clearTimeout(savedTimeouts[key]);
    }

    savedTimeouts[key] = setTimeout(() => {
      fn(key, value);
      savedTimeouts[key] = undefined;
    }, 600);
  }

  if (is.macOS() || config.get('options.tray')) {
    win.on('close', (event) => {
      // Hide the window instead of quitting (quit is available in tray options)
      if (!forceQuit) {
        event.preventDefault();
        win.hide();
      }
    });
  }

  win.once('ready-to-show', () => {
    mark('ready-to-show');
    if (config.get('options.appVisible')) {
      win.show();
    }
  });

  win.webContents.on('dom-ready', () => {
    // Fires for the splash page and again for YTM — log the host to tell them apart
    mark(
      `dom-ready (${URL.parse(win.webContents.getURL())?.hostname ?? 'local'})`,
    );
    if (useInlineMenu && is.windows()) {
      win.setTitleBarOverlay({
        ...defaultTitleBarOverlayOptions,
        height: Math.floor(
          defaultTitleBarOverlayOptions.height! *
            win.webContents.getZoomFactor(),
        ),
      });
    }
  });
  win.webContents.on('will-redirect', (event) => {
    const url = URL.parse(event.url);

    // Workarounds for regions where YTM is restricted
    if (
      url &&
      url.hostname.endsWith('\u0079\u006f\u0075\u0074\u0075\u0062\u0065.com') &&
      url.pathname === '/premium'
    ) {
      event.preventDefault();

      win.webContents
        .loadURL(
          'https://accounts.google.com/ServiceLogin?ltmpl=music&service=\u0079\u006f\u0075\u0074\u0075\u0062\u0065&continue=https%3A%2F%2Fwww.\u0079\u006f\u0075\u0074\u0075\u0062\u0065.com%2Fsignin%3Faction_handle_signin%3Dtrue%26next%3Dhttps%253A%252F%252Fmusic.\u0079\u006f\u0075\u0074\u0075\u0062\u0065.com%252F',
        )
        .catch((error: unknown) => {
          console.error(LoggerPrefix, 'Failed to load URL', error);
        });
    }
  });

  // Splash first: the window becomes visible on the splash's first paint
  // instead of showing a black frame for the whole YTM navigation, and the
  // splash document stays up until the YTM page commits
  win.webContents
    .loadFile(SplashHtmlAsset)
    .then(() => win.webContents.loadURL(urlToLoad))
    .catch((error: unknown) => {
      console.error(LoggerPrefix, 'Failed to load URL', error);
    });

  // Re-bind per-window integrations so they never point at a destroyed window
  // setupSongInfo must NOT run from 'browser-window-created' — that event also
  // fires for secondary windows (auth prompts, custom-electron-prompt), which
  // would hijack currentWindow and kill song-info updates for the main window
  setupSongInfo(win);
  await refreshMenu(win);
  setUpTray(app, win);
  setupProtocolHandler(win);

  return win;
}

// Session-level UA hook may only be registered once — it is shared by all
// windows and would otherwise be rebound to a stale window on recreation
let userAgentHeaderHookRegistered = false;

app.on('browser-window-created', (_event, win) => {
  // Secondary windows (auth prompts, custom-electron-prompt) are created with
  // a parent — they must not get YTM-specific hooks, error-page fallback or
  // the custom window title
  if (win.getParentWindow()) return;

  if (config.get('options.overrideUserAgent')) {
    // User agents are from https://developers.whatismybrowser.com/useragents/explore/
    const originalUserAgent = win.webContents.userAgent;
    const userAgents = {
      mac: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.6723.152 Safari/537.36',
      windows:
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.6723.152 Safari/537.36',
      linux:
        'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.6723.152 Safari/537.36',
    };

    const updatedUserAgent = is.macOS()
      ? userAgents.mac
      : is.windows()
        ? userAgents.windows
        : userAgents.linux;

    win.webContents.userAgent = updatedUserAgent;
    app.userAgentFallback = updatedUserAgent;

    if (!userAgentHeaderHookRegistered) {
      userAgentHeaderHookRegistered = true;
      win.webContents.session.webRequest.onBeforeSendHeaders(
        { urls: ['https://accounts.google.com/*'] },
        (details, cb) => {
          // This will only happen if login failed, and "retry" was pressed
          if (
            details.url.startsWith('https://accounts.google.com') &&
            details.webContents
              ?.getURL()
              .startsWith('https://accounts.google.com')
          ) {
            details.requestHeaders['User-Agent'] = originalUserAgent;
          }

          cb({ requestHeaders: details.requestHeaders });
        },
      );
    }
  }

  // Retry transient main-frame failures (cold network, VPN still coming up)
  // before dropping to the error page
  let loadRetries = 0;
  win.webContents.on('did-finish-load', () => {
    mark('did-finish-load');
    loadRetries = 0;
  });
  win.webContents.on(
    'did-fail-load',
    (
      _event,
      errorCode,
      errorDescription,
      validatedURL,
      isMainFrame,
      frameProcessId,
      frameRoutingId,
    ) => {
      const log = JSON.stringify(
        {
          error: 'did-fail-load',
          errorCode,
          errorDescription,
          validatedURL,
          isMainFrame,
          frameProcessId,
          frameRoutingId,
        },
        null,
        '\t',
      );
      if (is.dev()) {
        console.log(log);
      }

      if (
        isMainFrame &&
        errorCode !== -3 &&
        // Workaround for #2435
        !URL.parse(validatedURL)?.hostname?.includes('doubleclick.net')
      ) {
        // -3 is a false positive
        if (loadRetries < 3 && !win.isDestroyed()) {
          loadRetries++;
          setTimeout(() => {
            if (!win.isDestroyed()) {
              win.webContents.loadURL(validatedURL).catch(() => {});
            }
          }, 2000);
          return;
        }

        win.webContents.send('log', log);
        win.webContents.loadFile(ErrorHtmlAsset);
      }
    },
  );

  win.webContents.on('will-prevent-unload', (event) => {
    event.preventDefault();
  });

  const customWindowTitle = config.get('options.customWindowTitle');

  if (customWindowTitle) {
    win.on('page-title-updated', (event) => {
      event.preventDefault();
      win.setTitle(customWindowTitle);
    });
  }
});

// Windows hide on close instead of quitting while tray mode (or macOS)
// keeps the app alive — see the 'close' handler in createMainWindow
let forceQuit = false;
app.on('before-quit', () => {
  forceQuit = true;
});

// Registered once at app level — the window is resolved from the event
// instead of closing over a specific (possibly destroyed) window
app.on('render-process-gone', (_event, webContents, details) => {
  const win = BrowserWindow.fromWebContents(webContents);
  if (win && !win.isDestroyed()) {
    showUnresponsiveDialog(win, details);
  }
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit();
  }

  // Unregister all shortcuts.
  globalShortcut.unregisterAll();
});

app.on('activate', async () => {
  // On OS X it's common to re-create a window in the app when the
  // dock icon is clicked and there are no other windows open.
  if (mainWindow === null) {
    mainWindow = await createMainWindow();
  } else if (!mainWindow.isVisible()) {
    mainWindow.show();
  }
});

const getDefaultLocale = (locale: string) =>
  languageCodes.includes(locale) ? locale : null;

app
  .whenReady()
  .then(async () => {
    startupT0 = Date.now();
    mark('app ready');
    // Once-only registrations (ipcMain.handle throws on duplicates) and a
    // plugin-stub prewarm that runs in parallel with window creation
    initPluginHooks();
    setupAppControls();
    // Session-level hook — register once, not per created window
    removeContentSecurityPolicy();

    // Serves the built renderer bundle and its lazy chunks to the <script>
    // tag the preload injects in production — async fetch + V8 code cache
    // instead of a 6MB synchronous IPC string + eval.
    // ACAO:* is required because module/chunk fetches use CORS mode and the
    // page origin (https://music.youtube.com) is cross-origin to peard://app
    protocol.handle('peard', async (request) => {
      const requestUrl = URL.parse(request.url);
      if (requestUrl?.hostname !== 'app') {
        return new Response('Not found', { status: 404 });
      }

      // Sanitize: decode the pathname and confine it to the renderer
      // directory — no traversal outside dist/renderer
      const pathname = decodeURIComponent(requestUrl.pathname);
      const filePath = path.join(rendererDir(), pathname);
      if (
        !filePath.startsWith(rendererDir() + path.sep) ||
        pathname.includes('\0')
      ) {
        return new Response('Not found', { status: 404 });
      }

      try {
        const response = await net.fetch(
          url.pathToFileURL(filePath).toString(),
        );
        const mime =
          MIME_TYPES[path.extname(filePath).toLowerCase()] ??
          'application/octet-stream';
        return new Response(response.body, {
          headers: {
            'Content-Type': mime,
            'Access-Control-Allow-Origin': '*',
          },
        });
      } catch (error) {
        console.error(
          LoggerPrefix,
          `Failed to serve ${pathname} over peard://`,
          error,
        );
        return new Response('Renderer resource unavailable', { status: 500 });
      }
    });

    if (!config.get('options.language')) {
      const locale = getDefaultLocale(app.getLocale());
      if (locale) {
        config.set('options.language', locale);
      }
    }

    const language = config.get('options.language') ?? 'en';
    await loadI18n(language).then(async () => {
      await setLanguage(language);
      console.log(LoggerPrefix, t('main.console.i18n.loaded'));
    });

    if (config.get('options.autoResetAppCache')) {
      // Clear cache after 20s
      const clearCacheTimeout = setTimeout(() => {
        if (is.dev()) {
          console.log(
            LoggerPrefix,
            t('main.console.when-ready.clearing-cache-after-20s'),
          );
        }

        session.defaultSession.clearCache();
        clearTimeout(clearCacheTimeout);
      }, 20_000);
    }

    // Register appID on windows
    if (is.windows()) {
      const appID =
        'com.github.th-ch.\u0079\u006f\u0075\u0074\u0075\u0062\u0065\u002d\u006d\u0075\u0073\u0069\u0063';
      app.setAppUserModelId(appID);
      const appLocation = process.execPath;
      const appData = app.getPath('appData');
      // Check shortcut validity if not in dev mode / running portable app
      if (
        !is.dev() &&
        !appLocation.startsWith(path.join(appData, '..', 'Local', 'Temp'))
      ) {
        const shortcutPath = path.join(
          appData,
          'Microsoft',
          'Windows',
          'Start Menu',
          'Programs',
          `${APPLICATION_NAME}.lnk`,
        );
        try {
          // Check if shortcut is registered and valid
          const shortcutDetails = shell.readShortcutLink(shortcutPath); // Throw error if it doesn't exist yet
          if (
            shortcutDetails.target !== appLocation ||
            shortcutDetails.appUserModelId !== appID
          ) {
            // oxlint-disable-next-line typescript/only-throw-error
            throw 'needUpdate';
          }
        } catch (error) {
          // If not valid -> Register shortcut
          shell.writeShortcutLink(
            shortcutPath,
            error === 'needUpdate' ? 'update' : 'create',
            {
              target: appLocation,
              cwd: path.dirname(appLocation),
              description: `${APPLICATION_NAME} Desktop App - including custom plugins`,
              appUserModelId: appID,
            },
          );
        }
      }
    }

    ipcMain.on('peard:startup-timing', (_event, timings: unknown) => {
      console.log(LoggerPrefix, '[startup]', JSON.stringify(timings));
    });

    ipcMain.on('get-renderer-script', (event) => {
      mark('preload requested renderer script');
      // Dev-only: the preload injects a <script src="peard://..."> tag in
      // production, so this sync IPC is only used to bootstrap vite's dev
      // server scripts (supports hot reload). Any prod call gets a no-op.
      if (is.dev() && process.env.ELECTRON_RENDERER_URL) {
        // HACK: to make vite work with electron renderer (supports hot reload)
        event.returnValue = [
          null,
          `
        console.log('${LoggerPrefix}', 'Loading vite from dev server');
        (async () => {
          await new Promise((resolve) => {
            if (document.readyState === 'loading') {
              console.log('${LoggerPrefix}', 'Waiting for DOM to load');
              document.addEventListener('DOMContentLoaded', () => resolve(), { once: true });
            } else {
              resolve();
            }
          });
          const viteScript = document.createElement('script');
          viteScript.type = 'module';
          viteScript.src = '${process.env.ELECTRON_RENDERER_URL}/@vite/client';
          const rendererScript = document.createElement('script');
          rendererScript.type = 'module';
          rendererScript.src = '${process.env.ELECTRON_RENDERER_URL}/renderer.ts';
          document.body.appendChild(viteScript);
          document.body.appendChild(rendererScript);
        })();
        0
      `,
        ];
      } else {
        event.returnValue = [null, ''];
      }
    });

    app.on('second-instance', (_, commandLine) => {
      const uri = `${APP_PROTOCOL}://`;
      const protocolArgv = commandLine.find((arg) => arg.startsWith(uri));
      if (protocolArgv) {
        const lastIndex = protocolArgv.endsWith('/') ? -1 : undefined;
        const command = protocolArgv.slice(uri.length, lastIndex);
        if (is.dev()) {
          console.debug(
            LoggerPrefix,
            t('main.console.second-instance.receive-command', { command }),
          );
        }

        let splited: string[];
        try {
          splited = decodeURIComponent(command).split(' ');
        } catch {
          // Malformed URI encoding in external argv — ignore
          return;
        }

        handleProtocol(splited.shift()!, ...splited);
        return;
      }

      if (!mainWindow) {
        return;
      }

      if (mainWindow.isMinimized()) {
        mainWindow.restore();
      }

      if (!mainWindow.isVisible()) {
        mainWindow.show();
      }

      mainWindow.focus();
    });

    mainWindow = await createMainWindow();

    // Autostart at login
    app.setLoginItemSettings({
      openAtLogin: config.get('options.startAtLogin'),
    });

    if (!is.dev() && config.get('options.autoUpdates')) {
      const updateTimeout = setTimeout(() => {
        electronUpdater.autoUpdater
          .checkForUpdatesAndNotify()
          .catch((error: unknown) => {
            console.error(LoggerPrefix, 'Failed to check for updates', error);
          });
        clearTimeout(updateTimeout);
      }, 2000);
      electronUpdater.autoUpdater.on('update-available', () => {
        const downloadLink =
          'https://github.com/pear-devs/pear-desktop/releases/latest';
        const dialogOptions: Electron.MessageBoxOptions = {
          type: 'info',
          buttons: [
            t('main.dialog.update-available.buttons.ok'),
            t('main.dialog.update-available.buttons.download'),
            t('main.dialog.update-available.buttons.disable'),
          ],
          title: t('main.dialog.update-available.title'),
          message: t('main.dialog.update-available.message'),
          detail: t('main.dialog.update-available.detail', { downloadLink }),
          defaultId: 1,
          cancelId: 0,
        };

        let dialogPromise: Promise<Electron.MessageBoxReturnValue>;
        if (mainWindow) {
          dialogPromise = dialog.showMessageBox(mainWindow, dialogOptions);
        } else {
          dialogPromise = dialog.showMessageBox(dialogOptions);
        }

        dialogPromise
          .then((dialogOutput) => {
            switch (dialogOutput.response) {
              // Download
              case 1: {
                shell.openExternal(downloadLink).catch((err: unknown) => {
                  console.error(LoggerPrefix, err);
                });
                break;
              }

              // Disable updates
              case 2: {
                config.set('options.autoUpdates', false);
                break;
              }

              case 0: {
                break;
              }
            }
          })
          .catch((err: unknown) => {
            console.error(LoggerPrefix, err);
          });
      });
    }

    if (
      config.get('options.hideMenu') &&
      !config.get('options.hideMenuWarned')
    ) {
      dialog
        .showMessageBox(mainWindow, {
          type: 'info',
          title: t('main.dialog.hide-menu-enabled.title'),
          message: t('main.dialog.hide-menu-enabled.message'),
        })
        .catch((err: unknown) => {
          console.error(LoggerPrefix, err);
        });
      config.set('options.hideMenuWarned', true);
    }

    // Optimized for Mac OS X
    if (is.macOS() && !config.get('options.appVisible')) {
      app.dock?.hide();
    }
  })
  .catch((error: unknown) => {
    console.error(LoggerPrefix, 'Fatal error during initialization', error);
    dialog.showErrorBox(
      APPLICATION_NAME,
      error instanceof Error ? (error.stack ?? error.message) : String(error),
    );
    app.exit(1);
  });

function showUnresponsiveDialog(
  win: BrowserWindow,
  details: Electron.RenderProcessGoneDetails,
) {
  if (details) {
    console.error(
      LoggerPrefix,
      t('main.console.unresponsive.details', {
        error: JSON.stringify(details, null, '\t'),
      }),
    );
  }

  dialog
    .showMessageBox(win, {
      type: 'error',
      title: t('main.dialog.unresponsive.title'),
      message: t('main.dialog.unresponsive.message'),
      detail: t('main.dialog.unresponsive.detail'),
      buttons: [
        t('main.dialog.unresponsive.buttons.wait'),
        t('main.dialog.unresponsive.buttons.relaunch'),
        t('main.dialog.unresponsive.buttons.quit'),
      ],
      cancelId: 0,
    })
    .then((result) => {
      switch (result.response) {
        case 1: {
          restart();
          break;
        }

        case 2: {
          app.quit();
          break;
        }
      }
    })
    .catch((err: unknown) => {
      console.error(LoggerPrefix, err);
    });
}

function removeContentSecurityPolicy(
  betterSession: BetterSession = session.defaultSession as BetterSession,
) {
  // Allows defining multiple "onHeadersReceived" listeners
  // by enhancing the session.
  // Some plugins (e.g. adblocker) also define a "onHeadersReceived" listener
  enhanceWebRequest(betterSession);

  // Custom listener to tweak the content security policy
  // Filter limits the main-process hop to https responses only
  betterSession.webRequest.onHeadersReceived(
    { urls: ['https://*/*'] },
    (details, callback) => {
      details.responseHeaders ??= {};

      // prettier-ignore
      if (URL.parse(details.url)?.protocol === 'https:') {
        // Remove the content security policy
        delete details.responseHeaders['content-security-policy-report-only'];
        delete details.responseHeaders['Content-Security-Policy-Report-Only'];
        delete details.responseHeaders['content-security-policy'];
        delete details.responseHeaders['Content-Security-Policy'];

        if (
          !details.responseHeaders['access-control-allow-origin'] &&
          !details.responseHeaders['Access-Control-Allow-Origin']
        ) {
          details.responseHeaders['access-control-allow-origin'] = ['https://music.\u0079\u006f\u0075\u0074\u0075\u0062\u0065.com'];
        }
      }

      callback({ cancel: false, responseHeaders: details.responseHeaders });
    },
  );

  // When multiple listeners are defined, apply them all
  betterSession.webRequest.setResolver(
    'onHeadersReceived',
    async (listeners) => {
      return listeners.reduce(
        async (accumulator, listener) => {
          const acc = await accumulator;
          if (acc.cancel) {
            return acc;
          }

          const result = await listener.apply();
          return { ...acc, ...result };
        },
        Promise.resolve({ cancel: false }),
      );
    },
  );
}
