import prompt from 'custom-electron-prompt';

import { t } from '@/i18n';
import { setAudioChainSegment } from '@/plugins/utils/renderer';
import promptOptions from '@/providers/prompt-options';
import { createPlugin } from '@/utils';

import type { RendererContext } from '@/types/contexts';
import type { MusicPlayer } from '@/types/music-player';

// Perceptually linear scale (Stevens' power law): perceived loudness is
// proportional to amplitude^0.6, so amplitude = slider^(1/0.6) ≈ slider^1.67
// makes the slider feel linear — 50% sounds half as loud, 25% a quarter.
const DEFAULT_EXPONENT = 5 / 3;
const MIN_EXPONENT = 1;
const MAX_EXPONENT = 3;

let currentExponent = DEFAULT_EXPONENT;

const clampExponent = (exponent: number): number =>
  Number.isFinite(exponent)
    ? Math.min(MAX_EXPONENT, Math.max(MIN_EXPONENT, exponent))
    : DEFAULT_EXPONENT;

const toPerceptualGain = (volume: number): number => {
  if (!Number.isFinite(volume) || volume <= 0) return 0;
  if (volume >= 1) return 1;
  return volume ** currentExponent;
};

const fromPerceptualGain = (gain: number): number => {
  if (!Number.isFinite(gain) || gain <= 0) return 0;
  if (gain >= 1) return 1;
  return gain ** (1 / currentExponent);
};

export default createPlugin({
  name: () => t('plugins.exponential-volume.name'),
  description: () => t('plugins.exponential-volume.description'),
  restartNeeded: false,
  config: {
    enabled: false,
    /**
     * Power-law exponent of the volume curve:
     * 1 = linear, 5/3 ≈ 1.67 = perceptually linear, 3 = VLC/mpv-like.
     */
    exponent: DEFAULT_EXPONENT,
  },
  menu: ({ getConfig, setConfig, window }) => [
    {
      label: t('plugins.exponential-volume.menu.curve-exponent'),
      type: 'normal',
      async click() {
        const config = await getConfig();

        const res = (await prompt(
          {
            title: t('plugins.exponential-volume.prompt.curve-exponent.title'),
            type: 'multiInput',
            multiInputOptions: [
              {
                label: t(
                  'plugins.exponential-volume.prompt.curve-exponent.label',
                ),
                inputAttrs: {
                  type: 'number',
                  required: true,
                  min: String(MIN_EXPONENT),
                  max: String(MAX_EXPONENT),
                  step: '0.01',
                },
                value: config.exponent ?? DEFAULT_EXPONENT,
              },
            ],
            width: 420,
            ...promptOptions(),
          },
          window,
        ).catch(console.error)) as [string] | undefined;

        if (!res) return;

        const exponent = clampExponent(Number(res[0]));
        await setConfig({ ...config, exponent });
      },
    },
  ],
  renderer: {
    originalDescriptor: undefined as PropertyDescriptor | undefined,
    storedOriginalVolumes: new WeakMap<HTMLMediaElement, number>(),
    lastSource: null as MediaElementAudioSourceNode | null,
    lastContext: null as AudioContext | null,
    gainNode: null as GainNode | null,
    audioCanPlayHandler: null as
      | ((event: CustomEvent<Compressor>) => void)
      | null,

    async onPlayerApiReady(
      playerApi: MusicPlayer,
      context: RendererContext<{ enabled: boolean; exponent: number }>,
    ) {
      const config = await context.getConfig();
      currentExponent = clampExponent(config.exponent);

      const video = document.querySelector<HTMLMediaElement>('video');
      const descriptor =
        this.originalDescriptor ??
        Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, 'volume');
      if (!descriptor) return;
      this.originalDescriptor = descriptor;

      // Capture the current linear volume before redefining the accessor so
      // initial playback does not jump up from inverse-curve conversion.
      if (video) {
        const currentNative =
          (descriptor.get?.call(video) as number | undefined) ??
          playerApi.getVolume() / 100;
        this.storedOriginalVolumes.set(video, currentNative);
      }

      const storedOriginalVolumes = this.storedOriginalVolumes;
      const getChainState = () => ({
        gainNode: this.gainNode,
        audioContext: this.lastContext,
        mainVideo: document.querySelector<HTMLMediaElement>('video'),
      });

      Object.defineProperty(HTMLMediaElement.prototype, 'volume', {
        configurable: true,
        enumerable: descriptor.enumerable ?? true,
        get(this: HTMLMediaElement) {
          const stored = storedOriginalVolumes.get(this);
          if (stored !== undefined) return stored;

          const nativeVol = (descriptor.get?.call(this) as number) ?? 0;
          return fromPerceptualGain(nativeVol);
        },
        set(this: HTMLMediaElement, originalVolume: number) {
          const clamped = Number.isFinite(originalVolume)
            ? Math.min(1, Math.max(0, originalVolume))
            : 0;
          storedOriginalVolumes.set(this, clamped);

          const gain = toPerceptualGain(clamped);
          const { gainNode, audioContext, mainVideo } = getChainState();
          if (gainNode && audioContext && this === mainVideo) {
            descriptor.set?.call(this, clamped > 0 ? 1 : 0);
            gainNode.gain.setTargetAtTime(
              gain,
              audioContext.currentTime,
              0.015,
            );
          } else {
            descriptor.set?.call(this, gain);
          }
        },
      });

      this.audioCanPlayHandler = ({
        detail: { audioSource, audioContext },
      }: CustomEvent<Compressor>) => {
        if (this.lastContext !== audioContext || !this.gainNode) {
          this.gainNode = audioContext.createGain();
        }
        this.lastSource = audioSource;
        this.lastContext = audioContext;

        const targetVideo = document.querySelector<HTMLMediaElement>('video');
        const currentVol =
          (targetVideo && storedOriginalVolumes.get(targetVideo)) ??
          playerApi.getVolume() / 100;

        this.gainNode.gain.setValueAtTime(
          toPerceptualGain(currentVol),
          audioContext.currentTime,
        );
        setAudioChainSegment(
          audioSource,
          audioContext,
          'exponential-volume',
          this.gainNode,
          this.gainNode,
          100,
        );
        if (targetVideo) {
          descriptor.set?.call(targetVideo, currentVol > 0 ? 1 : 0);
        }
      };

      document.addEventListener(
        'peard:audio-can-play',
        this.audioCanPlayHandler as EventListener,
        { passive: true },
      );

      if (video) {
        const initial = storedOriginalVolumes.get(video) ?? 1;
        descriptor.set?.call(video, toPerceptualGain(initial));
      }
    },

    onConfigChange(newConfig: { enabled: boolean; exponent: number }) {
      currentExponent = clampExponent(newConfig.exponent);

      // Re-apply the current volume through the overridden setter so the
      // new curve takes effect immediately.
      const video = document.querySelector<HTMLMediaElement>('video');
      const stored = video ? this.storedOriginalVolumes.get(video) : undefined;
      if (video && stored !== undefined) {
        video.volume = stored;
      }
    },

    stop() {
      if (this.audioCanPlayHandler) {
        document.removeEventListener(
          'peard:audio-can-play',
          this.audioCanPlayHandler as EventListener,
        );
        this.audioCanPlayHandler = null;
      }

      if (this.lastSource && this.lastContext) {
        setAudioChainSegment(
          this.lastSource,
          this.lastContext,
          'exponential-volume',
        );
      }
      this.gainNode = null;
      this.lastSource = null;
      this.lastContext = null;

      const video = document.querySelector<HTMLMediaElement>('video');
      const restoredVol = video
        ? this.storedOriginalVolumes.get(video)
        : undefined;

      if (this.originalDescriptor) {
        Object.defineProperty(
          HTMLMediaElement.prototype,
          'volume',
          this.originalDescriptor,
        );
        if (video && restoredVol !== undefined) {
          this.originalDescriptor.set?.call(video, restoredVol);
        }
        this.originalDescriptor = undefined;
      }
    },
  },
});
