import { AMLL } from './AMLL';
import { Blyrics } from './Blyrics';
import { ProviderNames } from './index';
import { LRCLib } from './LRCLib';
import { LyricsGenius } from './LyricsGenius';
import { Musixmatch } from './Musixmatch';
import { NetEase } from './NetEase';
import { SimpMusic } from './SimpMusic';
import { YTMusic } from './YTMusic';

export const providers = {
  [ProviderNames.YTMusic]: new YTMusic(),
  [ProviderNames.LRCLib]: new LRCLib(),
  [ProviderNames.LyricsGenius]: new LyricsGenius(),
  [ProviderNames.SimpMusic]: new SimpMusic(),
  [ProviderNames.Blyrics]: new Blyrics(),
  [ProviderNames.AMLL]: new AMLL(),
  [ProviderNames.NetEase]: new NetEase(),
  [ProviderNames.Musixmatch]: new Musixmatch(),
  // [ProviderNames.Megalobiz]: new Megalobiz(), // Disabled because it is too unstable and slow
} as const;
