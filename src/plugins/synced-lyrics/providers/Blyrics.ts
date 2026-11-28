import { netFetch } from './env';

import { TTML } from '../parsers/ttml';

import type { LyricProvider, LyricResult, SearchSongInfo } from '../types';

// Ported from MorpheApp/morphe-patches BlyricsProvider.
export class Blyrics implements LyricProvider {
  name = 'bLyrics';
  baseUrl = 'https://lyrics-api.boidu.dev/getLyrics';

  async search({
    title,
    artist,
    album,
    songDuration,
  }: SearchSongInfo): Promise<LyricResult | null> {
    if (!title || !artist) return null;

    const query = new URLSearchParams({
      s: title,
      a: artist,
    });
    if (songDuration > 0) query.set('d', String(songDuration));
    if (album) query.set('al', album);

    const [status, body] = await netFetch(
      `${this.baseUrl}?${query.toString()}`,
    );
    if (status !== 200) {
      throw new Error(`bLyrics: bad HTTP status ${status}`);
    }

    let data: { ttml?: string };
    try {
      data = JSON.parse(body) as { ttml?: string };
    } catch {
      throw new Error('bLyrics: invalid JSON response');
    }
    if (!data.ttml) return null;

    const lines = TTML.parse(data.ttml);
    if (lines.length === 0) return null;

    return {
      title,
      artists: [artist],
      lines,
    };
  }
}
