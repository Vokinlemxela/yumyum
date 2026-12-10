import { describe, it, expect, vi } from 'vitest';
import { WallSurface } from './WallSurface.js';

function fixture() {
  const gl = {
    getParameter: () => [4096, 4096],
    createProgram: () => ({}), createTexture: () => ({}), createShader: () => ({}),
    getProgramParameter: () => true, shaderSource: vi.fn(), compileShader: vi.fn(),
    attachShader: vi.fn(), deleteShader: vi.fn(), linkProgram: vi.fn(), useProgram: vi.fn(),
    bindTexture: vi.fn(), texParameteri: vi.fn(), enable: vi.fn(), deleteProgram: vi.fn(),
    deleteTexture: vi.fn(), viewport: vi.fn(), scissor: vi.fn(), clear: vi.fn(),
    drawArrays: vi.fn(), texImage2D: vi.fn(), getError: () => 0, NO_ERROR: 0,
  };
  const view = Object.assign(new EventTarget(), { devicePixelRatio: 2 });
  let left = 10;
  const copy = { getContext: () => ({ drawImage: vi.fn() }), toDataURL: () => 'png' };
  const ownerDocument = { defaultView: view, createElement: () => copy };
  const canvas = Object.assign(new EventTarget(), {
    ownerDocument, getContext: () => gl, width: 0, height: 0,
    getBoundingClientRect: () => ({left: 10, bottom: 150, width: 200, height: 100}),
  }) as unknown as HTMLCanvasElement;
  const tile = {
    ownerDocument, width: 0, height: 0, setAttribute: vi.fn(), removeAttribute: vi.fn(),
    getBoundingClientRect: () => ({left, bottom: 150, width: 100, height: 100}),
  } as unknown as HTMLCanvasElement;
  const wall = new WallSurface(canvas);
  const output = { transferFromImageBitmap: vi.fn() } as unknown as ImageBitmapRenderingContext;
  wall.add(tile);
  const paint = () => wall.present(tile, { displayWidth: 640, displayHeight: 320 } as VideoFrame, output);
  return { wall, canvas, gl, tile, paint, output, view, copy, move: () => { left += 100; } };
}

describe('single presentation canvas', () => {
  it('fits the tile, clears its former rectangle and follows the screen scale', () => {
    const { wall, gl, paint, move, view, canvas, tile } = fixture();
    expect(paint()).toBe(true);
    expect(gl.viewport).toHaveBeenCalledWith(0, 50, 200, 100);
    move();
    wall.layout();
    expect(gl.scissor).toHaveBeenLastCalledWith(0, 50, 200, 100);
    expect(gl.clear).toHaveBeenCalledOnce();
    view.devicePixelRatio = 1;
    view.dispatchEvent(new Event('resize'));
    expect(canvas.width).toBe(200);
    paint();
    expect(gl.viewport).toHaveBeenLastCalledWith(100, 25, 100, 50);
    wall.remove(tile);
    expect(tile.removeAttribute).toHaveBeenCalledWith('data-yum-wall');
    expect(paint()).toBe(false);
    wall.destroy();
  });

  it('uses only the next source frame for a snapshot and cancels pending requests on removal', async () => {
    const { paint, wall, tile, copy } = fixture();
    paint();
    const first = wall.snapshot(tile);
    paint();
    expect(await first).toBe('png');
    expect(copy).toMatchObject({width:640, height:320});
    const second = wall.snapshot(tile);
    wall.destroy();
    expect(await second).toBeNull();
  });

  it('reveals individual output on context loss and retries on restore', () => {
    const { paint, wall, canvas, tile, gl } = fixture();
    paint();
    const loss = new Event('webglcontextlost', {cancelable:true});
    canvas.dispatchEvent(loss);
    expect(loss.defaultPrevented).toBe(true);
    expect(tile.removeAttribute).toHaveBeenCalled();
    expect(paint()).toBe(false);
    canvas.dispatchEvent(new Event('webglcontextrestored'));
    expect(paint()).toBe(true);
    wall.destroy();
    expect(gl.deleteTexture).toHaveBeenCalledOnce();
    expect(gl.deleteProgram).toHaveBeenCalledOnce();
    canvas.dispatchEvent(new Event('webglcontextrestored'));
    expect(paint()).toBe(false);
  });

  it('retires a failing texture upload without repeated driver calls', () => {
    const { paint, wall, gl } = fixture();
    expect(paint()).toBe(true);
    gl.texImage2D.mockImplementationOnce(() => { throw Error('Unsupported'); });
    expect(paint()).toBe(false);
    expect(paint()).toBe(false);
    expect(gl.texImage2D).toHaveBeenCalledTimes(2);
    expect(gl.clear).toHaveBeenCalledOnce();
    wall.destroy();
  });
});
