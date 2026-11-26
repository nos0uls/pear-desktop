import { t } from '@/i18n';
import { createPlugin } from '@/utils';

import { menu } from './menu';
import style from './style.css?inline';
import { type AmbientModePluginConfig } from './types';

const defaultConfig: AmbientModePluginConfig = {
  enabled: false,
  quality: 50,
  buffer: 30,
  interpolationTime: 1500,
  blur: 100,
  size: 100,
  opacity: 1,
  fullscreen: false,
};

export default createPlugin({
  name: () => t('plugins.ambient-mode.name'),
  description: () => t('plugins.ambient-mode.description'),
  restartNeeded: false,
  config: defaultConfig,
  stylesheets: [style],
  menu: menu,

  renderer: {
    interpolationTime: defaultConfig.interpolationTime,
    buffer: defaultConfig.buffer,
    qualityRatio: defaultConfig.quality,
    size: defaultConfig.size,
    blur: defaultConfig.blur,
    opacity: defaultConfig.opacity,
    isFullscreen: defaultConfig.fullscreen,

    unregister: null as (() => void) | null,
    update: null as (() => void) | null,
    interval: null as NodeJS.Timeout | null,
    lastMediaType: null as 'video' | 'image' | null,
    lastMediaElement: null as Element | null,
    lastVideoSource: null as string | null,
    lastImageSource: null as string | null,
    observer: null as MutationObserver | null,

    async start({ getConfig }) {
      const config = await getConfig();
      this.interpolationTime = config.interpolationTime;
      this.buffer = config.buffer;
      this.qualityRatio = config.quality;
      this.size = config.size;
      this.blur = config.blur;
      this.opacity = config.opacity;
      this.isFullscreen = config.fullscreen;

      const songImage = document.querySelector<HTMLImageElement>('#song-image');
      const songVideo = document.querySelector<HTMLDivElement>('#song-video');

      // Re-resolve per call — YTM can recreate the <video>/<img> elements,
      // and listeners left on a detached node freeze the canvas forever
      const getImage = () =>
        songImage?.querySelector<HTMLImageElement>('yt-img-shadow > img') ??
        null;
      const getVideo = () =>
        document.querySelector<HTMLVideoElement>(
          '.html5-video-container > video',
        );

      const injectBlurImage = () => {
        const image = getImage();
        if (!songImage || !image) return null;

        this.lastImageSource = image.src;

        const blurImage = document.createElement('img');
        blurImage.classList.add('html5-blur-image');
        blurImage.src = image.src;

        this.update = () => {
          if (this.isFullscreen) blurImage.classList.add('fullscreen');
          else blurImage.classList.remove('fullscreen');

          blurImage.style.setProperty('--width', `${this.size}%`);
          blurImage.style.setProperty('--height', `${this.size}%`);
          blurImage.style.setProperty('--blur', `${this.blur}px`);
          blurImage.style.setProperty('--opacity', `${this.opacity}`);
        };
        this.update();

        /* injecting */
        songImage.prepend(blurImage);

        /* cleanup */
        return () => {
          if (blurImage.isConnected) blurImage.remove();
        };
      };

      const injectBlurVideo = () => {
        const video = getVideo();
        const videoWrapper = document.querySelector(
          '#song-video > .player-wrapper',
        );
        if (!songVideo || !video || !videoWrapper) return null;

        this.lastVideoSource = video.src;

        const blurCanvas = document.createElement('canvas');
        blurCanvas.classList.add('html5-blur-canvas');

        const context = blurCanvas.getContext('2d');

        /* effect */
        let lastEffectWorkId: number | null = null;

        const onSync = () => {
          if (typeof lastEffectWorkId === 'number')
            cancelAnimationFrame(lastEffectWorkId);

          lastEffectWorkId = requestAnimationFrame(() => {
            if (!context) return;

            const width = this.qualityRatio;
            let height = Math.max(
              Math.floor((blurCanvas.height / blurCanvas.width) * width),
              1,
            );
            if (!Number.isFinite(height)) height = width;
            if (!height) return;

            const frameOffset = Math.min(
              1,
              Math.max(
                0.05,
                (1 / this.buffer) * (1000 / this.interpolationTime),
              ),
            );
            context.globalAlpha = frameOffset;
            context.drawImage(video, 0, 0, width, height);

            lastEffectWorkId = null;
          });
        };

        this.update = () => {
          const rect = video.getBoundingClientRect();

          const newWidth = Math.floor(video.width || rect.width);
          const newHeight = Math.floor(video.height || rect.height);

          if (newWidth === 0 || newHeight === 0) return;

          blurCanvas.width = this.qualityRatio;
          blurCanvas.height = Math.floor(
            (newHeight / newWidth) * this.qualityRatio,
          );

          if (this.isFullscreen) blurCanvas.classList.add('fullscreen');
          else blurCanvas.classList.remove('fullscreen');

          blurCanvas.style.setProperty('--width', `${this.size}%`);
          blurCanvas.style.setProperty('--height', `${this.size}%`);
          blurCanvas.style.setProperty('--blur', `${this.blur}px`);
          blurCanvas.style.setProperty('--opacity', `${this.opacity}`);
        };
        this.update();

        /* hooking */
        let canvasInterval: NodeJS.Timeout | null = null;
        const onPlay = () => {
          if (canvasInterval) clearInterval(canvasInterval);
          canvasInterval = setInterval(
            onSync,
            Math.max(1, Math.ceil(1000 / this.buffer)),
          );
        };
        const onPause = () => {
          if (canvasInterval) clearInterval(canvasInterval);
          canvasInterval = null;
        };

        /* media events don't bubble — they must be hooked on the
           video element itself, not on its #song-video wrapper */
        video.addEventListener('pause', onPause);
        video.addEventListener('play', onPlay);
        if (!video.paused) onPlay();

        /* injecting */
        videoWrapper.prepend(blurCanvas);

        /* cleanup */
        return () => {
          if (canvasInterval) clearInterval(canvasInterval);
          if (typeof lastEffectWorkId === 'number')
            cancelAnimationFrame(lastEffectWorkId);

          video.removeEventListener('pause', onPause);
          video.removeEventListener('play', onPlay);

          if (blurCanvas.isConnected) blurCanvas.remove();
        };
      };

      const isVideoMode = () => {
        const songVideo = document.querySelector<HTMLDivElement>('#song-video');
        if (!songVideo) return false;
        return getComputedStyle(songVideo).display !== 'none';
      };

      const playerPage = document.querySelector<HTMLElement>('#player-page');
      const ytmusicAppLayout = document.querySelector<HTMLElement>('#layout');

      const injectBlurElement = (force?: boolean): boolean | void => {
        const isPageOpen = ytmusicAppLayout?.hasAttribute('player-page-open');
        if (isPageOpen) {
          const isVideo = isVideoMode();
          const mediaType = isVideo ? 'video' : 'image';
          const mediaElement = isVideo ? getVideo() : getImage();
          if (!force && this.lastMediaType === mediaType) {
            // Same mode + same element + same source → nothing to redo.
            // Element identity matters: a recreated <video> with the same
            // src still needs a rebuild or listeners stay detached
            const sameElement = mediaElement === this.lastMediaElement;
            const sameSource = isVideo
              ? this.lastVideoSource === mediaElement?.src
              : this.lastImageSource ===
                (mediaElement as HTMLImageElement | null)?.src;
            if (sameElement && sameSource) return false;
          }
          this.unregister?.();
          this.unregister =
            (isVideo ? injectBlurVideo() : injectBlurImage()) ?? null;
          if (this.unregister) {
            this.lastMediaType = mediaType;
            this.lastMediaElement = mediaElement;
          }
        } else {
          this.unregister?.();
          this.unregister = null;
        }
      };

      /* needed for switching between different views (e.g. miniplayer) */
      this.observer = new MutationObserver((mutationsList) => {
        for (const mutation of mutationsList) {
          // 'style' mutations fire per frame during the open/close
          // animation and would force a rebuild every frame
          if (
            mutation.type === 'attributes' &&
            mutation.attributeName !== 'style'
          ) {
            injectBlurElement(true);
            break;
          }
        }
      });

      if (playerPage) {
        this.observer.observe(playerPage, { attributes: true });

        /* fallback ticker for when the observer isn't triggered */
        this.interval = setInterval(injectBlurElement, 1000);
      }
      if (ytmusicAppLayout) {
        /* player-ui-state / player-page-open live on the layout element */
        this.observer.observe(ytmusicAppLayout, { attributes: true });
      }
    },
    onConfigChange(newConfig) {
      this.interpolationTime = newConfig.interpolationTime;
      this.buffer = newConfig.buffer;
      this.qualityRatio = newConfig.quality;
      this.size = newConfig.size;
      this.blur = newConfig.blur;
      this.opacity = newConfig.opacity;
      this.isFullscreen = newConfig.fullscreen;

      this.update?.();
    },
    stop() {
      this.update = null;
      this.unregister?.();
      this.unregister = null;
      this.observer?.disconnect();
      this.observer = null;
      if (this.interval) {
        clearInterval(this.interval);
        this.interval = null;
      }
      this.lastMediaType = null;
      this.lastMediaElement = null;
      this.lastVideoSource = null;
      this.lastImageSource = null;
    },
  },
});
