import is from 'electron-is';

import { t } from '@/i18n';
import { getSongInfo } from '@/providers/song-info-front';
import { createPlugin } from '@/utils';

import { sortSegments } from './segments';

import type { Segment, SkipSegment } from './types';
import type { GetPlayerResponse } from '@/types/get-player-response';

export type SponsorBlockPluginConfig = {
  enabled: boolean;
  apiURL: string;
  categories: (
    | 'sponsor'
    | 'intro'
    | 'outro'
    | 'interaction'
    | 'selfpromo'
    | 'music_offtopic'
  )[];
};

let currentSegments: Segment[] = [];
// Segments are only applied while this matches the currently playing video —
// guards against stale segments leaking into a track during fast switching
let segmentsForVideoId: string | undefined;

export default createPlugin({
  name: () => t('plugins.sponsorblock.name'),
  description: () => t('plugins.sponsorblock.description'),
  restartNeeded: true,
  config: {
    enabled: false,
    apiURL: 'https://sponsor.ajay.app',
    categories: [
      'sponsor',
      'intro',
      'outro',
      'interaction',
      'selfpromo',
      'music_offtopic',
    ],
  } as SponsorBlockPluginConfig,
  async backend({ getConfig, ipc }) {
    const fetchSegments = async (
      apiURL: string,
      categories: string[],
      videoId: string,
    ) => {
      const sponsorBlockURL = `${apiURL}/api/skipSegments?videoID=${videoId}&categories=${JSON.stringify(
        categories,
      )}`;
      try {
        const resp = await fetch(sponsorBlockURL, {
          method: 'GET',
          headers: {
            'Content-Type': 'application/json',
          },
          redirect: 'follow',
        });
        if (resp.status !== 200) {
          return [];
        }

        const segments = (await resp.json()) as SkipSegment[];
        return sortSegments(segments.map((submission) => submission.segment));
      } catch (error) {
        if (is.dev()) {
          console.log('error on sponsorblock request:', error);
        }

        return [];
      }
    };

    const config = await getConfig();

    const { apiURL, categories } = config;

    let requestSeq = 0;
    ipc.on('peard:video-src-changed', async (data: GetPlayerResponse) => {
      const videoId = data?.videoDetails?.videoId;
      const seq = ++requestSeq;
      const segments = await fetchSegments(apiURL, categories, videoId);
      // A newer track superseded this request — drop its stale segments so the
      // previous track's segments never get applied to the current one
      if (seq !== requestSeq) return;
      ipc.send('sponsorblock-skip', videoId, segments);
    });
  },
  renderer: {
    timeUpdateListener: (e: Event) => {
      if (e.target instanceof HTMLVideoElement) {
        const target = e.target;

        // Never apply segments belonging to a different video
        if (segmentsForVideoId !== getSongInfo().videoId) {
          return;
        }

        for (const segment of currentSegments) {
          if (
            target.currentTime >= segment[0] &&
            target.currentTime < segment[1]
          ) {
            target.currentTime = segment[1];
            if (window.electronIs.dev()) {
              console.log('SponsorBlock: skipping segment', segment);
            }
          }
        }
      }
    },
    resetSegments: () => {
      currentSegments = [];
      segmentsForVideoId = undefined;
    },
    start({ ipc }) {
      ipc.on('sponsorblock-skip', (videoId: string, segments: Segment[]) => {
        segmentsForVideoId = videoId;
        currentSegments = segments;
      });
    },
    onPlayerApiReady() {
      const video = document.querySelector<HTMLVideoElement>('video');
      if (!video) return;

      video.addEventListener('timeupdate', this.timeUpdateListener);
      // Reset segments on song end and on every source change
      video.addEventListener('emptied', this.resetSegments);
      video.addEventListener('peard:src-changed', this.resetSegments);
    },
    stop() {
      const video = document.querySelector<HTMLVideoElement>('video');
      if (video) {
        video.removeEventListener('timeupdate', this.timeUpdateListener);
        video.removeEventListener('emptied', this.resetSegments);
        video.removeEventListener('peard:src-changed', this.resetSegments);
      }
      // Drop pending segments — a disabled plugin must not skip on
      // re-enable into a different track
      this.resetSegments();
    },
  },
});
