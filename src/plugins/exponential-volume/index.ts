import { t } from '@/i18n';
import { setAudioChainSegment } from '@/plugins/utils/renderer';
import { createPlugin } from '@/utils';

import type { MusicPlayer } from '@/types/music-player';

// Perceptual logarithmic scale: slider 0..1 maps linearly in dB over
// [-DYNAMIC_RANGE_DB, 0] dB, with 0 mapped to exact silence (0).
const DYNAMIC_RANGE_DB = 50;

const toLogGain = (volume: number): number => {
  if (!Number.isFinite(volume) || volume <= 0) return 0;
  if (volume >= 1) return 1;
  return 10 ** ((-DYNAMIC_RANGE_DB * (1 - volume)) / 20);
};

const fromLogGain = (gain: number): number => {
  if (!Number.isFinite(gain) || gain <= 0) return 0;
  if (gain >= 1) return 1;
  const dbOffset = (20 * Math.log10(gain)) / DYNAMIC_RANGE_DB;
  return Math.max(0, 1 + dbOffset);
};

export default createPlugin({
  name: () => t('plugins.exponential-volume.name'),
  description: () => t('plugins.exponential-volume.description'),
  restartNeeded: false,
  config: {
    enabled: false,
  },
  renderer: {
    originalDescriptor: undefined as PropertyDescriptor | undefined,
    storedOriginalVolumes: new WeakMap<HTMLMediaElement, number>(),
    lastSource: null as MediaElementAudioSourceNode | null,
    lastContext: null as AudioContext | null,
    gainNode: null as GainNode | null,
    audioCanPlayHandler: null as
      | ((event: CustomEvent<Compressor>) => void)
      | null,

    onPlayerApiReady(playerApi: MusicPlayer) {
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
          return fromLogGain(nativeVol);
        },
        set(this: HTMLMediaElement, originalVolume: number) {
          const clamped = Number.isFinite(originalVolume)
            ? Math.min(1, Math.max(0, originalVolume))
            : 0;
          storedOriginalVolumes.set(this, clamped);

          const gain = toLogGain(clamped);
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
          toLogGain(currentVol),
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
        descriptor.set?.call(video, toLogGain(initial));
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
