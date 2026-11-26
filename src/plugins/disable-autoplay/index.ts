import { t } from '@/i18n';
import { createPlugin } from '@/utils';

import type { MusicPlayer } from '@/types/music-player';
import type { VideoDataChanged } from '@/types/video-data-changed';

export type DisableAutoPlayPluginConfig = {
  enabled: boolean;
  applyOnce: boolean;
};

export default createPlugin<
  unknown,
  unknown,
  {
    config: DisableAutoPlayPluginConfig | null;
    api: MusicPlayer | null;
    eventListener: (event: CustomEvent<VideoDataChanged>) => void;
    timeUpdateListener: (e: Event) => void;
    unmuteAfterPause: (video: HTMLVideoElement | null) => void;
  },
  DisableAutoPlayPluginConfig
>({
  name: () => t('plugins.disable-autoplay.name'),
  description: () => t('plugins.disable-autoplay.description'),
  restartNeeded: false,
  config: {
    enabled: false,
    applyOnce: false,
  },
  menu: async ({ getConfig, setConfig }) => {
    const config = await getConfig();

    return [
      {
        label: t('plugins.disable-autoplay.menu.apply-once'),
        type: 'checkbox',
        checked: config.applyOnce,
        async click() {
          const nowConfig = await getConfig();
          setConfig({
            applyOnce: !nowConfig.applyOnce,
          });
        },
      },
    ];
  },
  renderer: {
    config: null,
    api: null,
    eventListener(event: CustomEvent<VideoDataChanged>) {
      if (this.config?.applyOnce) {
        document.removeEventListener('videodatachange', this.eventListener);
      }

      if (event.detail.name === 'dataloaded') {
        this.api?.pauseVideo();
        const video = document.querySelector<HTMLVideoElement>('video');
        video?.addEventListener('timeupdate', this.timeUpdateListener, {
          once: true,
        });
        this.unmuteAfterPause(video);
      }
    },
    unmuteAfterPause(video: HTMLVideoElement | null) {
      // The window was muted at startup to hide the autoplay blip — unmute
      // once the pause actually lands
      const unmute = () => window.ipcRenderer.send('peard:unmute-audio');
      if (!video || video.paused) {
        unmute();
        return;
      }
      video.addEventListener('pause', unmute, { once: true });
      // Never stay muted if the pause event never arrives
      setTimeout(unmute, 2000);
    },
    timeUpdateListener(e: Event) {
      if (e.target instanceof HTMLVideoElement) {
        e.target.pause();
      }
    },
    async start({ getConfig }) {
      this.config = await getConfig();
    },
    onPlayerApiReady(api) {
      this.api = api;

      document.addEventListener('videodatachange', this.eventListener);
    },
    stop() {
      document.removeEventListener('videodatachange', this.eventListener);
      window.ipcRenderer.send('peard:unmute-audio');
    },
    onConfigChange(newConfig) {
      this.config = newConfig;
    },
  },
});
