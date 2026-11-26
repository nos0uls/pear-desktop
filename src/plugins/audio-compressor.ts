import { t } from '@/i18n';
import { setAudioChainSegment } from '@/plugins/utils/renderer';
import { type MusicPlayer } from '@/types/music-player';
import { createPlugin } from '@/utils';

const createCompressorNode = (
  audioContext: AudioContext,
): DynamicsCompressorNode => {
  const compressor = audioContext.createDynamicsCompressor();

  compressor.threshold.value = -50;
  compressor.ratio.value = 12;
  compressor.knee.value = 40;
  compressor.attack.value = 0;
  compressor.release.value = 0.25;

  return compressor;
};

class Storage {
  lastSource: MediaElementAudioSourceNode | null = null;
  lastContext: AudioContext | null = null;
  lastCompressor: DynamicsCompressorNode | null = null;

  connectToCompressor = (
    source: MediaElementAudioSourceNode | null = null,
    audioContext: AudioContext | null = null,
    compressor: DynamicsCompressorNode | null = null,
  ): boolean => {
    if (!(source && audioContext && compressor)) return false;

    this.lastSource = source;
    this.lastContext = audioContext;
    this.lastCompressor = compressor;

    try {
      // Splice the compressor into the shared serial chain
      // (source → … → compressor → destination) instead of wiring it in
      // parallel to the dry path — parallel wiring sums signals and clips
      setAudioChainSegment(
        source,
        audioContext,
        'audio-compressor',
        compressor,
        compressor,
        20,
      );
      return true;
    } catch (error) {
      console.error('connectToCompressor failed', error);
      return false;
    }
  };

  disconnectCompressor = (): boolean => {
    const source = this.lastSource;
    const audioContext = this.lastContext;
    if (!(source && audioContext)) return false;

    setAudioChainSegment(source, audioContext, 'audio-compressor');
    return true;
  };
}

const storage = new Storage();

const audioCanPlayHandler = ({
  detail: { audioSource, audioContext },
}: CustomEvent<Compressor>) => {
  storage.connectToCompressor(
    audioSource,
    audioContext,
    createCompressorNode(audioContext),
  );
};

const ensureAudioContextLoad = (playerApi: MusicPlayer) => {
  const videoDetails = playerApi.getPlayerResponse()?.videoDetails;
  if (
    !videoDetails ||
    playerApi.getPlayerState() !== 1 ||
    storage.lastContext
  ) {
    return;
  }

  playerApi.loadVideoById(
    videoDetails.videoId,
    playerApi.getCurrentTime(),
    playerApi.getUserPlaybackQualityPreference(),
  );
};

export default createPlugin({
  name: () => t('plugins.audio-compressor.name'),
  description: () => t('plugins.audio-compressor.description'),

  renderer: {
    onPlayerApiReady(playerApi) {
      ensureAudioContextLoad(playerApi);
    },

    start() {
      document.addEventListener('peard:audio-can-play', audioCanPlayHandler, {
        passive: true,
      });
      storage.connectToCompressor(
        storage.lastSource,
        storage.lastContext,
        storage.lastCompressor,
      );
    },

    stop() {
      document.removeEventListener('peard:audio-can-play', audioCanPlayHandler);
      storage.disconnectCompressor();
    },
  },
});
