import { afterEach, expect, it, vi } from 'vitest';
import { Logger } from '../utils/Logger.js';
import { H264Decoder } from './DecoderRegistry.js';

afterEach(() => vi.unstubAllGlobals());

function fixture(wall: boolean) {
  const instances: VideoDecoderInit[] = [];
  const configs: VideoDecoderConfig[] = [];
  const chunks: number[] = [];
  vi.stubGlobal('VideoDecoder', class {
    state = 'configured';
    constructor(init: VideoDecoderInit) { instances.push(init); }
    configure(c: VideoDecoderConfig) { configs.push(c); }
    decode(c: EncodedVideoChunk) { chunks.push(c.timestamp); }
    close() { this.state = 'closed'; }
  });
  vi.stubGlobal('EncodedVideoChunk', class {
    constructor(init: EncodedVideoChunkInit) { Object.assign(this, init); }
  });
  const decoder = new H264Decoder(vi.fn(), vi.fn(), new Logger('test', 'silent'), wall);
  return { instances, configs, chunks, decoder };
}

it('keeps the original profile and waits for a keyframe on software recovery', () => {
  const { instances, configs, chunks, decoder } = fixture(true);
  const packet = new Uint8Array([0, 0, 0, 1, 0x65]);
  const sps = new Uint8Array([1, 100, 0, 30]);
  decoder.decode(packet, 0, true, 'avc1.64001e', sps);
  instances[0].error(new DOMException('Decoder quota exceeded'));
  expect(configs.at(-1)).toMatchObject({ hardwareAcceleration: 'prefer-software', codec: 'avc1.64001e', description: sps });
  decoder.decode(packet, 40000, false);
  decoder.decode(packet, 80000, true);
  expect(chunks).toEqual([0, 80000]);
  decoder.destroy();
  instances[1].error(new DOMException('late error'));
  expect(instances).toHaveLength(2);
});

it('keeps standalone players and established streams on the original recovery path', () => {
  for (const wall of [false, true]) {
    const { instances, configs, decoder } = fixture(wall);
    if (wall) instances[0].output({ timestamp: 0, duration: 40000 } as VideoFrame);
    instances[0].error(new DOMException('Malformed input'));
    expect(configs.at(-1)?.hardwareAcceleration).toBe('prefer-hardware');
    decoder.destroy();
  }
});
