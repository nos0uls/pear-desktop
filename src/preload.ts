import {
  contextBridge,
  ipcRenderer,
  type IpcRendererEvent,
  webFrame,
} from 'electron';
import is from 'electron-is';

import { loadI18n, setLanguage } from '@/i18n';

import * as config from './config';
import {
  forceLoadPreloadPlugin,
  forceUnloadPreloadPlugin,
  loadAllPreloadPlugins,
} from './loader/preload';

// @ts-expect-error dummy
globalThis.customElements = { define() {} };

const adapterWatcher = new MutationObserver((mutations, observer) => {
  for (const mutation of mutations) {
    for (const node of mutation.addedNodes) {
      const elem = node as HTMLElement;
      if (elem.tagName !== 'SCRIPT') continue;

      const script = elem as HTMLScriptElement;
      if (
        !script.getAttribute('src')?.endsWith('custom-elements-es5-adapter.js')
      )
        continue;

      script.remove();

      observer.disconnect();
      return;
    }
  }
});
adapterWatcher.observe(document, { subtree: true, childList: true });

// The es5-adapter script can only appear during initial document parsing —
// past load the whole-document observer would fire on every DOM mutation
// for the rest of the session without any possible match
if (document.readyState === 'complete') {
  adapterWatcher.disconnect();
} else {
  window.addEventListener('load', () => adapterWatcher.disconnect(), {
    once: true,
  });
}

const preloadLanguage = config.get('options.language') ?? 'en';
loadI18n(preloadLanguage).then(async () => {
  await setLanguage(preloadLanguage);
  await loadAllPreloadPlugins();
});

ipcRenderer.on('plugin:unload', async (_, id: string) => {
  await forceUnloadPreloadPlugin(id);
});
ipcRenderer.on('plugin:enable', async (_, id: string) => {
  await forceLoadPreloadPlugin(id);
});

// Read-only view of the config: writes from this process would go through a
// second bundled Conf instance and clobber concurrent main-process writes,
// so all writes must go through IPC ('peard:set-config') in the main process
contextBridge.exposeInMainWorld('mainConfig', {
  get: config.get,
  plugins: {
    getPlugins: config.plugins.getPlugins,
    isEnabled: config.plugins.isEnabled,
  },
});
contextBridge.exposeInMainWorld('electronIs', is);
contextBridge.exposeInMainWorld('ipcRenderer', {
  on: (
    channel: string,
    listener: (event: IpcRendererEvent, ...args: unknown[]) => void,
  ) => ipcRenderer.on(channel, listener),
  off: (channel: string, listener: (...args: unknown[]) => void) =>
    ipcRenderer.off(channel, listener),
  once: (
    channel: string,
    listener: (event: IpcRendererEvent, ...args: unknown[]) => void,
  ) => ipcRenderer.once(channel, listener),
  send: (channel: string, ...args: unknown[]) =>
    ipcRenderer.send(channel, ...args),
  removeListener: (channel: string, listener: (...args: unknown[]) => void) =>
    ipcRenderer.removeListener(channel, listener),
  removeAllListeners: (channel: string) =>
    ipcRenderer.removeAllListeners(channel),
  invoke: async (channel: string, ...args: unknown[]): Promise<unknown> =>
    ipcRenderer.invoke(channel, ...args),
  sendSync: (channel: string, ...args: unknown[]): unknown =>
    ipcRenderer.sendSync(channel, ...args),
  sendToHost: (channel: string, ...args: unknown[]) =>
    ipcRenderer.sendToHost(channel, ...args),
});
contextBridge.exposeInMainWorld('reload', () =>
  ipcRenderer.send('peard:reload'),
);
contextBridge.exposeInMainWorld(
  'ELECTRON_RENDERER_URL',
  process.env.ELECTRON_RENDERER_URL,
);

// Inject the bundle only on real web pages — on the local error page
// (file://) and on Chromium's error page (chrome-error:// after a failed
// navigation) there is no YTM DOM, and eval'ing 6.5MB just burns CPU
const preloadT0 = performance.now();
const isWebPage =
  location.protocol === 'http:' || location.protocol === 'https:';
if (isWebPage && is.dev() && process.env.ELECTRON_RENDERER_URL) {
  // Dev: vite dev-server bootstrap via sync IPC (supports hot reload).
  // 'get-renderer-script' is a dev-only handler in the main process.
  const sendSyncStart = performance.now();
  const [path, script] = ipcRenderer.sendSync('get-renderer-script') as [
    string | null,
    string,
  ];
  const sendSyncMs = performance.now() - sendSyncStart;
  const evalStart = performance.now();
  const reportEvalDone = () => {
    ipcRenderer.send('peard:startup-timing', {
      sendSyncMs: sendSyncMs.toFixed(1),
      evalMs: (performance.now() - evalStart).toFixed(1),
      scriptBytes: script.length,
      preloadTotalMs: (performance.now() - preloadT0).toFixed(1),
    });
  };
  if (path) {
    webFrame.executeJavaScriptInIsolatedWorld(
      0,
      [
        {
          code: script,
          url: path,
        },
      ],
      true,
      reportEvalDone,
    );
  } else {
    webFrame.executeJavaScript(script, true, reportEvalDone);
  }
} else if (isWebPage) {
  // Prod: plain <script> served over the peard:// protocol — no 6.5MB
  // synchronous IPC transfer, no eval, no busy-wait; V8 code cache makes
  // subsequent launches cheaper. YTM's CSP headers are stripped by the main
  // process, so the peard: origin is allowed.
  const insertBundleScript = () => {
    const script = document.createElement('script');
    // type=module: the ES-format bundle statically imports shared chunks
    // (rolldown-runtime), which classic scripts cannot do. Module scripts
    // are always deferred-style, so `async = false` would be meaningless.
    script.type = 'module';
    script.src = 'peard://app/youtube-music.js';
    script.onload = () => {
      ipcRenderer.send('peard:startup-timing', {
        scriptLoadMs: (performance.now() - preloadT0).toFixed(1),
        url: location.href,
      });
    };
    script.onerror = () => {
      console.error('[startup] renderer bundle failed to load over peard://');
    };
    (document.head ?? document.documentElement)?.appendChild(script);
  };

  if (document.documentElement) {
    insertBundleScript();
  } else {
    // documentElement doesn't exist yet at document-start — insert on the
    // first DOM mutation (the parser creating <html>)
    new MutationObserver((_mutations, observer) => {
      if (!document.documentElement) return;
      observer.disconnect();
      insertBundleScript();
    }).observe(document, { childList: true });
  }
}
