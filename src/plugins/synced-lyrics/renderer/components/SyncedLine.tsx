import {
  createEffect,
  For,
  Show,
  createSignal,
  createMemo,
  onCleanup,
} from 'solid-js';
import { type VirtualizerHandle } from 'virtua/solid';

import {
  type LineLyrics,
  type WordLyrics,
} from '@/plugins/synced-lyrics/types';

import { _ytAPI } from '..';
import { config, currentTime } from '../renderer';
import {
  canonicalize,
  convertChineseCharacter,
  romanize,
  simplifyUnicode,
} from '../utils';

interface SyncedLineProps {
  scroller: VirtualizerHandle;
  index: number;

  line: LineLyrics;
  status: 'upcoming' | 'current' | 'previous';
}

const EmptyLine = (props: SyncedLineProps) => {
  const states = createMemo(() => {
    const defaultText = config()?.defaultTextString ?? '';
    return Array.isArray(defaultText) ? defaultText : [defaultText];
  });

  const index = createMemo(() => {
    const progress = currentTime() - props.line.timeInMs;
    const total = props.line.duration;

    const percentage = Math.min(1, progress / total);
    return Math.max(0, Math.floor((states().length - 1) * percentage));
  });

  return (
    <div
      class={`synced-line ${props.status}`}
      onClick={() => {
        _ytAPI?.seekTo((props.line.timeInMs + 10) / 1000);
      }}
    >
      <div class="description ytmusic-description-shelf-renderer" dir="auto">
        <yt-formatted-string
          text={{
            runs: [
              {
                text: config()?.showTimeCodes ? `[${props.line.time}] ` : '',
              },
            ],
          }}
        />

        <div class="text-lyrics">
          <span>
            <span>
              <Show
                fallback={
                  <yt-formatted-string
                    text={{ runs: [{ text: states()[0] }] }}
                  />
                }
                when={states().length > 1}
              >
                <yt-formatted-string
                  text={{
                    runs: [
                      {
                        text: states().at(
                          props.status === 'current' ? index() : -1,
                        )!,
                      },
                    ],
                  }}
                />
              </Show>
            </span>
          </span>
        </div>
      </div>
    </div>
  );
};

// Word karaoke: the current line runs a rAF loop reading the player clock
// directly (the global currentTime signal ticks at 10fps — too coarse for
// smooth syllable sweeping). Past words are lit, upcoming dimmed, and the
// active word gets a clip-path sweep proportional to in-word progress.
const KaraokeLine = (props: {
  line: LineLyrics;
  status: 'upcoming' | 'current' | 'previous';
  showTimeCodes: boolean;
}) => {
  const [now, setNow] = createSignal(0);
  const words = createMemo(() => props.line.words ?? []);
  const lineHasSpaces = createMemo(() => props.line.text.includes(' '));

  createEffect(() => {
    if (props.status !== 'current') return;

    let raf = 0;
    const tick = () => {
      setNow((_ytAPI?.getCurrentTime() ?? 0) * 1000);
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    onCleanup(() => cancelAnimationFrame(raf));
  });

  const wordState = (word: WordLyrics) => {
    if (props.status === 'previous') return 'past';
    if (props.status === 'upcoming') return 'upcoming';
    const t = now();
    if (t >= word.timeInMs + word.duration) return 'past';
    if (t >= word.timeInMs) return 'active';
    return 'upcoming';
  };

  const wordProgress = (word: WordLyrics) => {
    if (word.duration <= 0) return 1;
    return Math.min(1, Math.max(0, (now() - word.timeInMs) / word.duration));
  };

  return (
    <span class="karaoke-words">
      <For each={words()}>
        {(word) => {
          const trailing = !/\s$/.test(word.word) && lineHasSpaces() ? ' ' : '';
          return (
            <span
              class="karaoke-word"
              classList={{
                past: wordState(word) === 'past',
                active: wordState(word) === 'active',
                upcoming: wordState(word) === 'upcoming',
              }}
            >
              <span class="karaoke-word-dim">{word.word + trailing}</span>
              <span
                class="karaoke-word-lit"
                style={{
                  'clip-path':
                    wordState(word) === 'active'
                      ? `inset(0 ${((1 - wordProgress(word)) * 100).toFixed(1)}% 0 0)`
                      : wordState(word) === 'past'
                        ? 'inset(0 0% 0 0)'
                        : 'inset(0 100% 0 0)',
                }}
              >
                {word.word + trailing}
              </span>
            </span>
          );
        }}
      </For>
    </span>
  );
};

export const SyncedLine = (props: SyncedLineProps) => {
  const [text, setText] = createSignal(props.line.text.trim());
  createEffect(() => {
    const line = props.line.text;
    const convertChineseText = config()?.convertChineseCharacter;
    if (!convertChineseText || convertChineseText === 'disabled') {
      setText(line.trim());
      return;
    }
    convertChineseCharacter(line, convertChineseText).then(
      (converted) => setText(converted.trim()),
      () => setText(line.trim()),
    );
  });

  const [romanization, setRomanization] = createSignal('');
  createEffect(() => {
    const input = canonicalize(text());
    if (!config()?.romanization) return;

    romanize(input).then((result) => {
      setRomanization(canonicalize(result));
    });
  });

  return (
    <Show fallback={<EmptyLine {...props} />} when={text()}>
      <div
        class={`synced-line ${props.status}`}
        onClick={() => {
          _ytAPI?.seekTo((props.line.timeInMs + 10) / 1000);
        }}
      >
        <div class="description ytmusic-description-shelf-renderer" dir="auto">
          <yt-formatted-string
            text={{
              runs: [
                {
                  text: config()?.showTimeCodes ? `[${props.line.time}] ` : '',
                },
              ],
            }}
          />

          <div
            class="text-lyrics"
            ref={(div: HTMLDivElement) => {
              // TODO: Investigate the animation, even though the duration is properly set, all lines have the same animation duration
              div.style.setProperty(
                '--lyrics-duration',
                `${props.line.duration / 1000}s`,
                'important',
              );
            }}
            style={{ 'display': 'flex', 'flex-direction': 'column' }}
          >
            <span>
              <Show
                when={props.line.words?.length}
                fallback={
                  <For each={text().split(' ')}>
                    {(word, index) => {
                      return (
                        <span
                          style={{
                            'transition-delay': `${index() * 0.05}s`,
                            'animation-delay': `${index() * 0.05}s`,
                          }}
                        >
                          <yt-formatted-string
                            text={{
                              runs: [{ text: `${word} ` }],
                            }}
                          />
                        </span>
                      );
                    }}
                  </For>
                }
              >
                <KaraokeLine
                  line={props.line}
                  status={props.status}
                  showTimeCodes={config()?.showTimeCodes ?? false}
                />
              </Show>
            </span>

            <Show
              when={
                config()?.romanization &&
                simplifyUnicode(text()) !== simplifyUnicode(romanization())
              }
            >
              <span class="romaji">
                <For each={romanization().split(' ')}>
                  {(word, index) => {
                    return (
                      <span
                        style={{
                          'transition-delay': `${index() * 0.05}s`,
                          'animation-delay': `${index() * 0.05}s`,
                        }}
                      >
                        <yt-formatted-string
                          text={{
                            runs: [{ text: `${word} ` }],
                          }}
                        />
                      </span>
                    );
                  }}
                </For>
              </span>
            </Show>
          </div>
        </div>
      </div>
    </Show>
  );
};
