import { cryptoFetch, netFetch } from './env';

import { LRC } from '../parsers/lrc';
import { millisToTimestamp } from '../parsers/ttml';

import type { LyricProvider, LyricResult, SearchSongInfo } from '../types';

// Ported from MorpheApp/morphe-patches NetEaseProvider.
// NetEase Cloud Music — strong catalog for Japanese/game music.
// Uses the encrypted EAPI with anonymous device registration.

const EAPI_HOST = 'https://interface.music.163.com';
const EAPI_KEY = 'e82ckenh8dichen8';
const REGISTER_PATH = '/eapi/register/anonimous';
const APP_VER = '3.1.3.203419';
const NETEASE_USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; WOW64) AppleWebKit/537.36 (KHTML, like Gecko)' +
  ' Safari/537.36 Chrome/91.0.4472.164 NeteaseMusicDesktop/3.1.3.203419';
const DEVICEID_XOR_KEY = '3go8&$8*3*3h0k(2)2';

const randomChars = (length: number, alphabet: string): string => {
  let out = '';
  for (let i = 0; i < length; i++) {
    out += alphabet[Math.floor(Math.random() * alphabet.length)];
  }
  return out;
};

interface NetEaseSong {
  id: number;
  name: string;
  artist: string;
  album: string;
  duration: number;
}

const YRC_LINE_RE = /^\[(\d+),(\d+)](.*)/;

// YRC format: [lineStart,lineDuration](wordOffset,wordDuration,0)word...
// Word offsets are relative to the line start.
const YRC_WORD_TAG_RE = /\((\d+),(\d+),\d+\)/g;

const parseYrc = (
  text: string,
): {
  timeInMs: number;
  duration: number;
  text: string;
  words?: { timeInMs: number; duration: number; word: string }[];
}[] => {
  const lines: {
    timeInMs: number;
    duration: number;
    text: string;
    words?: { timeInMs: number; duration: number; word: string }[];
  }[] = [];
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('{')) continue;

    const match = line.match(YRC_LINE_RE);
    if (!match) continue;

    const lineStart = parseInt(match[1]);
    const lineDuration = parseInt(match[2]);
    const content = match[3];

    // Word timing tags are interleaved with the text; removing them
    // yields the full line text (equivalent to the Java word-stitching).
    const lineText = content.replace(/\(\d+,\d+,\d+\)/g, '').trim();
    if (!lineText) continue;

    const words: { timeInMs: number; duration: number; word: string }[] = [];
    YRC_WORD_TAG_RE.lastIndex = 0;
    const tags = [...content.matchAll(YRC_WORD_TAG_RE)];
    for (let i = 0; i < tags.length; i++) {
      const tag = tags[i];
      const wordStart = parseInt(tag[1]);
      const wordDuration = parseInt(tag[2]);
      const textStart = tag.index + tag[0].length;
      const textEnd = i + 1 < tags.length ? tags[i + 1].index : content.length;
      const word = content.slice(textStart, textEnd);
      if (!word.trim()) continue;
      words.push({
        timeInMs: lineStart + wordStart,
        duration: wordDuration,
        word,
      });
    }

    lines.push({
      timeInMs: lineStart,
      duration: lineDuration,
      text: lineText,
      ...(words.length > 0 ? { words } : {}),
    });
  }
  lines.sort((a, b) => a.timeInMs - b.timeInMs);
  return lines;
};

export class NetEase implements LyricProvider {
  name = 'NetEase';
  baseUrl = 'https://music.163.com';

  private readonly deviceId = randomChars(32, '0123456789abcdef');
  private readonly clientSign = randomChars(32, '0123456789abcdef');
  private readonly osver = `Microsoft-Windows-10--build-${20000 + Math.floor(Math.random() * 10000)}-64bit`;
  private initialized = false;

  private preCookies(): string {
    return [
      'os=pc',
      `deviceId=${this.deviceId}`,
      `osver=${this.osver}`,
      `clientSign=${this.clientSign}`,
      'channel=netease',
      'mode=MS-iCraft B760M WIFI',
      `appver=${APP_VER}`,
      `WNMCID=${randomChars(6, 'abcdefghijklmnopqrstuvwxyz')}.${Date.now()}.01.0`,
    ].join('; ');
  }

  private async buildEapiParams(
    path: string,
    params: Record<string, unknown>,
  ): Promise<string> {
    const header = {
      clientSign: this.clientSign,
      osver: this.osver,
      deviceId: this.deviceId,
      os: 'pc',
      appver: APP_VER,
      requestId: String(Date.now()),
    };
    const fullParams: Record<string, unknown> = {
      ...params,
      header: JSON.stringify(header),
    };
    if (!('e_r' in fullParams)) fullParams.e_r = true;

    const actualPath = path.replace('/eapi/', '/api/');
    const paramsText = JSON.stringify(fullParams);
    const digest = await cryptoFetch({
      type: 'md5',
      data: `nobody${actualPath}use${paramsText}md5forencrypt`,
    });
    const data = `${actualPath}-36cd479b6b5-${paramsText}-36cd479b6b5-${digest}`;
    return cryptoFetch({
      type: 'aes-128-ecb-encrypt',
      key: EAPI_KEY,
      data,
    });
  }

  private async eapiRequest(
    path: string,
    params: Record<string, unknown>,
  ): Promise<Record<string, unknown> | null> {
    await this.ensureInit();

    const encrypted = await this.buildEapiParams(path, params);
    const [status, bodyBase64] = await netFetch(EAPI_HOST + path, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        'Referer': 'https://music.163.com/',
        'User-Agent': NETEASE_USER_AGENT,
        'Cookie': this.preCookies(),
      },
      body: `params=${encrypted}`,
      pearBinaryResponse: true,
    } as RequestInit);
    if (status !== 200) {
      throw new Error(`NetEase: bad HTTP status ${status}`);
    }

    const decrypted = await cryptoFetch({
      type: 'aes-128-ecb-decrypt',
      key: EAPI_KEY,
      dataBase64: bodyBase64,
    });
    if (!decrypted) return null;
    try {
      return JSON.parse(decrypted) as Record<string, unknown>;
    } catch {
      throw new Error('NetEase: invalid JSON response');
    }
  }

  private async ensureInit(): Promise<void> {
    if (this.initialized) return;
    try {
      // Anonymous registration, mirroring the Java implementation.
      // deviceId + " " + base64(md5(xoredDeviceId)), all base64'd again.
      let xored = '';
      for (let i = 0; i < this.deviceId.length; i++) {
        xored += String.fromCharCode(
          this.deviceId.charCodeAt(i) ^
            DEVICEID_XOR_KEY.charCodeAt(i % DEVICEID_XOR_KEY.length),
        );
      }
      const md5Hex = await cryptoFetch({ type: 'md5', data: xored });
      const md5Bytes = new Uint8Array(
        md5Hex.match(/../g)!.map((b) => parseInt(b, 16)),
      );
      const base64Md5 = btoa(String.fromCharCode(...md5Bytes));
      const username = btoa(`${this.deviceId} ${base64Md5}`);

      const encrypted = await this.buildEapiParams(REGISTER_PATH, {
        username,
        e_r: true,
      });
      const [status, bodyBase64] = await netFetch(EAPI_HOST + REGISTER_PATH, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          'Referer': 'https://music.163.com/',
          'User-Agent': NETEASE_USER_AGENT,
          'Cookie': this.preCookies(),
        },
        body: `params=${encrypted}`,
        pearBinaryResponse: true,
      } as RequestInit);
      if (status === 200) {
        const decrypted = await cryptoFetch({
          type: 'aes-128-ecb-decrypt',
          key: EAPI_KEY,
          dataBase64: bodyBase64,
        });
        try {
          const root = JSON.parse(decrypted) as { code?: number | string };
          if (String(root.code) === '200') this.initialized = true;
        } catch {
          // fall through — unregistered mode may still serve some endpoints
        }
      }
    } catch {
      // initialization failure is non-fatal: requests may still work
    }
  }

  private async searchSongs(keyword: string): Promise<NetEaseSong[]> {
    const root = (await this.eapiRequest('/eapi/search/song/list/page', {
      limit: '30',
      offset: '0',
      keyword,
      scene: 'NORMAL',
      needCorrect: 'true',
    })) as {
      data?: {
        resources?: {
          baseInfo?: {
            simpleSongData?: {
              id: number;
              name: string;
              ar?: { name: string }[];
              al?: { name: string };
              dt?: number;
            };
          };
        }[];
      };
    } | null;

    const resources = root?.data?.resources ?? [];
    const songs: NetEaseSong[] = [];
    for (const resource of resources) {
      const simple = resource?.baseInfo?.simpleSongData;
      if (!simple?.id) continue;
      songs.push({
        id: simple.id,
        name: simple.name ?? '',
        artist: (simple.ar ?? []).map((a) => a.name).join('/'),
        album: simple.al?.name ?? '',
        duration: simple.dt ?? 0,
      });
    }
    return songs;
  }

  private async fetchLyricsForSong(
    songId: number,
  ): Promise<{ lines?: ReturnType<typeof parseYrc>; plain?: string } | null> {
    const root = (await this.eapiRequest('/eapi/song/lyric/v1', {
      id: songId,
      lv: '-1',
      tv: '-1',
      rv: '-1',
      yv: '-1',
    })) as {
      yrc?: { lyric?: string };
      lrc?: { lyric?: string };
    } | null;

    const yrc = root?.yrc?.lyric ?? '';
    const lrc = root?.lrc?.lyric ?? '';

    if (yrc) {
      const lines = parseYrc(yrc);
      if (lines.length > 0) return { lines };
    }

    if (lrc) {
      // NetEase sometimes returns per-line JSON mixed with LRC — filter it out
      const filtered = lrc
        .split(/\r?\n/)
        .filter((line) => !line.trim().startsWith('{'))
        .join('\n');
      const parsed = LRC.parse(filtered);
      if (parsed.lines.length > 0) {
        return {
          lines: parsed.lines.map((l) => ({
            timeInMs: l.timeInMs,
            duration: l.duration,
            text: l.text,
            ...(l.words.length > 0 ? { words: l.words } : {}),
          })),
        };
      }
      const plain = filtered
        .replace(/\[[\d:]+\.?\d*]/g, '')
        .split(/\r?\n/)
        .filter((l) => l.trim())
        .join('\n');
      if (plain.trim()) return { plain };
    }

    return null;
  }

  async search({
    title,
    artist,
    songDuration,
  }: SearchSongInfo): Promise<LyricResult | null> {
    if (!title) return null;

    const songs = await this.searchSongs(artist ? `${title} ${artist}` : title);
    if (songs.length === 0) return null;

    // Prefer the closest duration match when we know the track duration
    const sorted = [...songs].sort((a, b) => {
      if (songDuration <= 0) return 0;
      return (
        Math.abs(a.duration / 1000 - songDuration) -
        Math.abs(b.duration / 1000 - songDuration)
      );
    });

    for (const song of sorted.slice(0, 3)) {
      try {
        const result = await this.fetchLyricsForSong(song.id);
        if (!result) continue;

        return {
          title: song.name || title,
          artists: song.artist ? song.artist.split('/') : [artist],
          lines: result.lines?.map((l) => ({
            time: millisToTimestamp(l.timeInMs),
            timeInMs: l.timeInMs,
            duration: l.duration,
            text: l.text,
            status: 'upcoming' as const,
            ...(l.words ? { words: l.words } : {}),
          })),
          lyrics: result.plain,
        };
      } catch {
        continue;
      }
    }

    return null;
  }
}
