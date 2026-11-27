import { netFetch } from './env';

import { LRC } from '../parsers/lrc';
import { millisToTimestamp } from '../parsers/ttml';

import type { LyricProvider, LyricResult, SearchSongInfo } from '../types';

// Ported from MorpheApp/morphe-patches MusixmatchProvider.
// Note: upstream pear-desktop removed this provider at Musixmatch's request;
// it exists here only in this personal fork.

const API_BASE = 'https://apic.musixmatch.com/ws/1.1/';
const APP_ID = 'android-player-v1.0';
const USER_AGENT = 'Dalvik/2.1.0 (Linux; U; Android 17)';
const COOKIE = 'AWSELB=0; AWSELBCORS=0';

const requestId = () => crypto.randomUUID().replaceAll('-', '');

interface MxmResponse {
  message?: {
    header?: { status_code?: number; hint?: string };
    body?: unknown;
  };
}

const obj = (value: unknown): Record<string, unknown> | undefined =>
  value && typeof value === 'object'
    ? (value as Record<string, unknown>)
    : undefined;

export class Musixmatch implements LyricProvider {
  name = 'Musixmatch';
  baseUrl = 'https://www.musixmatch.com';

  private token: string | null = null;
  private lastRequest = 0;

  private async throttle() {
    const wait = 500 - (Date.now() - this.lastRequest);
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    this.lastRequest = Date.now();
  }

  private async apiFetch(url: string): Promise<MxmResponse | null> {
    await this.throttle();
    const [status, body] = await netFetch(url, {
      headers: {
        'User-Agent': USER_AGENT,
        'Cookie': COOKIE,
      },
    });
    if (status !== 200) return null;
    try {
      return JSON.parse(body) as MxmResponse;
    } catch {
      return null;
    }
  }

  private isUsableToken(token: string | null | undefined): token is string {
    if (!token || token === 'null') return false;
    return [...token].some((c) => c !== '0');
  }

  private async ensureToken(): Promise<string | null> {
    if (this.isUsableToken(this.token)) return this.token;

    const url =
      `${API_BASE}token.get?user_language=en&app_id=${APP_ID}` +
      `&t=${requestId()}`;
    const root = await this.apiFetch(url);
    const body = obj(obj(root?.message)?.body);
    const token = body?.user_token;
    if (typeof token === 'string' && this.isUsableToken(token)) {
      this.token = token;
      return token;
    }
    return null;
  }

  async search({
    title,
    artist,
    songDuration,
  }: SearchSongInfo): Promise<LyricResult | null> {
    if (!title) return null;

    const token = await this.ensureToken();
    if (!token) throw new Error('Musixmatch: could not obtain API token');

    const query = new URLSearchParams({
      page_size: '10',
      page: '1',
      s_track_rating: 'desc',
      q_track: title,
      q_artist: artist ?? '',
      usertoken: token,
      format: 'json',
      app_id: APP_ID,
      t: requestId(),
    });
    if (songDuration > 0) {
      query.set('q_duration', String(Math.floor(songDuration)));
    }

    const root = await this.apiFetch(`${API_BASE}track.search?${query}`);
    const headerStatus = obj(obj(root?.message)?.header)?.status_code;
    if (headerStatus === 401) {
      this.token = null;
      throw new Error('Musixmatch: API token rejected');
    }

    const body = obj(obj(root?.message)?.body);
    const trackList = Array.isArray(body?.track_list) ? body.track_list : [];

    for (const item of trackList.slice(0, 3)) {
      const trackObj = obj(obj(item)?.track);
      if (!trackObj) continue;
      const trackId = trackObj.track_id;
      if (typeof trackId !== 'number' || trackId <= 0) continue;

      const result = await this.fetchByTrackId(trackId, token);
      if (!result) continue;

      return {
        title:
          typeof trackObj.track_name === 'string' ? trackObj.track_name : title,
        artists:
          typeof trackObj.artist_name === 'string'
            ? trackObj.artist_name.split(/[&,]/g).map((a) => a.trim())
            : [artist],
        ...result,
      };
    }

    return null;
  }

  private async fetchByTrackId(
    trackId: number,
    token: string,
  ): Promise<Pick<LyricResult, 'lines' | 'lyrics'> | null> {
    const query = new URLSearchParams({
      namespace: 'lyrics_richsynched',
      optional_calls: 'track.richsync',
      subtitle_format: 'lrc',
      track_id: String(trackId),
      f_subtitle_length_max_deviation: '40',
      usertoken: token,
      format: 'json',
      app_id: APP_ID,
      t: requestId(),
    });

    const root = await this.apiFetch(`${API_BASE}macro.subtitles.get?${query}`);
    const body = obj(obj(root?.message)?.body);
    const macroCalls = obj(body?.macro_calls);

    // Prefer richsync (word-level JSON), then line-synced LRC subtitles
    const richMsg = obj(obj(macroCalls?.['track.richsync.get'])?.message);
    const richBody = obj(obj(richMsg?.body)?.richsync);
    const richsyncBody = richBody?.richsync_body;
    if (typeof richsyncBody === 'string' && richsyncBody.trim()) {
      const lines = parseRichsync(richsyncBody);
      if (lines.length > 0) return { lines };
    }

    const subtitlesMsg = obj(obj(macroCalls?.['track.subtitles.get'])?.message);
    const subtitlesBody = obj(subtitlesMsg?.body);
    const subtitleList = Array.isArray(subtitlesBody?.subtitle_list)
      ? subtitlesBody.subtitle_list
      : [];
    const subtitle = obj(obj(subtitleList[0])?.subtitle);
    const subtitleBody = subtitle?.subtitle_body;

    if (typeof subtitleBody === 'string' && subtitleBody.trim()) {
      const parsed = LRC.parse(subtitleBody);
      if (parsed.lines.length > 0) {
        return {
          lines: parsed.lines.map((l) => ({
            ...l,
            status: 'upcoming' as const,
          })),
        };
      }
    }

    // Last resort: plain lyrics
    const lyricsMsg = obj(obj(macroCalls?.['track.lyrics.get'])?.message);
    const lyricsBody = obj(obj(lyricsMsg?.body)?.lyrics);
    const plain = lyricsBody?.lyrics_body;
    if (typeof plain === 'string' && plain.trim()) {
      // Musixmatch truncates unrestricted lyrics and appends a disclaimer
      const cut = plain.indexOf('...\n\n*******');
      return { lyrics: cut > 0 ? plain.slice(0, cut + 1) : plain };
    }

    return null;
  }
}

// Richsync body: JSON array of lines:
// {ts, te, x, l: [{c: chunkText, o: offsetSecondsRelativeToTs}]}
const MIN_WORD_MS = 100;
const BRIDGING_THRESHOLD_MS = 2500;

const parseRichsync = (body: string): NonNullable<LyricResult['lines']> => {
  try {
    const entries = JSON.parse(body) as {
      ts?: number;
      te?: number;
      x?: string;
      l?: { c?: string; o?: number }[];
    }[];
    const lines: NonNullable<LyricResult['lines']> = [];
    for (const entry of entries) {
      if (entry.ts == null || !entry.x?.trim()) continue;
      const lineStartMs = Math.round(entry.ts * 1000);
      const lineEndMs = Math.round((entry.te ?? entry.ts) * 1000);

      const words: { timeInMs: number; duration: number; word: string }[] = [];
      const chunks = entry.l ?? [];
      for (let j = 0; j < chunks.length; j++) {
        const chunk = chunks[j];
        if (!chunk.c?.trim()) continue;
        const ws = Math.round((entry.ts + (chunk.o ?? 0)) * 1000);
        const next = chunks[j + 1];
        let we: number;
        if (next) {
          const nextWs = Math.round((entry.ts + (next.o ?? 0)) * 1000);
          we =
            nextWs > ws && nextWs - ws <= BRIDGING_THRESHOLD_MS
              ? nextWs
              : Math.min(
                  Math.max(ws + MIN_WORD_MS, nextWs),
                  ws + BRIDGING_THRESHOLD_MS,
                );
        } else {
          we = lineEndMs;
        }
        if (we <= ws) we = ws + 150;
        words.push({
          timeInMs: ws,
          duration: we - ws,
          word: chunk.c,
        });
      }

      lines.push({
        time: millisToTimestamp(lineStartMs),
        timeInMs: lineStartMs,
        duration: lineEndMs - lineStartMs,
        text: entry.x.trim(),
        status: 'upcoming',
        ...(words.length > 0 ? { words } : {}),
      });
    }
    lines.sort((a, b) => a.timeInMs - b.timeInMs);
    return lines;
  } catch {
    return [];
  }
};
