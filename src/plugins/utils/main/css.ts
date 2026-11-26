import fs from 'node:fs';

type Unregister = () => void;

let isLoaded = false;

const cssToInject = new Map<
  string,
  ((unregister: Unregister) => void) | undefined
>();
const cssToInjectFile = new Map<
  string,
  ((unregister: Unregister) => void) | undefined
>();
export const injectCSS = async (
  webContents: Electron.WebContents,
  css: string,
): Promise<Unregister> => {
  if (isLoaded) {
    const key = await webContents.insertCSS(css);
    return async () => await webContents.removeInsertedCSS(key);
  }

  return new Promise((resolve) => {
    if (cssToInject.size === 0 && cssToInjectFile.size === 0) {
      setupCssInjection(webContents);
    }
    cssToInject.set(css, resolve);
  });
};

export const injectCSSAsFile = async (
  webContents: Electron.WebContents,
  filepath: string,
): Promise<Unregister> => {
  if (isLoaded) {
    const key = await webContents.insertCSS(fs.readFileSync(filepath, 'utf-8'));
    return async () => await webContents.removeInsertedCSS(key);
  }

  return new Promise((resolve) => {
    if (cssToInject.size === 0 && cssToInjectFile.size === 0) {
      setupCssInjection(webContents);
    }

    cssToInjectFile.set(filepath, resolve);
  });
};

const setupCssInjection = (webContents: Electron.WebContents) => {
  const flush = () => {
    isLoaded = true;

    cssToInject.forEach(async (callback, css) => {
      const key = await webContents.insertCSS(css);
      const remove = async () => await webContents.removeInsertedCSS(key);

      callback?.(remove);
    });

    cssToInjectFile.forEach(async (callback, filepath) => {
      const key = await webContents.insertCSS(
        fs.readFileSync(filepath, 'utf-8'),
      );
      const remove = async () => await webContents.removeInsertedCSS(key);

      callback?.(remove);
    });
  };

  // insertCSS doesn't survive navigation — re-inject on every load
  webContents.on('did-finish-load', flush);

  // Plugins may load after did-finish-load already fired (main plugins now
  // initialize in parallel with the initial navigation) — flush immediately
  if (!webContents.isLoadingMainFrame() && webContents.getURL()) {
    flush();
  }
};
