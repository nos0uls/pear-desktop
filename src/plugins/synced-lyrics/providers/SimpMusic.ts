import { netFetch } from './env';

import { LRC } from '../parsers/lrc';

import type { LyricProvider, LyricResult, SearchSongInfo } from '../types';

interface SimpMusicEntry {
  vote?: number;
  richSyncLyrics?: string;
  syncedLyrics?: string;
  plainLyric?: string;
}

interface SimpMusicResponse {
  success?: boolean;
  data?: SimpMusicEntry[];
}

const CLIENT_USER_AGENT = 'SimpMusicLyrics/1.0';

// Ported from MorpheApp/morphe-patches SimpMusicProvider.
// Keyed by YouTube video id — high hit rate for YouTube Music tracks.
export class SimpMusic implements LyricProvider {
  name = 'SimpMusic';
  baseUrl = 'https://api-lyrics.simpmusic.org/v1/';

  async search({
    videoId,
    title,
    artist,
  }: SearchSongInfo): Promise<LyricResult | null> {
    if (!videoId) return null;

    const [status, body] = await netFetch(
      `${this.baseUrl}${encodeURIComponent(videoId)}`,
      {
        headers: {
          'User-Agent': CLIENT_USER_AGENT,
          'Accept': 'application/json',
        },
      },
    );
    if (status === 404) return null;
    if (status !== 200) {
      throw new Error(`SimpMusic: bad HTTP status ${status}`);
    }

    let root: SimpMusicResponse;
    try {
      root = JSON.parse(body) as SimpMusicResponse;
    } catch {
      throw new Error('SimpMusic: invalid JSON response');
    }
    const entries = root.data;
    if (!entries?.length) return null;

    const best = entries.reduce<SimpMusicEntry | null>((acc, entry) => {
      const hasLyrics =
        entry.richSyncLyrics ?? entry.syncedLyrics ?? entry.plainLyric;
      if (!hasLyrics) return acc;
      if (!acc) return entry;
      return (entry.vote ?? 0) > (acc.vote ?? 0) ? entry : acc;
    }, null);
    if (!best) return null;

    const synced = best.richSyncLyrics ?? best.syncedLyrics;
    if (synced) {
      const parsed = LRC.parse(synced);
      if (parsed.lines.length > 0) {
        return {
          title,
          artists: [artist],
          lines: parsed.lines.map((l) => ({
            ...l,
            status: 'upcoming' as const,
          })),
        };
      }
    }

    if (best.plainLyric) {
      return {
        title,
        artists: [artist],
        lyrics: best.plainLyric,
      };
    }

    return null;
  }
}
