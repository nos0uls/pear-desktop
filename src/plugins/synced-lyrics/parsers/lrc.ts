interface LRCTag {
  tag: string;
  value: string;
}

interface LRCLine {
  time: string;
  timeInMs: number;
  duration: number;
  text: string;
  words: { timeInMs: number; duration: number; word: string }[];
}

interface LRCParserResult {
  tags: LRCTag[];
  lines: LRCLine[];
}

const tagRegex = /^\[(?<tag>\w+):\s*(?<value>.+?)\s*\]$/;
// The centiseconds part is optional: lines like `[01:23]` are valid LRC
// prettier-ignore
const timestampRegex = /^\[(?<minutes>\d+):(?<seconds>\d+)(?:\.(?<centiseconds>\d+))?\]/m;

// `[^<]*` (not `\w+`) so non-latin words and apostrophes aren't cut off
// prettier-ignore
const wordRegex = /<(?<minutes>\d+):(?<seconds>\d+)(?:\.(?<centiseconds>\d+))?>\s*(?<word>[^<]*)/g;

export const LRC = {
  parse: (text: string): LRCParserResult => {
    const lrc: LRCParserResult = {
      tags: [],
      lines: [],
    };

    let offset = 0;

    for (let line of text.split('\n')) {
      line = line.trim();
      if (!line.startsWith('[')) continue;

      const timestamps = [];
      let match: Record<string, string> | undefined;
      while ((match = line.match(timestampRegex)?.groups)) {
        const { minutes, seconds, centiseconds } = match;
        const milliseconds = (centiseconds ?? '0').padEnd(3, '0');
        const minutesMs = parseInt(minutes) * 60 * 1000;
        const secondsMs = parseInt(seconds) * 1000;
        const timeInMs = minutesMs + secondsMs + parseInt(milliseconds);

        timestamps.push({
          time: `${minutes}:${seconds}:${centiseconds ?? '0'}`,
          timeInMs,
        });

        line = line.replace(timestampRegex, '');
      }

      if (!timestamps.length) {
        const tag = line.match(tagRegex)?.groups;
        if (tag) {
          if (tag.tag === 'offset') {
            const parsed = parseInt(tag.value);
            offset = Number.isFinite(parsed) ? parsed : 0;
            continue;
          }

          lrc.tags.push({
            tag: tag.tag,
            value: tag.value,
          });
        }
        continue;
      }

      let text = line.trim();
      const words = Array.from(text.matchAll(wordRegex), ({ groups }) => {
        const { minutes, seconds, centiseconds, word } = groups!;
        const milliseconds = (centiseconds ?? '0').padEnd(3, '0');
        const minutesMs = parseInt(minutes) * 60 * 1000;
        const secondsMs = parseInt(seconds) * 1000;
        const timeInMs = minutesMs + secondsMs + parseInt(milliseconds);

        return { timeInMs, duration: 0, word: word.trim() };
      }).filter(({ word }) => word.length > 0);

      if (words.length) {
        text = words.map(({ word }) => word).join(' ');
      }

      for (const { time, timeInMs } of timestamps) {
        lrc.lines.push({
          time,
          timeInMs,
          text,
          words,
          duration: Infinity,
        });
      }
    }

    lrc.lines.sort(({ timeInMs: timeA }, { timeInMs: timeB }) => timeA - timeB);
    // Apply the `offset` tag to every line *before* computing durations —
    // otherwise each duration is skewed by the offset
    for (const line of lrc.lines) {
      line.timeInMs += offset;
      for (const word of line.words) {
        word.timeInMs += offset;
      }
    }
    for (let i = 0; i < lrc.lines.length; i++) {
      const current = lrc.lines[i];
      const next = lrc.lines[i + 1];

      if (next) {
        current.duration = next.timeInMs - current.timeInMs;
      }
    }

    for (const line of lrc.lines) {
      const lineEnd = Number.isFinite(line.duration)
        ? line.timeInMs + line.duration
        : Infinity;
      for (let i = 0; i < line.words.length; i++) {
        const word = line.words[i] as {
          timeInMs: number;
          word: string;
          duration?: number;
        };
        const next = line.words[i + 1];
        if (next) {
          word.duration = next.timeInMs - word.timeInMs;
        } else if (Number.isFinite(lineEnd)) {
          word.duration = Math.max(200, lineEnd - word.timeInMs);
        } else {
          // Last word of the song: no boundary to measure against
          word.duration = 1000;
        }
      }
    }

    const first = lrc.lines.at(0);
    if (first && first.timeInMs > 300) {
      lrc.lines.unshift({
        time: '00:00:00',
        timeInMs: 0,
        duration: first.timeInMs,
        text: '',
        words: [],
      });
    }

    return lrc;
  },
};
