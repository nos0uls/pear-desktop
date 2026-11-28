import type { LineLyrics, WordLyrics } from '../types';

// Reduced TTML parser: extracts line-level timing from Apple/AMLL-style TTML.
// Syllable-level timing, duet agents, translations and romanization metadata
// are dropped — the renderer works with line-level timing only.

const CLOCK_RE = /^(?:(\d+):)?(\d+):(\d+(?:\.\d+)?)$/;
const OFFSET_RE = /^(-?\d+(?:\.\d+)?)(ms|h|m|s)$/;

const parseTime = (raw: string | null): number | null => {
  if (!raw) return null;
  const text = raw.trim();

  const clock = text.match(CLOCK_RE);
  if (clock) {
    const hours = clock[1] ? parseInt(clock[1]) : 0;
    const minutes = parseInt(clock[2]);
    const seconds = parseFloat(clock[3]);
    return Math.round(hours * 3600000 + minutes * 60000 + seconds * 1000);
  }

  const offset = text.match(OFFSET_RE);
  if (offset) {
    const value = parseFloat(offset[1]);
    switch (offset[2]) {
      case 'ms':
        return Math.round(value);
      case 's':
        return Math.round(value * 1000);
      case 'm':
        return Math.round(value * 60000);
      case 'h':
        return Math.round(value * 3600000);
    }
  }

  return null;
};

export const millisToTimestamp = (millis: number): string => {
  const minutes = Math.floor(millis / 60000);
  const seconds = Math.floor((millis - minutes * 60000) / 1000);
  const centiseconds = Math.floor(
    (millis - minutes * 60000 - seconds * 1000) / 10,
  );
  return `${minutes.toString().padStart(2, '0')}:${seconds
    .toString()
    .padStart(2, '0')}.${centiseconds.toString().padStart(2, '0')}`;
};

const SKIPPED_ROLES = new Set(['x-translation', 'x-romanization', 'x-bg']);

// TTML producers disagree on namespace prefixes (`ttm:role` vs a renamed or
// default namespace), so match attributes by local name instead of prefix.
const attributeByLocalName = (
  element: Element,
  localName: string,
): string | null => {
  const direct = element.getAttribute(localName);
  if (direct !== null) return direct;

  for (const attribute of element.attributes) {
    if (attribute.localName === localName) return attribute.value;
  }

  return null;
};

// Text of the main vocal line: direct text nodes plus spans without a
// translation/romanization/background role.
const mainText = (element: Element): string => {
  let text = '';
  for (const node of element.childNodes) {
    if (node.nodeType === Node.TEXT_NODE) {
      text += node.textContent;
    } else if (node.nodeType === Node.ELEMENT_NODE) {
      const el = node as Element;
      const role = attributeByLocalName(el, 'role');
      if (role && SKIPPED_ROLES.has(role)) continue;
      text += el.textContent;
    }
  }
  return text.replace(/\s+/g, ' ').trim();
};

// Word-level spans: direct child spans of the line that carry their own
// begin/end attributes. Role-spans (translations/background) are skipped.
const extractWords = (p: Element): WordLyrics[] => {
  const words: WordLyrics[] = [];
  for (const child of p.children) {
    if (child.tagName !== 'span') continue;
    const role = attributeByLocalName(child, 'role');
    if (role && SKIPPED_ROLES.has(role)) continue;

    const begin = parseTime(attributeByLocalName(child, 'begin'));
    const end = parseTime(attributeByLocalName(child, 'end'));
    if (begin === null || end === null) continue;

    const word = (child.textContent ?? '').replace(/\s+/g, ' ');
    if (!word.trim()) continue;

    words.push({
      timeInMs: begin,
      duration: Math.max(0, end - begin),
      word,
    });
  }
  words.sort((a, b) => a.timeInMs - b.timeInMs);
  return words;
};

export const TTML = {
  parse(ttml: string): LineLyrics[] {
    const doc = new DOMParser().parseFromString(ttml, 'text/xml');
    if (doc.querySelector('parsererror')) return [];

    const lines: LineLyrics[] = [];
    for (const p of doc.getElementsByTagName('p')) {
      const begin = parseTime(attributeByLocalName(p, 'begin'));
      const end = parseTime(attributeByLocalName(p, 'end'));
      if (begin === null || end === null) continue;

      const text = mainText(p);
      if (!text) continue;

      const words = extractWords(p);

      lines.push({
        time: millisToTimestamp(begin),
        timeInMs: begin,
        duration: end - begin,
        text,
        status: 'upcoming',
        ...(words.length > 0 ? { words } : {}),
      });
    }

    lines.sort((a, b) => a.timeInMs - b.timeInMs);
    return lines;
  },
};
