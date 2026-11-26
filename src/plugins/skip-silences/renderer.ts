import type { SkipSilencesPluginConfig } from './index';
import type { RendererContext } from '@/types/contexts';

let config: SkipSilencesPluginConfig;

let isSilent = false;
let hasAudioStarted = false;

const smoothing = 0.1;
const threshold = -100; // DB (-100 = absolute silence, 0 = loudest)
const interval = 50; // Ms — 2ms used to run an FFT analysis ~500x/s non-stop
const history = 10;
const speakingHistory = Array.from({ length: history }).fill(0) as number[];

let loopActive = false;
let disconnectAnalyser: (() => void) | undefined;
let currentAnalyser:
  | { analyser: AnalyserNode; fftBins: Float32Array<ArrayBuffer> }
  | undefined;
let listenedVideo: HTMLVideoElement | null = null;

const getMaxVolume = (
  analyser: AnalyserNode,
  fftBins: Float32Array<ArrayBuffer>,
) => {
  let maxVolume = Number.NEGATIVE_INFINITY;
  analyser.getFloatFrequencyData(fftBins);

  for (let i = 4, ii = fftBins.length; i < ii; i++) {
    if (fftBins[i] > maxVolume && fftBins[i] < 0) {
      maxVolume = fftBins[i];
    }
  }

  return maxVolume;
};

const skipSilence = () => {
  if (config.onlySkipBeginning && hasAudioStarted) {
    return;
  }

  const video = document.querySelector('video');
  if (isSilent && video && !video.paused) {
    video.currentTime += 0.2; // In s
  }
};

const onPlayOrSeek = () => {
  hasAudioStarted = false;
  skipSilence();
};

const analysisLoop = () => {
  if (!loopActive) return;

  setTimeout(() => {
    const video = document.querySelector('video');

    // Skip the FFT pass entirely while nothing audible can be playing —
    // the analyser is the expensive part, and a paused/muted player must
    // not pollute the silence history with fake "silent" samples
    if (
      !currentAnalyser ||
      !video ||
      video.paused ||
      video.seeking ||
      video.ended ||
      video.muted ||
      video.volume === 0
    ) {
      analysisLoop();
      return;
    }

    const currentVolume = getMaxVolume(
      currentAnalyser.analyser,
      currentAnalyser.fftBins,
    );

    let history = 0;
    if (currentVolume > threshold && isSilent) {
      // Trigger quickly, short history
      for (
        let i = speakingHistory.length - 3;
        i < speakingHistory.length;
        i++
      ) {
        history += speakingHistory[i];
      }

      if (history >= 2) {
        // Not silent
        isSilent = false;
        hasAudioStarted = true;
      }
    } else if (currentVolume < threshold && !isSilent) {
      for (const element of speakingHistory) {
        history += element;
      }

      if (history == 0) {
        // Silent
        isSilent = true;
        skipSilence();
      }
    }

    speakingHistory.shift();
    speakingHistory.push(Number(currentVolume > threshold));

    analysisLoop();
  }, interval);
};

const audioCanPlayListener = (e: CustomEvent<Compressor>) => {
  const video = document.querySelector('video');
  const { audioContext } = e.detail;
  const sourceNode = e.detail.audioSource;

  // Use an audio analyser similar to Hark
  // https://github.com/otalk/hark/blob/master/hark.bundle.js
  const analyser = audioContext.createAnalyser();
  analyser.fftSize = 512;
  analyser.smoothingTimeConstant = smoothing;
  const fftBins = new Float32Array(analyser.frequencyBinCount);

  sourceNode.connect(analyser);

  // A new analyser + loop used to be created on EVERY track — old loops and
  // nodes accumulated forever. Keep a single loop running per session.
  disconnectAnalyser?.();
  disconnectAnalyser = () => {
    try {
      sourceNode.disconnect(analyser);
    } catch {
      // already disconnected
    }
  };
  currentAnalyser = { analyser, fftBins };

  if (!loopActive) {
    loopActive = true;
    analysisLoop();
  }

  // The <video> element can be replaced between tracks — re-attach the
  // listeners without ever stacking duplicates (each extra 'seeked'
  // listener multiplied the skip step)
  if (video !== listenedVideo) {
    listenedVideo?.removeEventListener('play', onPlayOrSeek);
    listenedVideo?.removeEventListener('seeked', onPlayOrSeek);
    video?.addEventListener('play', onPlayOrSeek);
    video?.addEventListener('seeked', onPlayOrSeek);
    listenedVideo = video;
  }
};

export const onRendererLoad = async ({
  getConfig,
}: RendererContext<SkipSilencesPluginConfig>) => {
  config = await getConfig();

  document.addEventListener('peard:audio-can-play', audioCanPlayListener, {
    passive: true,
  });
};

export const onRendererUnload = () => {
  document.removeEventListener('peard:audio-can-play', audioCanPlayListener);

  loopActive = false;
  disconnectAnalyser?.();
  disconnectAnalyser = undefined;
  currentAnalyser = undefined;

  listenedVideo?.removeEventListener('play', onPlayOrSeek);
  listenedVideo?.removeEventListener('seeked', onPlayOrSeek);
  listenedVideo = null;

  isSilent = false;
  hasAudioStarted = false;
  speakingHistory.fill(0);
};
