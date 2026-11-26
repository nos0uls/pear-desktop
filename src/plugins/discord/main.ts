import { app } from 'electron';

import { registerCallback, SongInfoEvent } from '@/providers/song-info';
import { createBackend } from '@/utils';

import { TIME_UPDATE_DEBOUNCE_MS } from './constants';
import { DiscordService } from './discord-service';

import type { DiscordPluginConfig } from './index';

export let discordService = null as DiscordService | null;

// Module-level: `discordService` lives outside the backend object and the
// listener must be registered exactly once — a `before-quit` handler added in
// start() would stack on every disable/enable cycle
app.on('before-quit', () => {
  discordService?.cleanup();
});

export const backend = createBackend<
  {
    config?: DiscordPluginConfig;
    lastTimeUpdateSent: number;
    unregisterSongInfo?: () => void;
    connectOnReady?: () => void;
    connectWindow?: Electron.BrowserWindow;
  },
  DiscordPluginConfig
>({
  lastTimeUpdateSent: 0,

  async start(ctx) {
    // Get initial configuration from the context
    const config = await ctx.getConfig();
    discordService = new DiscordService(ctx.window, config);

    if (config.enabled) {
      // `ready-to-show` already fired when the plugin gets enabled at runtime —
      // connect right away in that case instead of waiting forever. A loaded
      // but hidden window (e.g. minimized to tray) counts as ready too.
      const connect = () => {
        this.connectOnReady = undefined;
        discordService?.connect(!config.autoReconnect);
      };
      if (ctx.window.isVisible() || !ctx.window.webContents.isLoading()) {
        connect();
      } else {
        // Keep references so stop() can cancel a pending connect — otherwise
        // the plugin reconnects to Discord after being disabled
        this.connectOnReady = connect;
        this.connectWindow = ctx.window;
        ctx.window.once('ready-to-show', connect);
      }
    }

    // Registered unconditionally so toggling `enabled` at runtime (handled by
    // onConfigChange → connect) starts reporting without a restart
    this.unregisterSongInfo = registerCallback((songInfo, event) => {
      if (!discordService?.isConnected()) return;

      if (event !== SongInfoEvent.TimeChanged) {
        discordService?.updateActivity(songInfo);
        this.lastTimeUpdateSent = Date.now();
      } else {
        const now = Date.now();
        if (now - this.lastTimeUpdateSent > TIME_UPDATE_DEBOUNCE_MS) {
          discordService?.updateActivity(songInfo);
          this.lastTimeUpdateSent = now; // Record the time of this debounced update
        }
      }
    });

    ctx.ipc.on('peard:player-api-loaded', () => {
      ctx.ipc.send('peard:setup-time-changed-listener');
    });
  },

  stop() {
    if (this.connectOnReady && this.connectWindow) {
      this.connectWindow.off('ready-to-show', this.connectOnReady);
      this.connectOnReady = undefined;
      this.connectWindow = undefined;
    }
    this.unregisterSongInfo?.();
    this.unregisterSongInfo = undefined;
    discordService?.cleanup();
  },

  onConfigChange(newConfig) {
    discordService?.onConfigChange(newConfig);

    const currentlyConnected = discordService?.isConnected() ?? false;
    if (newConfig.enabled && !currentlyConnected) {
      discordService?.connect(!newConfig.autoReconnect);
    } else if (!newConfig.enabled && currentlyConnected) {
      discordService?.disconnect();
    }
  },
});
