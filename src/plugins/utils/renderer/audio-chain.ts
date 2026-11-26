/**
 * Shared serial audio-chain registry.
 *
 * `src/renderer.ts` connects the player's MediaElementSource straight to
 * `audioContext.destination`. Audio plugins that used to add their nodes on
 * top of that dry path ended up summing wet + dry signals (+6 dB, clipping)
 * and silently fighting each other.
 *
 * Instead, every plugin registers a chain "segment" ({ input, output }) on
 * the shared source node and this helper re-wires the whole chain in series:
 *
 *   source → segment₁ → segment₂ → … → audioContext.destination
 *
 * The registry lives on the shared MediaElementAudioSourceNode itself so all
 * consumers (equalizer, audio-compressor) see the same state. `order` keeps
 * the topology deterministic regardless of plugin load order (lower first).
 */

export interface AudioChainSegment {
  id: string;
  order: number;
  input: AudioNode;
  output: AudioNode;
}

const SEGMENTS_KEY = '__peardAudioChainSegments';

type ChainedAudioSource = MediaElementAudioSourceNode & {
  [SEGMENTS_KEY]?: AudioChainSegment[];
};

const lazySafeDisconnect = (fn: () => void) => {
  try {
    fn();
  } catch {
    // The edge does not exist (anymore) — nothing to undo
  }
};

/**
 * Insert or replace the caller's segment in the serial chain, or remove it
 * when `input`/`output` are omitted. The chain is fully torn down and
 * re-wired so edges can never be duplicated or left dangling.
 */
export const setAudioChainSegment = (
  source: MediaElementAudioSourceNode,
  audioContext: AudioContext,
  id: string,
  input?: AudioNode,
  output?: AudioNode,
  order = 0,
): void => {
  const chained = source as ChainedAudioSource;
  const previous = chained[SEGMENTS_KEY] ?? [];

  const next = previous.filter((segment) => segment.id !== id);
  if (input && output) {
    next.push({ id, order, input, output });
    next.sort((a, b) => a.order - b.order);
  }

  // Tear down every edge the chain installed, including the dry one.
  // `output.disconnect()` with no args drops all outgoing edges of a
  // segment, so even an orphaned segment cannot leave a parallel ghost path.
  lazySafeDisconnect(() => source.disconnect(audioContext.destination));
  let previousOutput: AudioNode = source;
  for (const segment of previous) {
    lazySafeDisconnect(() => previousOutput.disconnect(segment.input));
    previousOutput = segment.output;
  }
  for (const segment of previous) {
    lazySafeDisconnect(() => segment.output.disconnect());
  }

  // Re-wire: source → segment₁ → … → segmentₙ → destination
  try {
    let tail: AudioNode = source;
    for (const segment of next) {
      tail.connect(segment.input);
      tail = segment.output;
    }
    tail.connect(audioContext.destination);
    chained[SEGMENTS_KEY] = next;
  } catch (error) {
    // A segment node died (e.g. foreign/closed AudioContext) — restore
    // the dry path so audio keeps playing rather than going silent
    console.error('[audio-chain] rewire failed, restoring dry path', error);
    lazySafeDisconnect(() => source.disconnect());
    for (const segment of previous) {
      lazySafeDisconnect(() => segment.output.disconnect());
    }
    source.connect(audioContext.destination);
    chained[SEGMENTS_KEY] = [];
  }
};
