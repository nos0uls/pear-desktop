import { t } from '@/i18n';
import { setAudioChainSegment } from '@/plugins/utils/renderer';
import { createPlugin } from '@/utils';

import {
  defaultPresets,
  presetConfigs,
  type Preset,
  type FilterConfig,
} from './presets';

import type { MenuTemplate } from '@/menu';
import type { MenuContext } from '@/types/contexts';
import type { MusicPlayer } from '@/types/music-player';

export type EqualizerPluginConfig = {
  enabled: boolean;
  filters: FilterConfig[];
  presets: { [preset in Preset]: boolean };
};

let appliedFilters: BiquadFilterNode[] = [];
let chainSource: MediaElementAudioSourceNode | null = null;
let chainContext: AudioContext | null = null;
let currentConfig: EqualizerPluginConfig | null = null;

const applyFilters = () => {
  // Rebuild from scratch — the chain segment is replaced by id and stale
  // filter nodes must not linger between rebuilds
  appliedFilters.forEach((filter) => filter.disconnect());
  appliedFilters = [];

  const config = currentConfig;
  if (!chainSource || !chainContext || !config) return;

  const filtersToApply = config.filters.concat(
    defaultPresets
      .filter((preset) => config.presets[preset])
      .map((preset) => presetConfigs[preset]),
  );

  appliedFilters = filtersToApply.map((filter) => {
    const biquadFilter = chainContext!.createBiquadFilter();
    biquadFilter.type = filter.type;
    biquadFilter.frequency.value = filter.frequency; // filter frequency in Hz
    biquadFilter.Q.value = filter.Q;
    biquadFilter.gain.value = filter.gain; // filter gain in dB
    return biquadFilter;
  });

  if (appliedFilters.length === 0) {
    setAudioChainSegment(chainSource, chainContext, 'equalizer');
    return;
  }

  // Wire the filters in series instead of each in parallel to the
  // destination — parallel paths used to sum with the dry signal
  // (+6 dB per filter) and clip
  for (let i = 1; i < appliedFilters.length; i++) {
    appliedFilters[i - 1].connect(appliedFilters[i]);
  }

  setAudioChainSegment(
    chainSource,
    chainContext,
    'equalizer',
    appliedFilters[0],
    appliedFilters[appliedFilters.length - 1],
    10,
  );
};

const audioCanPlayListener = ({
  detail: { audioSource, audioContext },
}: CustomEvent<Compressor>) => {
  chainSource = audioSource;
  chainContext = audioContext;
  applyFilters();
};

export default createPlugin({
  name: () => t('plugins.equalizer.name'),
  description: () => t('plugins.equalizer.description'),
  restartNeeded: false,
  addedVersion: '3.7.X',
  config: {
    enabled: false,
    filters: [],
    presets: { 'bass-booster': false },
  } as EqualizerPluginConfig,
  menu: async ({
    getConfig,
    setConfig,
  }: MenuContext<EqualizerPluginConfig>): Promise<MenuTemplate> => {
    const config = await getConfig();

    return [
      {
        label: t('plugins.equalizer.menu.presets.label'),
        type: 'submenu',
        submenu: defaultPresets.map((preset) => ({
          label: t(`plugins.equalizer.menu.presets.list.${preset}`),
          type: 'radio',
          checked: config.presets[preset],
          click() {
            setConfig({
              presets: { ...config.presets, [preset]: !config.presets[preset] },
            });
          },
        })),
      },
    ];
  },
  renderer: {
    onPlayerApiReady(playerApi: MusicPlayer) {
      // Enabled mid-track: no can-play event until the next track —
      // reload the current one so the chain picks it up immediately
      const videoDetails = playerApi.getPlayerResponse()?.videoDetails;
      if (videoDetails && playerApi.getPlayerState() === 1 && !chainContext) {
        playerApi.loadVideoById(
          videoDetails.videoId,
          playerApi.getCurrentTime(),
          playerApi.getUserPlaybackQualityPreference(),
        );
      }
    },
    async start({ getConfig }) {
      currentConfig = await getConfig();
      document.addEventListener('peard:audio-can-play', audioCanPlayListener, {
        passive: true,
      });
      // chainSource/chainContext survive stop() — re-enable applies the
      // segment right away instead of waiting for the next track
      applyFilters();
    },
    stop() {
      document.removeEventListener(
        'peard:audio-can-play',
        audioCanPlayListener,
      );

      if (chainSource && chainContext) {
        setAudioChainSegment(chainSource, chainContext, 'equalizer');
      }
      appliedFilters.forEach((filter) => filter.disconnect());
      appliedFilters = [];
      currentConfig = null;
    },
    onConfigChange(config) {
      currentConfig = config;
      applyFilters();
    },
  },
});
