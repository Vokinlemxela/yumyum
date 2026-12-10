import { afterEach, describe, it, expect, vi } from 'vitest';
import { ExternalWall } from './ExternalWall.js';

function fixture() {
  const callbacks = new Map<number, FrameRequestCallback>();
  let id = 0;
  vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => { callbacks.set(++id, cb); return id; });
  vi.stubGlobal('cancelAnimationFrame', (key: number) => callbacks.delete(key));
  vi.stubGlobal('GPUTextureUsage', { COPY_SRC: 1, COPY_DST: 2, RENDER_ATTACHMENT: 16 });
  const pass = { setViewport: vi.fn(), setScissorRect: vi.fn(), draw: vi.fn(), setPipeline: vi.fn(),
    setBindGroup: vi.fn(), end: vi.fn() };
  const buffer = { destroy: vi.fn(), createView: () => ({}) };
  const ctx = { configure: vi.fn(), unconfigure: vi.fn(), getCurrentTexture: () => ({}) };
  const canvas = { style: {}, getContext: () => ctx } as unknown as HTMLCanvasElement;
  const device = Object.assign(new EventTarget(), {
    limits: { maxTextureDimension2D: 4096 },
    queue: { submit: vi.fn() }, lost: new Promise(() => {}), destroy: vi.fn(),
    createTexture: () => buffer, createSampler: vi.fn(), createShaderModule: vi.fn(),
    createRenderPipelineAsync: async () => ({ getBindGroupLayout: vi.fn() }),
    createCommandEncoder: () => ({ beginRenderPass: () => pass, copyTextureToTexture: vi.fn(), finish: vi.fn() }),
    createBindGroup: vi.fn(), importExternalTexture: vi.fn(),
  });
  const gpu = { requestAdapter: async () => ({ requestDevice: async () => device }),
    getPreferredCanvasFormat: () => 'bgra8unorm' } as unknown as GPU;
  const ready = vi.fn(() => wall.resize(800, 600));
  const wall = new ExternalWall(canvas, gpu, ready);
  const tick = () => { for (const cb of callbacks.values()) cb(0); callbacks.clear(); };
  const frame = () => {
    const close = vi.fn();
    const source = { clone: () => ({ close }) } as unknown as VideoFrame;
    return { close, source };
  };
  return { canvas, device, ctx, wall, pass, ready, frame, tick, callbacks };
}

afterEach(() => vi.unstubAllGlobals());

describe('batched camera presentation', () => {
  const a = {} as HTMLCanvasElement;
  const b = {} as HTMLCanvasElement;
  const rect: [number, number, number, number] = [12, 20, 80, 60];

  it('submits the latest two tiles together and immediately releases superseded frames', async () => {
    const { wall, ready, callbacks, device, frame, pass, tick } = fixture();
    await vi.waitFor(() => expect(ready).toHaveBeenCalledOnce());
    const first = frame(), second = frame(), third = frame();
    wall.present(a, first.source, rect);
    wall.present(a, second.source, rect);
    wall.present(b, third.source, [120, 20, 80, 60]);
    expect(callbacks.size).toBe(1);
    expect(first.close).toHaveBeenCalledOnce();
    expect(second.close).not.toHaveBeenCalled();
    tick();
    expect(device.queue.submit).toHaveBeenCalledOnce();
    expect(pass.draw).toHaveBeenCalledTimes(2);
    expect(pass.setViewport).toHaveBeenCalledWith(12, 520, 80, 60, 0, 1);
    expect(second.close).toHaveBeenCalledOnce();
    expect(third.close).toHaveBeenCalledOnce();
    wall.destroy();
  });

  it('cancels stale images on removal, resize and disposal before the next refresh', async () => {
    const { wall, ready, callbacks, device, frame, pass, tick } = fixture();
    await vi.waitFor(() => expect(ready).toHaveBeenCalledOnce());
    const first = frame(), second = frame(), third = frame();
    wall.present(a, first.source, rect);
    wall.clear(a, rect);
    tick();
    expect(pass.draw).toHaveBeenCalledOnce();
    expect(device.importExternalTexture).not.toHaveBeenCalled();
    wall.present(b, second.source, rect);
    wall.resize(900, 700);
    wall.present(a, third.source, rect);
    wall.destroy();
    expect(callbacks.size).toBe(0);
    for (const f of [first, second, third]) expect(f.close).toHaveBeenCalledOnce();
  });

  it('returns to the original layer after a failed import without holding a frame', async () => {
    const { wall, ready, canvas, device, frame, ctx, tick } = fixture();
    await vi.waitFor(() => expect(ready).toHaveBeenCalledOnce());
    device.importExternalTexture.mockImplementationOnce(() => { throw Error('Unsupported'); });
    const first = frame();
    wall.present(a, first.source, rect);
    tick();
    expect(first.close).toHaveBeenCalledOnce();
    expect(canvas.style.visibility).toBe('hidden');
    expect(wall.present(a, first.source, rect)).toBe(false);
    wall.destroy();
    expect(ctx.unconfigure).toHaveBeenCalledOnce();
    expect(device.destroy).toHaveBeenCalledOnce();
  });

  it('does not configure a detached canvas after an asynchronous device request', async () => {
    const { wall, ready, device, ctx } = fixture();
    await Promise.resolve();
    wall.destroy();
    await vi.waitFor(() => expect(device.destroy).toHaveBeenCalledOnce());
    expect(ready).not.toHaveBeenCalled();
    expect(ctx.configure).not.toHaveBeenCalled();
  });
});
