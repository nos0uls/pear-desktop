import prompt from 'custom-electron-prompt';
import { Howl } from 'howler';
import { Innertube } from '\u0079\u006f\u0075\u0074\u0075\u0062\u0065i.js';

import { t } from '@/i18n';
import { getNetFetchAsFetch } from '@/plugins/utils/main';
import promptOptions from '@/providers/prompt-options';
import { createPlugin } from '@/utils';

import { VolumeFader } from './fader';

import type { RendererContext } from '@/types/contexts';
import type { MusicPlayer } from '@/types/music-player';
import type { BrowserWindow } from 'electron';

export type CrossfadePluginConfig = {
  enabled: boolean;
  fadeInDuration: number;
  fadeOutDuration: number;
  secondsBeforeEnd: number;
  fadeScaling: 'linear' | 'logarithmic' | number;
};

export default createPlugin<
  unknown,
  unknown,
  {
    config?: CrossfadePluginConfig;
    ipc?: RendererContext<CrossfadePluginConfig>['ipc'];
    playerCleanup?: () => void;
  },
  CrossfadePluginConfig
>({
  name: () => t('plugins.crossfade.name'),
  description: () => t('plugins.crossfade.description'),
  restartNeeded: true,
  config: {
    enabled: false,
    /**
     * The duration of the fade in and fade out in milliseconds.
     *
     * @default 1500ms
     */
    fadeInDuration: 1500,
    /**
     * The duration of the fade in and fade out in milliseconds.
     *
     * @default 5000ms
     */
    fadeOutDuration: 5000,
    /**
     * The duration of the fade in and fade out in seconds.
     *
     * @default 10s
     */
    secondsBeforeEnd: 10,
    /**
     * The scaling algorithm to use for the fade.
     * (or a positive number in dB)
     *
     * @default 'linear'
     */
    fadeScaling: 'linear',
  },
  menu({ window, getConfig, setConfig }) {
    const promptCrossfadeValues = async (
      win: BrowserWindow,
      options: CrossfadePluginConfig,
    ): Promise<Omit<CrossfadePluginConfig, 'enabled'> | undefined> => {
      const res = await prompt(
        {
          title: t('plugins.crossfade.prompt.options'),
          type: 'multiInput',
          multiInputOptions: [
            {
              label: t(
                'plugins.crossfade.prompt.options.multi-input.fade-in-duration',
              ),
              value: options.fadeInDuration,
              inputAttrs: {
                type: 'number',
                required: true,
                min: '0',
                step: '100',
              },
            },
            {
              label: t(
                'plugins.crossfade.prompt.options.multi-input.fade-out-duration',
              ),
              value: options.fadeOutDuration,
              inputAttrs: {
                type: 'number',
                required: true,
                min: '0',
                step: '100',
              },
            },
            {
              label: t(
                'plugins.crossfade.prompt.options.multi-input.seconds-before-end',
              ),
              value: options.secondsBeforeEnd,
              inputAttrs: {
                type: 'number',
                required: true,
                min: '0',
              },
            },
            {
              label: t(
                'plugins.crossfade.prompt.options.multi-input.fade-scaling.label',
              ),
              selectOptions: {
                linear: t(
                  'plugins.crossfade.prompt.options.multi-input.fade-scaling.linear',
                ),
                logarithmic: t(
                  'plugins.crossfade.prompt.options.multi-input.fade-scaling.logarithmic',
                ),
              },
              value: options.fadeScaling,
            },
          ],
          resizable: true,
          height: 360,
          ...promptOptions(),
        },
        win,
      ).catch(console.error);

      if (!res) {
        return undefined;
      }

      let fadeScaling: 'linear' | 'logarithmic' | number;
      if (res[3] === 'linear' || res[3] === 'logarithmic') {
        fadeScaling = res[3];
      } else if (isFinite(Number(res[3]))) {
        fadeScaling = Number(res[3]);
      } else {
        fadeScaling = options.fadeScaling;
      }

      return {
        fadeInDuration: Number(res[0]),
        fadeOutDuration: Number(res[1]),
        secondsBeforeEnd: Number(res[2]),
        fadeScaling,
      };
    };

    return [
      {
        label: t('plugins.crossfade.menu.advanced'),
        async click() {
          const newOptions = await promptCrossfadeValues(
            window,
            await getConfig(),
          );
          if (newOptions) {
            setConfig(newOptions);
          }
        },
      },
    ];
  },

  async backend({ ipc }) {
    const yt = await Innertube.create({
      fetch: getNetFetchAsFetch(),
    });

    ipc.handle('audio-url', async (videoID: string) => {
      const info = await yt.getBasicInfo(videoID);
      return info.streaming_data?.formats[0].decipher(yt.session.player);
    });
  },

  renderer: {
    async start({ ipc, getConfig }) {
      this.config = await getConfig();
      this.ipc = ipc;
    },
    stop() {
      this.playerCleanup?.();
    },
    onConfigChange(newConfig) {
      this.config = newConfig;
    },
    onPlayerApiReady(playerApi: MusicPlayer) {
      // Can run again on hot re-enable — undo the previous run first
      this.playerCleanup?.();

      let transitionAudio: Howl | undefined; // Howler audio used to fade out the current music
      let firstVideo = true;
      let waitForTransition: Promise<unknown> | undefined;
      let resolveTransition: (() => void) | undefined;
      let videoSyncCleanup: (() => void) | null = null;
      // Volume the main <video> had before a fade muted it — restored on the
      // next play so the player is never stuck at volume 0
      let mutedVideoVolume: number | null = null;
      let stopped = false;

      const getStreamURL = async (videoID: string): Promise<string> =>
        this.ipc?.invoke('audio-url', videoID) as Promise<string>;

      const getVideoIDFromURL = (url: string) =>
        new URLSearchParams(url.split('?')?.at(-1)).get('v');

      const isReadyToCrossfade = () =>
        transitionAudio && transitionAudio.state() === 'loaded';

      const watchVideoIDChanges = (cb: (id: string) => void) => {
        const onNavigate = (event: NavigateEvent) => {
          const currentVideoID = getVideoIDFromURL(
            (event.currentTarget as Navigation).currentEntry?.url ?? '',
          );
          const nextVideoID = getVideoIDFromURL(event.destination.url ?? '');

          if (
            nextVideoID &&
            currentVideoID &&
            (firstVideo || nextVideoID !== currentVideoID)
          ) {
            if (isReadyToCrossfade()) {
              crossfade(() => {
                cb(nextVideoID);
              });
            } else {
              cb(nextVideoID);
              firstVideo = false;
            }
          }
        };

        window.navigation.addEventListener('navigate', onNavigate);
        return () =>
          window.navigation.removeEventListener('navigate', onNavigate);
      };

      const createAudioForCrossfade = (url: string) => {
        // Release the previous muted decoder element before creating a new
        // one, otherwise HTMLAudioElements (and their decoders) pile up
        transitionAudio?.unload();

        transitionAudio = new Howl({
          src: url,
          html5: true,
          volume: 0,
        });
        syncVideoWithTransitionAudio();
      };

      const syncVideoWithTransitionAudio = () => {
        // The <video> element is reused across tracks — drop the previous
        // track's listeners before registering new ones
        videoSyncCleanup?.();

        const video = document.querySelector('video')!;

        const videoFader = new VolumeFader(video, {
          fadeScaling: this.config?.fadeScaling,
          fadeDuration: this.config?.fadeInDuration,
        });

        transitionAudio?.play();
        transitionAudio?.seek(video.currentTime);

        const onSeeking = () => {
          transitionAudio?.seek(video.currentTime);
        };
        const onPause = () => {
          transitionAudio?.pause();
        };
        const onPlay = () => {
          transitionAudio?.play();
          transitionAudio?.seek(video.currentTime);

          // Fade in — a finished/interrupted fade leaves the video muted,
          // so restore the volume saved before the fade instead of
          // "restoring" 0 and silencing the player forever
          const videoVolume = mutedVideoVolume ?? video.volume;
          mutedVideoVolume = null;
          video.volume = 0;
          videoFader.fadeTo(videoVolume);
        };

        // Exit just before the end for the transition
        const transitionBeforeEnd = () => {
          // Clamp the fade window to half the track — otherwise tracks
          // shorter than secondsBeforeEnd get skipped instantly
          const secondsBeforeEnd = Math.min(
            this.config?.secondsBeforeEnd ?? 0,
            video.duration / 2,
          );

          if (
            video.currentTime >= video.duration - secondsBeforeEnd &&
            isReadyToCrossfade()
          ) {
            video.removeEventListener('timeupdate', transitionBeforeEnd);

            // Go to next video - XXX: does not support "repeat 1" mode
            document.querySelector<HTMLButtonElement>('.next-button')?.click();
          }
        };

        video.addEventListener('seeking', onSeeking);
        video.addEventListener('pause', onPause);
        video.addEventListener('play', onPlay);
        video.addEventListener('timeupdate', transitionBeforeEnd);

        videoSyncCleanup = () => {
          video.removeEventListener('seeking', onSeeking);
          video.removeEventListener('pause', onPause);
          video.removeEventListener('play', onPlay);
          video.removeEventListener('timeupdate', transitionBeforeEnd);
        };
      };

      const crossfade = (cb: () => void) => {
        if (!isReadyToCrossfade()) {
          cb();
          return;
        }

        // A previous fade may still be pending (interrupted navigation,
        // throttled rAF) — release its waiter so it can't hang forever
        resolveTransition?.();
        waitForTransition = new Promise<void>((resolve) => {
          resolveTransition = resolve;
        });

        const video = document.querySelector('video')!;

        // The video may still be muted by an interrupted previous fade —
        // fall back to the volume stored then (or the player's own setting)
        const previousVolume =
          video.volume > 0
            ? video.volume
            : (mutedVideoVolume ?? playerApi.getVolume() / 100);

        const fader = new VolumeFader(transitionAudio!._sounds[0]._node, {
          initialVolume: previousVolume,
          fadeScaling: this.config?.fadeScaling,
          fadeDuration: this.config?.fadeOutDuration,
        });

        // Fade out the music
        mutedVideoVolume = previousVolume;
        video.volume = 0;
        fader.fadeOut(() => {
          firstVideo = false;
          resolveTransition?.();
          resolveTransition = undefined;
          cb();
        });
      };

      const unwatchVideoIDChanges = watchVideoIDChanges(async (videoID) => {
        await waitForTransition;
        if (stopped) return;

        const url = await getStreamURL(videoID);
        if (!url) {
          return;
        }

        createAudioForCrossfade(url);
      });

      this.playerCleanup = () => {
        stopped = true;
        firstVideo = true;
        unwatchVideoIDChanges();
        videoSyncCleanup?.();
        videoSyncCleanup = null;

        // A fade in progress leaves the main <video> muted — restore it
        const video = document.querySelector('video');
        if (video && mutedVideoVolume !== null) {
          video.volume = mutedVideoVolume;
          mutedVideoVolume = null;
        } else if (video && video.volume === 0) {
          video.volume = playerApi.getVolume() / 100;
        }

        // Free the muted parallel decoder element
        transitionAudio?.unload();
        transitionAudio = undefined;

        // Release anything still awaiting the fade
        resolveTransition?.();
        resolveTransition = undefined;
      };
    },
  },
});
