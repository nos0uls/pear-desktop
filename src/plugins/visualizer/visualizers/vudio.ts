import Vudio from 'vudio/umd/vudio';

import { Visualizer } from './visualizer';

import type { VisualizerPluginConfig } from '../index';

class VudioVisualizer extends Visualizer {
  private readonly visualizer: Vudio;
  private readonly previousOnResize: typeof window.onresize;
  private readonly vudioOnResize: typeof window.onresize;

  constructor(
    _audioContext: AudioContext,
    audioSource: MediaElementAudioSourceNode,
    canvas: HTMLCanvasElement,
    audioNode: GainNode,
    stream: MediaStream,
    config: VisualizerPluginConfig,
  ) {
    super(audioSource, audioNode);

    // vudio clobbers window.onresize internally; save the previous
    // handler so it can be restored on destroy
    this.previousOnResize = window.onresize;

    this.visualizer = new Vudio(stream, canvas, {
      width: canvas.width,
      height: canvas.height,
      // Visualizer config
      ...config,
    });
    this.vudioOnResize = window.onresize;

    this.visualizer.dance();
  }

  resize(width: number, height: number) {
    this.visualizer.setOption({
      width,
      height,
    });
  }

  destroy() {
    this.visualizer.pause();
    // Restore the handler vudio clobbered (unless someone else
    // overwrote it in the meantime)
    if (window.onresize === this.vudioOnResize) {
      window.onresize = this.previousOnResize;
    }
    // vudio creates a new AudioContext per instance and never closes it
    const internalContext = this.visualizer.analyser
      ?.context as AudioContext | null;
    if (internalContext && internalContext.state !== 'closed') {
      internalContext.close().catch(() => {});
    }
    try {
      this.audioSource.disconnect(this.audioNode);
    } catch {}
  }
}

export default VudioVisualizer;
