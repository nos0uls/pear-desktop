import { createSignal } from 'solid-js';

import type { SyncedLyricsPluginConfig } from '../types';
import type { MusicPlayer } from '@/types/music-player';

/**
 * Renderer-side environment shared with the lyric providers.
 *
 * Kept as a leaf module on purpose: providers used to import these from the
 * renderer internals, which created an import cycle
 * (providers → renderer/index → store → providers/renderer → providers).
 */
export const [config, setConfig] =
  createSignal<SyncedLyricsPluginConfig | null>(null);

export let _ytAPI: MusicPlayer | null = null;
export const setYtAPI = (api: MusicPlayer | null) => {
  _ytAPI = api;
};

export type NetFetch = (
  url: string,
  init?: RequestInit,
) => Promise<[number, string, Record<string, string>]>;

export let netFetch: NetFetch;
export const setNetFetch = (fetcher: NetFetch) => {
  netFetch = fetcher;
};

export type CryptoOp =
  | { type: 'aes-128-ecb-encrypt'; key: string; data: string }
  | { type: 'aes-128-ecb-decrypt'; key: string; dataBase64: string }
  | { type: 'md5'; data: string };

export type CryptoFetch = (op: CryptoOp) => Promise<string>;

export let cryptoFetch: CryptoFetch;
export const setCrypto = (fetcher: CryptoFetch) => {
  cryptoFetch = fetcher;
};
