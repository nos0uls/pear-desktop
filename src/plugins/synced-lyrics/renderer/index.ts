import { createRenderer } from '@/utils';
import { waitForElement } from '@/utils/wait-for-element';

import { disposeReactiveRoot } from './reactive-root';
import { isVisible, setConfig, setCurrentTime } from './renderer';
import { fetchLyrics } from './store';
import { lyricsTabSeen, selectors, tabStates } from './utils';

import { _ytAPI, setCrypto, setNetFetch, setYtAPI } from '../providers/env';

import type { SyncedLyricsPluginConfig } from '../types';
import type { SongInfo } from '@/providers/song-info';
import type { RendererContext } from '@/types/contexts';
import type { MusicPlayer } from '@/types/music-player';

// Re-exported for renderer components that still import it from here
export { _ytAPI };

export const renderer = createRenderer<
  {
    observerCallback: MutationCallback;
    observer?: MutationObserver;
    videoDataChange: () => Promise<void>;
    updateTimestampInterval?: NodeJS.Timeout | string | number;
    songInfoListener?: (event: unknown, info: SongInfo) => void;
    waitAbortController?: AbortController;
  },
  SyncedLyricsPluginConfig
>({
  onConfigChange(newConfig) {
    setConfig(newConfig);
  },

  observerCallback(mutations: MutationRecord[]) {
    for (const mutation of mutations) {
      const header = mutation.target as HTMLElement;

      switch (mutation.attributeName) {
        case 'disabled':
          header.removeAttribute('disabled');
          break;
        case 'aria-selected':
          tabStates[header.ariaSelected ?? 'false']();
          break;
      }
    }
  },

  async onPlayerApiReady(api: MusicPlayer) {
    setYtAPI(api);

    api.addEventListener('videodatachange', this.videoDataChange);

    await this.videoDataChange();
  },
  async videoDataChange() {
    if (!this.updateTimestampInterval) {
      this.updateTimestampInterval = setInterval(() => {
        if (!isVisible()) return;
        setCurrentTime((_ytAPI?.getCurrentTime() ?? 0) * 1000);
      }, 100);
    }

    // prettier-ignore
    this.observer ??= new MutationObserver(this.observerCallback);
    this.observer.disconnect();

    // Cancel the previous wait: overlapping videoDataChange calls would
    // otherwise stack polling promises that never resolve when the lyrics
    // tab is absent — one lingering 1s timer per track change
    this.waitAbortController?.abort();
    const abortController = new AbortController();
    this.waitAbortController = abortController;

    // Force the lyrics tab to be enabled at all times.
    const header = await waitForElement<HTMLElement>(selectors.head, {
      signal: abortController.signal,
    });
    if (!header) {
      // Aborted by a newer videoDataChange (or stop) — that call owns the
      // observer now
      return;
    }
    if (this.waitAbortController !== abortController) {
      return;
    }

    header.removeAttribute('disabled');
    tabStates[header.ariaSelected ?? 'false']();

    this.observer.observe(header, { attributes: true });
    header.removeAttribute('disabled');
  },

  async start(ctx: RendererContext<SyncedLyricsPluginConfig>) {
    setNetFetch(ctx.ipc.invoke.bind(ctx.ipc, 'synced-lyrics:fetch'));
    setCrypto(ctx.ipc.invoke.bind(ctx.ipc, 'synced-lyrics:crypto'));

    setConfig(await ctx.getConfig());

    this.songInfoListener = (_event: unknown, info: SongInfo) => {
      // Don't hit all lyric providers until the lyrics tab is actually opened
      if (lyricsTabSeen) fetchLyrics(info);
    };
    window.ipcRenderer.on('peard:update-song-info', this.songInfoListener);
  },

  stop() {
    if (this.updateTimestampInterval) {
      clearInterval(this.updateTimestampInterval as NodeJS.Timeout);
      this.updateTimestampInterval = undefined;
    }
    this.waitAbortController?.abort();
    this.waitAbortController = undefined;
    this.observer?.disconnect();
    _ytAPI?.removeEventListener('videodatachange', this.videoDataChange);
    setYtAPI(null);
    if (this.songInfoListener) {
      window.ipcRenderer.removeListener(
        'peard:update-song-info',
        this.songInfoListener,
      );
      this.songInfoListener = undefined;
    }
    disposeReactiveRoot();
  },
});
