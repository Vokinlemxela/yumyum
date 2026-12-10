import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SharedWebGLWall } from './SharedWebGLWall.js';
import { Logger } from '../utils/Logger.js';

const draw = vi.hoisted(() => vi.fn());
vi.mock('./WebGLVideoRenderer.js', () => ({
  WebGLVideoRenderer: class {
    tryInitWebGL() { return true; }
    renderVideoFrame = draw;
    renderYUV = draw;
    destroy() {}
  },
}));

function bitmap() { return { width: 64, height: 48, close: vi.fn() }; }
function prepare(direct = true) {
  const transfer = vi.fn();
  const canvas = { getContext: () => ({ transferFromImageBitmap: transfer }) } as unknown as HTMLCanvasElement;
  const wall = new SharedWebGLWall({ directVideoFrames: direct });
  const tile = wall.attach(canvas, 'black', new Logger('test', 'silent'))!;
  const frame = Object.create(VideoFrame.prototype) as VideoFrame;
  tile.renderVideoFrame(frame);
  expect(draw).toHaveBeenCalledOnce();
  return { tile, transfer, frame, canvas };
}

describe('wall presentation', () => {
  beforeEach(() => {
    draw.mockReset();
    vi.stubGlobal('VideoFrame', class {});
    vi.stubGlobal('ImageBitmapRenderingContext', class {});
    vi.stubGlobal('OffscreenCanvas', class {
      width = 1;
      height = 1;
      transferToImageBitmap() { return bitmap(); }
    });
  });
  afterEach(() => vi.unstubAllGlobals());

  it('keeps the default synchronous and closes direct bitmaps after transfer', async () => {
    const image = bitmap();
    const convert = vi.fn().mockResolvedValue(image);
    vi.stubGlobal('createImageBitmap', convert);
    const plain = prepare(false);
    plain.tile.renderVideoFrame(plain.frame);
    expect(convert).not.toHaveBeenCalled();
    plain.tile.destroy();
    draw.mockReset();
    const { tile, frame, transfer, canvas } = prepare();
    tile.renderVideoFrame(frame);
    await Promise.resolve();
    expect(transfer).toHaveBeenLastCalledWith(image);
    expect(image.close).toHaveBeenCalledOnce();
    expect(canvas.width).toBe(64);
    tile.destroy();
  });

  it.each(['gap', 'destroy', 'newer frame', 'YUV'])('discards a late bitmap after %s', async action => {
    const image = bitmap();
    let finish!: () => void;
    const convert = vi.fn(() => new Promise(resolve => { finish = () => resolve(image); }));
    vi.stubGlobal('createImageBitmap', convert);
    const { tile, frame, transfer } = prepare();
    tile.renderVideoFrame(frame);
    if (action === 'gap') tile.drawGapPlaceholder();
    if (action === 'destroy') tile.destroy();
    if (action === 'newer frame') tile.renderVideoFrame(frame);
    if (action === 'YUV') tile.renderYUV({width: 2, height: 2, yPlane: new Uint8Array(4), uPlane: new Uint8Array(1), vPlane: new Uint8Array(1)});
    expect(convert).toHaveBeenCalledOnce();
    finish();
    await Promise.resolve();
    expect(transfer).not.toHaveBeenCalledWith(image);
    expect(image.close).toHaveBeenCalledOnce();
    tile.destroy();
  });

  it('reverts to the shared renderer after a rejected conversion', async () => {
    vi.stubGlobal('createImageBitmap', vi.fn().mockRejectedValue(new Error('unsupported frame')));
    const { tile, frame } = prepare();
    tile.renderVideoFrame(frame);
    await new Promise(resolve => setTimeout(resolve, 0));
    tile.renderVideoFrame(frame);
    expect(draw).toHaveBeenCalledTimes(2);
    tile.destroy();
  });
});
