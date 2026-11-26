import { createSignal, Show } from 'solid-js';
import { render } from 'solid-js/web';

import { t } from '@/i18n';
import { createAddToToastAction } from '@/plugins/utils/renderer';
import { createRenderer } from '@/utils';

import { CaptionsSettingButton } from './templates/captions-settings-template';

import type { MusicPlayer } from '@/types/music-player';
import type { AppElement } from '@/types/queue';

export interface LanguageOptions {
  displayName: string;
  id: string | null;
  is_default: boolean;
  is_servable: boolean;
  is_translateable: boolean;
  kind: string;
  languageCode: string; // 2 length
  languageName: string;
  name: string | null;
  vss_id: string;
}

export interface CaptionsSelectorConfig {
  enabled: boolean;
  disableCaptions: boolean;
  autoload: boolean;
  lastCaptionsCode: string;
}

const [hidden, setHidden] = createSignal(false);

export default createRenderer<
  {
    captionsSettingsButton?: HTMLElement;
    captionTrackList: LanguageOptions[] | null;
    api: MusicPlayer | null;
    config: CaptionsSelectorConfig | null;
    videoChangeListener: () => void;
    dispose?: () => void;
    generation: number;
  },
  CaptionsSelectorConfig
>({
  captionTrackList: null,
  api: null,
  config: null,
  generation: 0,
  videoChangeListener() {
    // Generation counter: a timeout scheduled before stop() must not fire
    // into the stopped plugin — it would re-enable captions on a stale api
    const generation = this.generation;
    const isAlive = () =>
      this.generation === generation && this.api && this.config;

    if (this.config?.disableCaptions) {
      setTimeout(() => {
        if (isAlive()) this.api!.unloadModule('captions');
      }, 100);
      setHidden(true);
      return;
    }

    this.api?.loadModule('captions');

    setTimeout(() => {
      if (!isAlive()) return;
      this.captionTrackList =
        this.api!.getOption('captions', 'tracklist') ?? [];

      if (this.config!.autoload && this.config!.lastCaptionsCode) {
        this.api?.setOption('captions', 'track', {
          languageCode: this.config!.lastCaptionsCode,
        });
      }

      setHidden(!this.captionTrackList?.length);
    }, 250);
  },
  async start({ getConfig }) {
    this.config = await getConfig();
  },
  stop() {
    // Invalidate pending videoChangeListener timeouts before unloading —
    // they check the generation before touching the api
    this.generation++;
    this.api?.unloadModule('captions');
    document
      .querySelector('video')
      ?.removeEventListener('peard:src-changed', this.videoChangeListener);
    // Disposing the render root removes the button from .right-controls-buttons
    this.dispose?.();
    this.dispose = undefined;
    this.captionsSettingsButton = undefined;
  },
  onPlayerApiReady(playerApi, { ipc, setConfig }) {
    this.api = playerApi;

    const controlsHost = document.querySelector('.right-controls-buttons');
    if (!controlsHost) {
      // YouTube layout changed — degrade to a no-op instead of throwing out
      // of the plugin lifecycle
      console.warn(
        '[YTMusic] [captions-selector] .right-controls-buttons not found, button not injected',
      );
      return;
    }

    this.dispose = render(
      () => (
        <Show when={!hidden()}>
          <CaptionsSettingButton
            label={t('plugins.captions-selector.templates.title')}
            onClick={async () => {
              const appApi = document.querySelector<AppElement>('ytmusic-app');

              if (this.captionTrackList?.length) {
                const currentCaptionTrack =
                  playerApi.getOption<LanguageOptions>('captions', 'track');

                let currentIndex = currentCaptionTrack
                  ? this.captionTrackList.indexOf(
                      this.captionTrackList.find(
                        (track) =>
                          track.languageCode ===
                          currentCaptionTrack.languageCode,
                      )!,
                    )
                  : null;

                const captionLabels = [
                  ...this.captionTrackList.map((track) => track.displayName),
                  'None',
                ];

                currentIndex = (await ipc.invoke(
                  'peard:captions-selector',
                  captionLabels,
                  currentIndex,
                )) as number;
                if (currentIndex === null) {
                  return;
                }

                const newCaptions = this.captionTrackList[currentIndex];
                setConfig({ lastCaptionsCode: newCaptions?.languageCode });
                if (newCaptions) {
                  playerApi.setOption('captions', 'track', {
                    languageCode: newCaptions.languageCode,
                  });
                  appApi?.handleAddToToastAction?.(
                    createAddToToastAction(
                      t('plugins.captions-selector.toast.caption-changed', {
                        language: newCaptions.displayName,
                      }),
                    ),
                  );
                } else {
                  playerApi.setOption('captions', 'track', {});
                  appApi?.handleAddToToastAction?.(
                    createAddToToastAction(
                      t('plugins.captions-selector.toast.caption-disabled'),
                    ),
                  );
                }

                setTimeout(() => playerApi.playVideo());
              } else {
                appApi?.handleAddToToastAction?.(
                  createAddToToastAction(
                    t('plugins.captions-selector.toast.no-captions'),
                  ),
                );
              }
            }}
            ref={(el) => (this.captionsSettingsButton = el)}
          />
        </Show>
      ),
      controlsHost,
    );

    this.captionTrackList =
      this.api.getOption<LanguageOptions[]>('captions', 'tracklist') ?? [];

    document
      .querySelector('video')
      ?.addEventListener('peard:src-changed', this.videoChangeListener);
  },
  onConfigChange(newConfig) {
    this.config = newConfig;
  },
});
