import { createRenderer } from '@/utils';

import type { CustomOutputPluginConfig } from './index';
import type { RendererContext } from '@/types/contexts';
import type { MusicPlayer } from '@/types/music-player';

const updateDeviceList = async (
  context: RendererContext<CustomOutputPluginConfig>,
) => {
  const newDevices: Record<string, string> = {};
  const devices = await navigator.mediaDevices
    .enumerateDevices()
    .then((devices) =>
      devices.filter((device) => device.kind === 'audiooutput'),
    );
  for (const device of devices) {
    newDevices[device.deviceId] = device.label;
  }
  const options = await context.getConfig();
  const prevDevices = options.devices ?? {};
  const newKeys = Object.keys(newDevices);
  const sameDevices =
    newKeys.length === Object.keys(prevDevices).length &&
    newKeys.every((key) => prevDevices[key] === newDevices[key]);
  if (sameDevices) return;

  options.devices = newDevices;
  context.setConfig(options);
};

const updateSinkId = async (
  audioContext?: AudioContext & {
    setSinkId?: (sinkId: string) => Promise<void>;
  },
  sinkId?: string,
) => {
  if (!audioContext || !sinkId) return;
  if (!('setSinkId' in audioContext)) return;

  if (typeof audioContext.setSinkId === 'function') {
    await audioContext.setSinkId(sinkId);
  }
};

export const renderer = createRenderer<
  {
    options?: CustomOutputPluginConfig;
    audioContext?: AudioContext;
    permissionProbe?: MediaStream;
    audioCanPlayHandler: (event: CustomEvent<Compressor>) => Promise<void>;
  },
  CustomOutputPluginConfig
>({
  async audioCanPlayHandler({ detail: { audioContext } }) {
    this.audioContext = audioContext;
    await updateSinkId(audioContext, this.options!.output);
  },

  async onPlayerApiReady(_: MusicPlayer, context) {
    this.options = await context.getConfig();
    // getUserMedia is only a permission probe so that enumerateDevices()
    // returns device labels — release the mic immediately instead of
    // keeping it captured for the whole session. Without mic access the
    // plugin still works, just with empty device labels
    try {
      this.permissionProbe = await navigator.mediaDevices.getUserMedia({
        audio: true,
        video: false,
      });
      this.permissionProbe.getTracks().forEach((track) => track.stop());
    } catch {
      // NotAllowedError / NotFoundError — continue initialization
    }
    navigator.mediaDevices.ondevicechange = async () =>
      await updateDeviceList(context);

    document.addEventListener(
      'peard:audio-can-play',
      this.audioCanPlayHandler,
      {
        once: true,
        passive: true,
      },
    );
    await updateDeviceList(context);
  },

  stop() {
    document.removeEventListener(
      'peard:audio-can-play',
      this.audioCanPlayHandler,
    );
    navigator.mediaDevices.ondevicechange = null;
    this.permissionProbe?.getTracks().forEach((track) => track.stop());
    this.permissionProbe = undefined;
  },

  async onConfigChange(config) {
    this.options = config;
    await updateSinkId(this.audioContext, config.output);
  },
});
