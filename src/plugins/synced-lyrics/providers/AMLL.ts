import { netFetch } from './env';

import { TTML } from '../parsers/ttml';

import type { LyricProvider, LyricResult, SearchSongInfo } from '../types';

interface AmlSearchItem {
  id?: number;
  musicNames?: string[];
  artistNames?: string[];
}

const parseJson = <T>(body: string): T => {
  try {
    return JSON.parse(body) as T;
  } catch {
    throw new Error('AMLL: invalid JSON response');
  }
};

// Ported from MorpheApp/morphe-patches AMLLProvider.
// AMLL (Apple Music-like lyrics) database with syllable-synced TTML.
export class AMLL implements LyricProvider {
  name = 'AMLL';
  baseUrl = 'https://api.amll.dev/v1/lyrics';

  private lastRequest = 0;

  private async throttle() {
    const wait = 500 - (Date.now() - this.lastRequest);
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    this.lastRequest = Date.now();
  }

  private async searchBest(
    title: string,
    artist: string,
    album?: string | null,
  ): Promise<AmlSearchItem | null> {
    const query = new URLSearchParams({
      musicName: title,
      artistName: artist,
    });
    if (album) query.set('albumName', album);

    await this.throttle();
    const [status, body] = await netFetch(
      `${this.baseUrl}/search?${query.toString()}`,
    );
    if (status !== 200) return null;

    const root = parseJson<{ data?: { items?: AmlSearchItem[] } }>(body);
    const best = root.data?.items?.[0];
    return best && best.id != null && best.id >= 0 ? best : null;
  }

  async search({
    title,
    artist,
    album,
  }: SearchSongInfo): Promise<LyricResult | null> {
    if (!title || !artist) return null;

    let best = await this.searchBest(title.trim(), artist.trim(), album);
    if (!best && album) {
      best = await this.searchBest(title.trim(), artist.trim(), null);
    }
    if (!best?.id) return null;

    await this.throttle();
    const [status, body] = await netFetch(
      `${this.baseUrl}/get?id=${best.id}&format=ttml`,
    );
    if (status !== 200) {
      throw new Error(`AMLL: bad HTTP status ${status}`);
    }

    const root = parseJson<{ data?: { lyrics?: string } }>(body);
    const ttml = root.data?.lyrics;
    if (!ttml) return null;

    const lines = TTML.parse(ttml);
    if (lines.length === 0) return null;

    return {
      title: best.musicNames?.[0] ?? title,
      artists: best.artistNames ?? [artist],
      lines,
    };
  }
}
