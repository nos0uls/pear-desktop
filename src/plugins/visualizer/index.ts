import { t } from '@/i18n';
import { createPlugin } from '@/utils';

import emptyStyle from './empty-player.css?inline';
import { type Visualizer } from './visualizers/visualizer';

// The visualizer engines are heavy (butterchurn + presets alone are ~1MB) and
// this plugin is disabled by default — load the selected engine's chunk only
// when a visualizer is actually created, not at app startup
const visualizerLoaders = {
  butterchurn: () => import('./visualizers/butterchurn').then((m) => m.default),
  vudio: () => import('./visualizers/vudio').then((m) => m.default),
  wave: () => import('./visualizers/wave').then((m) => m.default),
} as const;

type VisualizerConstructor = new (
  audioContext: AudioContext,
  audioSource: MediaElementAudioSourceNode,
  canvas: HTMLCanvasElement,
  audioNode: GainNode,
  stream: MediaStream,
  config: VisualizerPluginConfig,
) => Visualizer;

type WaveColor = {
  gradient: string[];
  rotate?: number;
};

export type VisualizerPluginConfig = {
  enabled: boolean;
  type: 'butterchurn' | 'vudio' | 'wave';
  butterchurn: {
    preset: string;
    blendTimeInSeconds: number;
  };
  vudio: {
    effect: string;
    accuracy: number;
    lighting: {
      maxHeight: number;
      maxSize: number;
      lineWidth: number;
      color: string;
      shadowBlur: number;
      shadowColor: string;
      fadeSide: boolean;
      prettify: boolean;
      horizontalAlign: string;
      verticalAlign: string;
      dottify: boolean;
    };
  };
  wave: {
    animations: {
      type: string;
      config: {
        bottom?: boolean;
        top?: boolean;
        count?: number;
        cubeHeight?: number;
        lineWidth?: number;
        diameter?: number;
        fillColor?: string | WaveColor;
        lineColor?: string | WaveColor;
        radius?: number;
        frequencyBand?: string;
      };
    }[];
  };
};

type RenderProps = {
  visualizerInstance: Visualizer | null;
  audioContext: AudioContext | null;
  audioSource: MediaElementAudioSourceNode | null;
  gainNode: GainNode | null;
  observer: ResizeObserver | null;
  audioCanPlayListener: ((e: CustomEvent<Compressor>) => void) | null;
};

export default createPlugin({
  name: () => t('plugins.visualizer.name'),
  description: () => t('plugins.visualizer.description'),
  restartNeeded: false,
  config: {
    enabled: false,
    type: 'butterchurn',
    // Config per visualizer
    butterchurn: {
      preset: 'martin [shadow harlequins shape code] - fata morgana',
      blendTimeInSeconds: 2.7,
    },
    vudio: {
      effect: 'lighting',
      accuracy: 128,
      lighting: {
        maxHeight: 160,
        maxSize: 12,
        lineWidth: 1,
        color: '#49f3f7',
        shadowBlur: 2,
        shadowColor: 'rgba(244,244,244,.5)',
        fadeSide: true,
        prettify: false,
        horizontalAlign: 'center',
        verticalAlign: 'middle',
        dottify: true,
      },
    },
    wave: {
      animations: [
        {
          type: 'Cubes',
          config: {
            bottom: true,
            count: 30,
            cubeHeight: 5,
            fillColor: { gradient: ['#FAD961', '#F76B1C'] },
            lineColor: 'rgba(0,0,0,0)',
            radius: 20,
          },
        },
        {
          type: 'Cubes',
          config: {
            top: true,
            count: 12,
            cubeHeight: 5,
            fillColor: { gradient: ['#FAD961', '#F76B1C'] },
            lineColor: 'rgba(0,0,0,0)',
            radius: 10,
          },
        },
        {
          type: 'Circles',
          config: {
            lineColor: {
              gradient: ['#FAD961', '#FAD961', '#F76B1C'],
              rotate: 90,
            },
            lineWidth: 4,
            diameter: 20,
            count: 10,
            frequencyBand: 'base',
          },
        },
      ],
    },
  } as VisualizerPluginConfig,
  stylesheets: [emptyStyle],
  menu: async ({ getConfig, setConfig }) => {
    const config = await getConfig();
    const visualizerTypes = ['butterchurn', 'vudio', 'wave'] as const; // For bundling

    return [
      {
        label: t('plugins.visualizer.menu.visualizer-type'),
        submenu: visualizerTypes.map((visualizerType) => ({
          label: visualizerType,
          type: 'radio',
          checked: config.type === visualizerType,
          click() {
            setConfig({ type: visualizerType });
          },
        })),
      },
    ];
  },

  renderer: {
    props: {
      visualizerInstance: null,
      audioContext: null,
      audioSource: null,
      gainNode: null,
      observer: null,
      audioCanPlayListener: null,
    } as RenderProps,

    async createVisualizer(
      this: { props: RenderProps },
      config: VisualizerPluginConfig,
    ) {
      this.props.visualizerInstance?.destroy();
      this.props.visualizerInstance = null;
      this.props.gainNode?.disconnect();
      this.props.gainNode = null;
      this.props.observer?.disconnect();
      this.props.observer = null;

      if (!this.props.audioContext || !this.props.audioSource) return;
      if (!config.enabled) return;

      const video = document.querySelector<
        HTMLVideoElement & { captureStream(): MediaStream }
      >('video');
      if (!video) {
        return;
      }

      const visualizerContainer =
        document.querySelector<HTMLElement>('#player');
      if (!visualizerContainer) {
        return;
      }

      let canvas = document.querySelector<HTMLCanvasElement>('#visualizer');
      if (!canvas) {
        canvas = document.createElement('canvas');
        canvas.id = 'visualizer';
        visualizerContainer?.prepend(canvas);
      }

      const gainNode = this.props.audioContext.createGain();
      gainNode.gain.value = 1.25;
      this.props.audioSource.connect(gainNode);
      this.props.gainNode = gainNode;

      let visualizerType: VisualizerConstructor;
      try {
        visualizerType = (await visualizerLoaders[
          config.type
        ]()) as VisualizerConstructor;
      } catch (error) {
        console.error(
          '[YTMusic] [visualizer] failed to load visualizer engine chunk:',
          error,
        );
        return;
      }

      this.props.visualizerInstance = new visualizerType(
        this.props.audioContext,
        this.props.audioSource,
        canvas,
        gainNode,
        video.captureStream(),
        config,
      );

      const resizeVisualizer = () => {
        if (canvas && visualizerContainer) {
          const { width, height } =
            window.getComputedStyle(visualizerContainer);
          canvas.width = Math.ceil(parseFloat(width));
          canvas.height = Math.ceil(parseFloat(height));
        }
        this.props.visualizerInstance?.resize(canvas.width, canvas.height);
      };
      resizeVisualizer();

      this.props.observer = new ResizeObserver(resizeVisualizer);
      this.props.observer.observe(visualizerContainer);
    },

    onConfigChange(newConfig) {
      this.createVisualizer(newConfig).catch((error: unknown) =>
        console.error('[YTMusic] [visualizer] createVisualizer failed:', error),
      );
    },

    onPlayerApiReady(_, { getConfig }) {
      this.props.audioCanPlayListener = async (e: CustomEvent<Compressor>) => {
        this.props.audioContext = e.detail.audioContext;
        this.props.audioSource = e.detail.audioSource;
        try {
          await this.createVisualizer(await getConfig());
        } catch (error) {
          console.error(
            '[YTMusic] [visualizer] createVisualizer failed:',
            error,
          );
        }
      };
      document.addEventListener(
        'peard:audio-can-play',
        this.props.audioCanPlayListener,
        { passive: true },
      );
    },

    stop() {
      this.props.visualizerInstance?.destroy();
      this.props.visualizerInstance = null;
      this.props.observer?.disconnect();
      this.props.observer = null;
      this.props.gainNode?.disconnect();
      this.props.gainNode = null;
      this.props.audioContext = null;
      this.props.audioSource = null;
      if (this.props.audioCanPlayListener) {
        document.removeEventListener(
          'peard:audio-can-play',
          this.props.audioCanPlayListener,
        );
        this.props.audioCanPlayListener = null;
      }
      document.querySelector<HTMLCanvasElement>('#visualizer')?.remove();
    },
  },
});
