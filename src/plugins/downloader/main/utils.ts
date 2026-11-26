import { app, type BrowserWindow } from 'electron';
import is from 'electron-is';

export const getFolder = (customFolder?: string) => {
  if (!customFolder) return app.getPath('downloads');
  if (!is.windows() && /^[a-zA-Z]:[/\\]/.test(customFolder)) {
    return app.getPath('downloads');
  }
  return customFolder;
};

export const sendFeedback = (win: BrowserWindow, message?: unknown) => {
  win.webContents.send('downloader-feedback', message);
};

export const cropMaxWidth = (image: Electron.NativeImage) => {
  const imageSize = image.getSize();
  // Standard artwork width with margins from both sides is 280 + 720 + 280
  if (imageSize.width === 1280 && imageSize.height === 720) {
    return image.crop({
      x: 280,
      y: 0,
      width: 720,
      height: 720,
    });
  }

  return image;
};

export const setBadge = (n: number) => {
  if (is.linux() || is.macOS()) {
    app.setBadgeCount(n);
  }
};

// Memoizes the factory's in-flight promise. Unlike `lazy-var`, a rejected
// attempt is not cached, so the next get() calls the factory again instead
// of hanging forever on the poisoned queue.
export const lazyRetry = <T>(factory: () => Promise<T>) => {
  let promise: Promise<T> | null = null;
  return {
    get: () => {
      promise ??= factory().catch((error: unknown) => {
        promise = null;
        throw error;
      });
      return promise;
    },
  };
};
