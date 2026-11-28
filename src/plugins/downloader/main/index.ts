import { randomBytes } from 'node:crypto';
import { closeSync, existsSync, mkdirSync, openSync, writeSync } from 'node:fs';
import { join } from 'node:path';

import { Mutex } from 'async-mutex';
import { BotGuardClient, getChallenge } from 'bgutils-js/botguard';
import { buildURL, getHeaders } from 'bgutils-js/utils';
import { WebPoMinter } from 'bgutils-js/webpo';
import { app, type BrowserWindow, dialog, ipcMain } from 'electron';
import is from 'electron-is';
import filenamify from 'filenamify';
import NodeID3 from 'node-id3';
import {
  Innertube,
  UniversalCache,
  Utils,
  YTNodes,
  Platform,
  type YT,
  type YTMusic,
  type Types,
} from '\u0079\u006f\u0075\u0074\u0075\u0062\u0065i.js';

import { t } from '@/i18n';
import { getNetFetchAsFetch } from '@/plugins/utils/main';
import {
  registerCallback,
  cleanupName,
  getImage,
  MediaType,
  type SongInfo,
  SongInfoEvent,
} from '@/providers/song-info';

import {
  cropMaxWidth,
  getFolder,
  lazyRetry,
  sendFeedback as sendFeedback_,
  setBadge,
} from './utils';

import { DefaultPresetList, type Preset, VideoFormatList } from '../types';

import type { DownloaderPluginConfig } from '../index';
import type { BackendContext } from '@/types/contexts';
import type { GetPlayerResponse } from '@/types/get-player-response';
import type {
  FetchFunction,
  IBotguardClientSideBgChallenge,
  IntegrityTokenData,
  WebPoSignalOutput,
} from 'bgutils-js/shared-types';

type CustomSongInfo = SongInfo & { trackId?: string };

const ffmpeg = lazyRetry(async () =>
  (await import('@ffmpeg.wasm/main')).createFFmpeg({
    log: false,
    logger() {}, // Console.log,
    progress() {}, // Console.log,
  }),
);
const ffmpegMutex = new Mutex();

// File paths with a download in flight — guards against two concurrent
// downloads racing to write the same file.
const inFlightDownloads = new Set<string>();

// Progress feedback (IPC + progress bar) is throttled to this interval;
// discrete status messages and the final update always go through.
const PROGRESS_FEEDBACK_INTERVAL_MS = 250;

// Lazily initialized on first download — Innertube + BotGuard PoToken cost
// several seconds (network + CPU) and must not run at app startup.
const yt = lazyRetry(async () => {
  Platform.shim.eval = (
    data: Types.BuildScriptResult,
    env: Record<string, Types.VMPrimative>,
  ) => {
    const properties = [];

    if (env.n) {
      properties.push(`n: exportedVars.nFunction("${env.n}")`);
    }

    if (env.sig) {
      properties.push(`sig: exportedVars.sigFunction("${env.sig}")`);
    }

    const code = `${data.output}\nreturn { ${properties.join(', ')} }`;

    // oxlint-disable-next-line typescript/no-unsafe-return,typescript/no-implied-eval,typescript/no-unsafe-call
    return new Function(code)();
  };

  const instance = await Innertube.create({
    cache: new UniversalCache(false),
    cookie: await getCookieFromWindow(win),
    generate_session_locally: true,
    fetch: getNetFetchAsFetch(),
  });

  const requestKey = 'O43z0dpjhgX20SCx4KAo';
  const visitorData = instance.session.context.client.visitorData;

  if (visitorData) {
    // happy-dom spawns async tasks (timers, iframe/page loads) that outlive
    // the PoToken mint — close() aborts them. Multiple cleanup paths can run
    // for one failure, so the teardown must be idempotent.
    let happyWindow: { happyDOM: { close(): Promise<void> } } | undefined;
    let cleanedUp = false;
    const cleanUp = () => {
      if (cleanedUp) return;
      cleanedUp = true;
      delete (globalThis as Partial<typeof globalThis>).window;
      delete (globalThis as Partial<typeof globalThis>).document;
      happyWindow?.happyDOM.close().catch((err: unknown) => {
        console.warn('[YTMusic] [Downloader] happy-dom cleanup failed:', err);
      });
    };

    try {
      const [width, height] = win.getSize();
      // emulate jsdom using linkedom
      const window = new (await import('happy-dom')).Window({
        width,
        height,
        console,
        settings: { enableIframePageLoading: true },
      });
      happyWindow = window;
      const document = window.document;

      Object.assign(globalThis, {
        window,
        document,
      });

      const fetchFunction = getNetFetchAsFetch();
      const bgChallenge = await getChallenge({ requestKey, fetchFunction });
      const interpreterJavascript =
        bgChallenge.interpreterJavascript
          ?.privateDoNotAccessOrElseSafeScriptWrappedValue;

      if (interpreterJavascript) {
        // This is a workaround to run the interpreterJavascript code
        // Maybe there is a better way to do this (e.g. https://github.com/Siubaak/sval ?)
        // oxlint-disable-next-line typescript/no-implied-eval,typescript/no-unsafe-call
        new Function(interpreterJavascript)();

        instance.session.po_token = await generatePoToken(
          fetchFunction,
          requestKey,
          visitorData,
          bgChallenge,
        ).finally(() => {
          cleanUp();
        });
      } else {
        cleanUp();
      }
    } catch (err) {
      // Without a po_token the download will likely 403 later — log the root
      // cause now instead of leaving the user with an opaque failure
      console.warn(
        '[YTMusic] [Downloader] BotGuard PoToken generation failed:',
        err,
      );
      cleanUp();
    }
  }

  return instance;
});

let win: BrowserWindow;
let playingUrl: string;

const generatePoToken = async (
  fetchFunction: FetchFunction,
  requestKey: string,
  identifier: string,
  { program, globalName }: IBotguardClientSideBgChallenge,
) => {
  const botguard = await BotGuardClient.create({
    program,
    globalName,
    globalObject: globalThis,
  });

  const webPoSignalOutput: WebPoSignalOutput = [];
  const botguardResponse = await botguard.snapshot({ webPoSignalOutput });

  const integrityTokenResponse = await fetchFunction(buildURL('GenerateIT'), {
    method: 'POST',
    headers: getHeaders(),
    body: JSON.stringify([requestKey, botguardResponse]),
  });
  const [
    integrityToken,
    estimatedTtlSecs,
    mintRefreshThreshold,
    websafeFallbackToken,
  ] = (await integrityTokenResponse.json()) as [
    IntegrityTokenData['integrityToken'],
    IntegrityTokenData['estimatedTtlSecs'],
    IntegrityTokenData['mintRefreshThreshold'],
    IntegrityTokenData['websafeFallbackToken'],
  ];

  const webPoMinter = await WebPoMinter.create(
    {
      integrityToken,
      estimatedTtlSecs,
      mintRefreshThreshold,
      websafeFallbackToken,
    },
    webPoSignalOutput,
  );

  return webPoMinter.mintAsWebsafeString(identifier);
};

const isPremium = async () => {
  // Every probe here depends on volatile YouTube internals (yt.config_,
  // iron-iconset-svg ids) — a throw must degrade to non-premium, not kill
  // the download. Non-premium just means a video+audio source is picked.
  try {
    // If signed out, it is understood as non-premium
    const isSignedIn = (await win.webContents.executeJavaScript(
      '!!yt.config_.LOGGED_IN',
    )) as boolean;

    if (!isSignedIn) return false;

    // If signed in, check if the upgrade button is present
    const upgradeBtnIconPathData = (await win.webContents.executeJavaScript(
      'document.querySelector(\'iron-iconset-svg[name="yt-sys-icons"] #\u0079\u006f\u0075\u0074\u0075\u0062\u0065_music_monochrome\')?.firstChild?.getAttribute("d")?.substring(0, 15)',
    )) as string | null;

    // Fallback to non-premium if the icon is not found
    if (!upgradeBtnIconPathData) return false;

    const upgradeButton = `ytmusic-guide-entry-renderer:has(> tp-yt-paper-item > yt-icon path[d^="${upgradeBtnIconPathData}"])`;

    return (await win.webContents.executeJavaScript(
      `!document.querySelector('${upgradeButton}')`,
    )) as boolean;
  } catch (err) {
    console.warn(
      '[YTMusic] [Downloader] premium detection failed, assuming non-premium:',
      err,
    );
    return false;
  }
};

const sendError = (error: Error, source?: string) => {
  win.setProgressBar(-1); // Close progress bar
  setBadge(0); // Close badge
  sendFeedback_(win); // Reset feedback

  const songNameMessage = source ? `\nin ${source}` : '';
  const cause = error.cause
    ? `\n\n${
        // oxlint-disable-next-line typescript/no-base-to-string,typescript/restrict-template-expressions
        error.cause instanceof Error ? error.cause.toString() : error.cause
      }`
    : '';
  const message = `${error.toString()}${songNameMessage}${cause}`;

  console.error(message);
  console.trace(error);
  dialog.showMessageBox(win, {
    type: 'info',
    buttons: [t('plugins.downloader.backend.dialog.error.buttons.ok')],
    title: t('plugins.downloader.backend.dialog.error.title'),
    message: t('plugins.downloader.backend.dialog.error.message'),
    detail: message,
  });
};

export const getCookieFromWindow = async (win: BrowserWindow) => {
  return (
    await win.webContents.session.cookies.get({
      url: 'https://music.\u0079\u006f\u0075\u0074\u0075\u0062\u0065.com',
    })
  )
    .map((it) => it.name + '=' + it.value)
    .join(';');
};

let config: DownloaderPluginConfig;

export const onMainLoad = async ({
  window: _win,
  getConfig,
  ipc,
}: BackendContext<DownloaderPluginConfig>) => {
  win = _win;
  config = await getConfig();

  ipc.handle('download-song', (url: string) => downloadSong(url));
  ipc.on('peard:video-src-changed', (data: GetPlayerResponse) => {
    playingUrl = data.microformat.microformatDataRenderer.urlCanonical;
  });
  ipc.handle('download-playlist-request', async (url: string) =>
    downloadPlaylist(url),
  );

  downloadSongOnFinishSetup({ ipc, getConfig });
};

export const onConfigChange = (newConfig: DownloaderPluginConfig) => {
  config = newConfig;
};

export async function downloadSong(
  url: string,
  playlistFolder?: string,
  trackId?: string,
  increasePlaylistProgress: (value: number) => void = () => {},
) {
  let resolvedName;
  try {
    await downloadSongUnsafe(
      false,
      url,
      (name: string) => (resolvedName = name),
      playlistFolder,
      trackId,
      increasePlaylistProgress,
    );
  } catch (error: unknown) {
    sendError(error as Error, resolvedName || url);
  }
}

export async function downloadSongFromId(
  id: string,
  playlistFolder?: string,
  trackId?: string,
  increasePlaylistProgress: (value: number) => void = () => {},
) {
  let resolvedName;
  try {
    await downloadSongUnsafe(
      true,
      id,
      (name: string) => (resolvedName = name),
      playlistFolder,
      trackId,
      increasePlaylistProgress,
    );
  } catch (error: unknown) {
    sendError(error as Error, resolvedName || id);
  }
}

function downloadSongOnFinishSetup({
  ipc,
}: Pick<BackendContext<DownloaderPluginConfig>, 'ipc' | 'getConfig'>) {
  let currentUrl: string | undefined;
  let duration: number | undefined;
  let time = 0;

  const defaultDownloadFolder = app.getPath('downloads');

  registerCallback((songInfo: SongInfo, event) => {
    if (event === SongInfoEvent.TimeChanged) {
      const elapsedSeconds = songInfo.elapsedSeconds ?? 0;
      if (elapsedSeconds > time) time = elapsedSeconds;
      return;
    }
    if (
      !songInfo.isPaused &&
      songInfo.url !== currentUrl &&
      config.downloadOnFinish?.enabled
    ) {
      if (typeof currentUrl === 'string' && duration && duration > 0) {
        if (
          config.downloadOnFinish.mode === 'seconds' &&
          duration - time <= config.downloadOnFinish.seconds
        ) {
          downloadSong(
            currentUrl,
            config.downloadOnFinish.folder ??
              config.downloadFolder ??
              defaultDownloadFolder,
          );
        } else if (
          config.downloadOnFinish.mode === 'percent' &&
          time >= duration * (config.downloadOnFinish.percent / 100)
        ) {
          downloadSong(
            currentUrl,
            config.downloadOnFinish.folder ??
              config.downloadFolder ??
              defaultDownloadFolder,
          );
        }
      }

      currentUrl = songInfo.url;
      duration = songInfo.songDuration;
      time = 0;
    }
  });

  ipcMain.on('peard:player-api-loaded', () => {
    ipc.send('peard:setup-time-changed-listener');
  });
}

async function downloadSongUnsafe(
  isId: boolean,
  idOrUrl: string,
  setName: (name: string) => void,
  playlistFolder?: string,
  trackId?: string,
  increasePlaylistProgress: (value: number) => void = () => {},
) {
  let lastProgressFeedbackTime = 0;
  const sendFeedback = (message: unknown, progress?: number) => {
    if (!playlistFolder) {
      // Intermediate progress updates (one per downloaded chunk / ffmpeg
      // progress tick) would flood IPC — throttle them; status messages and
      // the final/reset values (-1, 1, 2, undefined) always go through.
      const isThrottledProgress =
        typeof progress === 'number' && progress >= 0 && progress < 1;
      const now = Date.now();
      if (
        isThrottledProgress &&
        now - lastProgressFeedbackTime < PROGRESS_FEEDBACK_INTERVAL_MS
      ) {
        return;
      }
      lastProgressFeedbackTime = now;
      sendFeedback_(win, message);
      if (progress && !isNaN(progress)) {
        win.setProgressBar(progress);
      }
    }
  };

  sendFeedback(t('plugins.downloader.backend.feedback.downloading'), 2);

  let id: string | null;
  if (isId) {
    id = idOrUrl;
  } else {
    id = getVideoId(idOrUrl);
    if (typeof id !== 'string')
      throw new Error(
        t('plugins.downloader.backend.feedback.video-id-not-found'),
      );
  }

  let info: YTMusic.TrackInfo | YT.VideoInfo = await (
    await yt.get()
  ).music.getInfo(id);

  if (!info) {
    throw new Error(
      t('plugins.downloader.backend.feedback.video-id-not-found'),
    );
  }

  const metadata = getMetadata(info);
  if (metadata.album === 'N/A') {
    metadata.album = '';
  }

  metadata.trackId = trackId;

  const dir = getFolder(playlistFolder || config.downloadFolder);
  const name = `${metadata.artist ? `${metadata.artist} - ` : ''}${
    metadata.title
  }`;
  setName(name);

  let playabilityStatus = info.playability_status;
  let bypassedResult: YT.VideoInfo;
  if (playabilityStatus?.status === 'LOGIN_REQUIRED') {
    // Try to bypass the age restriction
    bypassedResult = await getAndroidTvInfo(id);
    playabilityStatus = bypassedResult.playability_status;

    if (playabilityStatus?.status === 'LOGIN_REQUIRED') {
      throw new Error(
        `[${playabilityStatus.status}] ${playabilityStatus.reason}`,
      );
    }

    info = bypassedResult;
  }

  if (playabilityStatus?.status === 'UNPLAYABLE') {
    const errorScreen =
      playabilityStatus.error_screen as YTNodes.PlayerErrorMessage | null;
    throw new Error(
      `[${playabilityStatus.status}] ${errorScreen?.reason.text}: ${errorScreen?.subreason.text}`,
    );
  }

  const selectedPreset = config.selectedPreset ?? 'mp3 (256kbps)';
  let presetSetting: Preset;
  if (selectedPreset === 'Custom') {
    presetSetting = config.customPresetSetting ?? DefaultPresetList['Custom'];
  } else if (selectedPreset === 'Source') {
    presetSetting = DefaultPresetList['Source'];
  } else {
    presetSetting = DefaultPresetList['mp3 (256kbps)'];
  }

  const downloadOptions: Types.FormatOptions = {
    type: (await isPremium()) ? 'audio' : 'video+audio', // Audio, video or video+audio
    quality: 'best', // Best, bestefficiency, 144p, 240p, 480p, 720p and so on.
    format: 'any', // Media container format
  };

  const format = info.chooseFormat(downloadOptions);

  let targetFileExtension: string;
  if (!presetSetting?.extension) {
    targetFileExtension =
      VideoFormatList.find((it) => it.itag === format.itag)?.container ?? 'mp3';
  } else {
    targetFileExtension = presetSetting?.extension ?? 'mp3';
  }

  let filename = filenamify(`${name}.${targetFileExtension}`, {
    replacement: '_',
    maxLength: 255,
  });
  if (!is.macOS()) {
    filename = filename.normalize('NFC');
  }
  const filePath = join(dir, filename);

  if (config.skipExisting && existsSync(filePath)) {
    sendFeedback(null, -1);
    return;
  }

  // Another concurrent download is already writing to this file — skip
  // silently: a feedback reset would clear the running download's progress
  if (inFlightDownloads.has(filePath)) {
    return;
  }
  inFlightDownloads.add(filePath);

  try {
    const stream = await info.download(downloadOptions);

    console.info(
      t('plugins.downloader.backend.feedback.download-info', {
        artist: metadata.artist,
        title: metadata.title,
        videoId: metadata.videoId,
      }),
    );

    const iterableStream = Utils.streamToIterable(stream);

    // recursive: custom download folders can be nested paths, and the
    // existsSync+mkdir pair would race concurrent playlist downloads anyway
    mkdirSync(dir, { recursive: true });

    const written = await streamDownloadTranscodeToFile(
      iterableStream,
      filePath,
      targetFileExtension,
      metadata,
      presetSetting?.ffmpegArgs ?? [],
      format.content_length ?? 0,
      sendFeedback,
      increasePlaylistProgress,
    );

    if (written && targetFileExtension === 'mp3') {
      await writeID3(filePath, metadata, sendFeedback);
    }

    sendFeedback(null, -1);
    console.info(
      t('plugins.downloader.backend.feedback.done', {
        filePath,
      }),
    );
  } finally {
    inFlightDownloads.delete(filePath);
  }
}

// Emscripten FS operations beyond the typed writeFile/readFile subset.
// The runtime proxy forwards any method to Core.FS — open/write/read/close
// enable incremental streaming so neither the input nor the output is ever
// held as a second full-size copy outside MEMFS.
type FFmpegFS = (
  method: string,
  ...args: unknown[]
  // oxlint-disable-next-line no-explicit-any
) => any;

type FFmpegStream = unknown;

async function streamChunksToMemfs(
  fs: FFmpegFS,
  path: string,
  stream: AsyncGenerator<Uint8Array, void>,
  contentLength: number,
  sendFeedback: (str: string, value?: number) => void,
  increasePlaylistProgress: (value: number) => void,
) {
  const memfsStream = fs('open', path, 'w') as FFmpegStream;
  let downloaded = 0;
  try {
    for await (const chunk of stream) {
      downloaded += chunk.length;
      // fs.write appends at the stream's current position; the chunk copy
      // into wasm memory is transient — no cumulative chunks array
      fs('write', memfsStream, chunk, 0, chunk.length);
      // contentLength can be 0/unknown — clamp the ratio into [0, 1]
      const ratio =
        contentLength > 0 ? Math.min(1, downloaded / contentLength) : 0;
      const progress = Math.floor(ratio * 100);
      sendFeedback(
        t('plugins.downloader.backend.feedback.download-progress', {
          percent: progress,
        }),
        ratio,
      );
      // 15% for download, 85% for conversion
      // This is a very rough estimate, trying to make the progress bar look nice
      increasePlaylistProgress(ratio * 0.15);
    }
  } finally {
    try {
      fs('close', memfsStream);
    } catch {
      // Best-effort close
    }
  }
}

const MEMFS_READ_SLICE = 4 * 1024 * 1024;

function streamMemfsFileToDisk(
  fs: FFmpegFS,
  memfsPath: string,
  diskPath: string,
) {
  const memfsStream = fs('open', memfsPath, 'r') as FFmpegStream;
  const fd = openSync(diskPath, 'w');
  const slice = new Uint8Array(MEMFS_READ_SLICE);
  try {
    for (;;) {
      const bytesRead = fs(
        'read',
        memfsStream,
        slice,
        0,
        slice.length,
      ) as number;
      if (!bytesRead || bytesRead <= 0) break;
      writeSync(fd, slice.subarray(0, bytesRead));
    }
  } finally {
    try {
      fs('close', memfsStream);
    } catch {
      // Best-effort close
    }
    closeSync(fd);
  }
}

async function streamDownloadTranscodeToFile(
  stream: AsyncGenerator<Uint8Array, void>,
  filePath: string,
  extension: string,
  metadata: CustomSongInfo,
  presetFfmpegArgs: string[],
  contentLength: number,
  sendFeedback: (str: string, value?: number) => void,
  increasePlaylistProgress: (value: number) => void = () => {},
): Promise<boolean> {
  sendFeedback(t('plugins.downloader.backend.feedback.loading'), 2); // Indefinite progress bar while downloading

  const safeVideoName = randomBytes(32).toString('hex');

  // ffmpeg must be loaded before the download starts because the input is
  // streamed straight into MEMFS as chunks arrive — it never accumulates
  // in a JS chunks array nor gets copied again by Buffer.concat
  const ffmpegInstance = await ffmpeg.get();
  if (!ffmpegInstance.isLoaded()) {
    await ffmpegInstance.load();
  }
  const fs = ffmpegInstance.FS as FFmpegFS;

  sendFeedback(t('plugins.downloader.backend.feedback.preparing-file'));
  await streamChunksToMemfs(
    fs,
    safeVideoName,
    stream,
    contentLength,
    sendFeedback,
    increasePlaylistProgress,
  );

  return await ffmpegMutex.runExclusive(async () => {
    try {
      sendFeedback(t('plugins.downloader.backend.feedback.converting'));

      ffmpegInstance.setProgress(({ ratio }) => {
        const clampedRatio = Number.isFinite(ratio)
          ? Math.min(Math.max(ratio, 0), 1)
          : 0;
        sendFeedback(
          t('plugins.downloader.backend.feedback.conversion-progress', {
            percent: Math.floor(clampedRatio * 100),
          }),
          clampedRatio,
        );
        const scaledRatio = clampedRatio * 0.85;
        increasePlaylistProgress(0.15 + scaledRatio);
      });

      const safeVideoNameWithExtension = `${safeVideoName}.${extension}`;
      try {
        await ffmpegInstance.run(
          '-i',
          safeVideoName,
          ...presetFfmpegArgs,
          ...getFFmpegMetadataArgs(metadata),
          safeVideoNameWithExtension,
        );
      } finally {
        try {
          fs('unlink', safeVideoName);
        } catch {
          // Best-effort MEMFS cleanup — must not mask the real error
        }
      }

      sendFeedback(t('plugins.downloader.backend.feedback.saving'));

      try {
        // The output is read out of MEMFS in slices straight to disk —
        // readFile() would duplicate the whole file in a single Uint8Array
        streamMemfsFileToDisk(fs, safeVideoNameWithExtension, filePath);
        return true;
      } finally {
        try {
          fs('unlink', safeVideoNameWithExtension);
        } catch {
          // Best-effort MEMFS cleanup
        }
      }
    } catch (error: unknown) {
      sendError(error as Error, `${metadata.artist} - ${metadata.title}`);
    }
    return false;
  });
}

const getCoverBuffer = async (url: string) => {
  const nativeImage = cropMaxWidth(await getImage(url));
  return nativeImage && !nativeImage.isEmpty() ? nativeImage.toPNG() : null;
};

async function writeID3(
  filePath: string,
  metadata: CustomSongInfo,
  sendFeedback: (str: string, value?: number) => void,
) {
  try {
    sendFeedback(t('plugins.downloader.backend.feedback.writing-id3'));
    const tags: NodeID3.Tags = {};

    // Create the metadata tags
    tags.title = metadata.title;
    tags.artist = metadata.artist;

    if (metadata.album) {
      tags.album = metadata.album;
    }

    const coverBuffer = await getCoverBuffer(metadata.imageSrc ?? '');
    if (coverBuffer) {
      tags.image = {
        mime: 'image/png',
        type: {
          id: NodeID3.TagConstants.AttachedPicture.PictureType.FRONT_COVER,
        },
        description: 'thumbnail',
        imageBuffer: coverBuffer,
      };
    }

    if (metadata.trackId) {
      tags.trackNumber = metadata.trackId;
    }

    const result = NodeID3.write(tags, filePath);
    if (result !== true) {
      sendError(result as Error, `${metadata.artist} - ${metadata.title}`);
    }
  } catch (error: unknown) {
    sendError(error as Error, `${metadata.artist} - ${metadata.title}`);
  }
}

export async function downloadPlaylist(givenUrl?: string | URL) {
  try {
    givenUrl = new URL(givenUrl ?? '');
  } catch {
    givenUrl = new URL(win.webContents.getURL());
  }

  // playingUrl is empty until the first track starts and new URL() throws on
  // invalid input — parse defensively instead of crashing the whole flow
  const playingUrlParsed = playingUrl ? URL.parse(playingUrl) : null;
  const playlistId =
    getPlaylistID(givenUrl) || getPlaylistID(playingUrlParsed ?? undefined);

  if (!playlistId) {
    sendError(
      new Error(t('plugins.downloader.backend.feedback.playlist-id-not-found')),
    );
    return;
  }

  const sendFeedback = (message?: unknown) => sendFeedback_(win, message);

  console.log(
    t('plugins.downloader.backend.feedback.trying-to-get-playlist-id', {
      playlistId,
    }),
  );
  sendFeedback(t('plugins.downloader.backend.feedback.getting-playlist-info'));
  let playlist: YTMusic.Playlist;
  const items: YTNodes.MusicResponsiveListItem[] = [];
  try {
    playlist = await (await yt.get()).music.getPlaylist(playlistId);
    if (playlist?.items) {
      const filteredItems = playlist.items.filter(
        (item): item is YTNodes.MusicResponsiveListItem =>
          item instanceof YTNodes.MusicResponsiveListItem,
      );

      items.push(...filteredItems);
    }
  } catch (error: unknown) {
    sendError(
      Error(
        t('plugins.downloader.backend.feedback.playlist-is-mix-or-private', {
          error: String(error),
        }),
      ),
    );
    return;
  }

  if (!playlist || !playlist.items || playlist.items.length === 0) {
    sendError(
      new Error(t('plugins.downloader.backend.feedback.playlist-is-empty')),
    );
    return;
  }

  const normalPlaylistTitle =
    playlist.header && 'title' in playlist.header
      ? playlist.header?.title?.text
      : undefined;
  const playlistTitle =
    normalPlaylistTitle ??
    playlist.page.contents_memo
      ?.get('MusicResponsiveListItemFlexColumn')
      ?.at(2)
      ?.as(YTNodes.MusicResponsiveListItemFlexColumn)?.title?.text ??
    'NO_TITLE';
  const isAlbum = !normalPlaylistTitle;

  // playlistMaxItems caps huge playlists; undefined means no limit. Stop
  // fetching continuations early — each one is a network round-trip.
  const maxItems =
    config.playlistMaxItems && config.playlistMaxItems > 0
      ? Math.floor(config.playlistMaxItems)
      : undefined;

  while (
    playlist.has_continuation &&
    (maxItems === undefined || items.length < maxItems)
  ) {
    playlist = await playlist.getContinuation();

    const filteredItems = playlist.items.filter(
      (item): item is YTNodes.MusicResponsiveListItem =>
        item instanceof YTNodes.MusicResponsiveListItem,
    );

    items.push(...filteredItems);
  }

  if (maxItems !== undefined && items.length > maxItems) {
    items.length = maxItems;
  }

  if (items.length === 1) {
    sendFeedback(
      t('plugins.downloader.backend.feedback.playlist-has-only-one-song'),
    );
    await downloadSongFromId(items.at(0)!.id!);
    return;
  }

  let safePlaylistTitle = filenamify(playlistTitle, { replacement: ' ' });
  if (!is.macOS()) {
    safePlaylistTitle = safePlaylistTitle.normalize('NFC');
  }

  const folder = getFolder(config.downloadFolder ?? '');
  const playlistFolder = join(folder, safePlaylistTitle);
  if (existsSync(playlistFolder)) {
    if (!config.skipExisting) {
      sendError(
        new Error(
          t('plugins.downloader.backend.feedback.folder-already-exists', {
            playlistFolder,
          }),
        ),
      );
      return;
    }
  } else {
    mkdirSync(playlistFolder, { recursive: true });
  }

  dialog.showMessageBox(win, {
    type: 'info',
    buttons: [
      t('plugins.downloader.backend.dialog.start-download-playlist.buttons.ok'),
    ],
    title: t('plugins.downloader.backend.dialog.start-download-playlist.title'),
    message: t(
      'plugins.downloader.backend.dialog.start-download-playlist.message',
      {
        playlistTitle,
      },
    ),
    detail: t(
      'plugins.downloader.backend.dialog.start-download-playlist.detail',
      {
        playlistSize: items.length,
      },
    ),
  });

  if (is.dev()) {
    console.log(
      t('plugins.downloader.backend.feedback.downloading-playlist', {
        playlistTitle,
        playlistSize: items.length,
        playlistId,
      }),
    );
  }

  win.setProgressBar(2); // Starts with indefinite bar

  setBadge(items.length);

  let counter = 1;

  const progressStep = 1 / items.length;

  // Called per downloaded chunk / ffmpeg progress tick — throttle the
  // progress bar updates; the final update of each item always goes through.
  let lastProgressBarUpdate = 0;
  const increaseProgress = (itemPercentage: number) => {
    const now = Date.now();
    if (
      itemPercentage < 1 &&
      now - lastProgressBarUpdate < PROGRESS_FEEDBACK_INTERVAL_MS
    ) {
      return;
    }
    lastProgressBarUpdate = now;
    const currentProgress = (counter - 1) / (items.length ?? 1);
    const stepProgress = progressStep * itemPercentage;
    const newProgress = currentProgress + stepProgress;
    win.setProgressBar(newProgress);
  };

  try {
    for (const song of items) {
      sendFeedback(
        t('plugins.downloader.backend.feedback.downloading-counter', {
          current: counter,
          total: items.length,
        }),
      );
      const trackId = isAlbum ? counter : undefined;
      await downloadSongFromId(
        song.id!,
        playlistFolder,
        trackId?.toString(),
        increaseProgress,
      ).catch((error) =>
        sendError(
          new Error(
            t('plugins.downloader.backend.feedback.error-while-downloading', {
              author: song.author!.name,
              title: song.title!,
              error: String(error),
            }),
          ),
        ),
      );

      win.setProgressBar(counter / items.length);
      setBadge(items.length - counter);
      counter++;
    }
  } catch (error: unknown) {
    sendError(error as Error);
  } finally {
    win.setProgressBar(-1); // Close progress bar
    setBadge(0); // Close badge counter
    sendFeedback(); // Clear feedback
  }
}

function getFFmpegMetadataArgs(metadata: CustomSongInfo) {
  if (!metadata) {
    return [];
  }

  return [
    ...(metadata.title ? ['-metadata', `title=${metadata.title}`] : []),
    ...(metadata.artist ? ['-metadata', `artist=${metadata.artist}`] : []),
    ...(metadata.album ? ['-metadata', `album=${metadata.album}`] : []),
    ...(metadata.trackId ? ['-metadata', `track=${metadata.trackId}`] : []),
  ];
}

// Playlist radio modifier needs to be cut from playlist ID
const INVALID_PLAYLIST_MODIFIER = 'RDAMPL';

const getPlaylistID = (aURL?: URL): string | null | undefined => {
  const result =
    aURL?.searchParams.get('list') || aURL?.searchParams.get('playlist');
  if (result?.startsWith(INVALID_PLAYLIST_MODIFIER)) {
    return result.slice(INVALID_PLAYLIST_MODIFIER.length);
  }

  return result;
};

const getVideoId = (url: URL | string): string | null => {
  const parsedUrl = URL.parse(url);
  if (!parsedUrl) return null;
  return parsedUrl.searchParams.get('v');
};

const getMetadata = (info: YTMusic.TrackInfo): CustomSongInfo => ({
  videoId: info.basic_info.id!,
  title: cleanupName(info.basic_info.title!),
  artist: cleanupName(info.basic_info.author!),
  album: info.player_overlays?.browser_media_session?.as(
    YTNodes.BrowserMediaSession,
  ).album?.text,
  imageSrc: info.basic_info.thumbnail?.find((t) => !t.url.endsWith('.webp'))
    ?.url,
  views: info.basic_info.view_count!,
  songDuration: info.basic_info.duration!,
  mediaType: MediaType.Audio,
});

// This is used to bypass age restrictions
const getAndroidTvInfo = async (id: string): Promise<YT.VideoInfo> => {
  // GetInfo 404s with the bypass, so we use getBasicInfo instead
  // that's fine as we only need the streaming data
  return await (
    await yt.get()
  ).getBasicInfo(id, {
    client: 'TV_EMBEDDED',
  });
};
