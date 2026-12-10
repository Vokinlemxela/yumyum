import { WebGLVideoRenderer, type YUVFrameData } from './WebGLVideoRenderer.js';
import { WallSurface } from './WallSurface.js';
import type { Logger } from '../utils/Logger.js';

export interface WallTileRenderer {
  onFallback?: WebGLVideoRenderer['onFallback'];
  onRecovered?: () => void;
  renderVideoFrame(frame: VideoFrame | ImageBitmap): void;
  renderYUV(frame: YUVFrameData): void;
  drawGapPlaceholder(): void;
  getRenderMode(): 'webgl-shared' | 'webgl-lost';
  destroy(): void;
}

interface Surface {
  canvas: OffscreenCanvas;
  renderer: WebGLVideoRenderer;
  lost: boolean;
}

/** Independent timelines with optional composition onto one visible canvas. */
export class SharedWebGLWall {
  constructor(private readonly options: { directVideoFrames?: boolean } = {}) {}

  private presentation?: WallSurface;
  private canvases = new Set<HTMLCanvasElement>();

  /** Optional second layer enables batched GPU imports with WebGL2 fallback. Null restores direct output. */
  setPresentationCanvas(canvas: HTMLCanvasElement | null, accelerated?: HTMLCanvasElement): boolean {
    if (canvas && this.presentation?.canvas === canvas && this.presentation.accelerated === accelerated) return true;
    this.presentation?.destroy();
    this.presentation = undefined;
    if (!canvas) return false;
    try {
      this.presentation = new WallSurface(canvas, accelerated);
      for (const c of this.canvases) this.presentation.add(c);
      this.presentation.layout();
      return true;
    } catch {
      this.presentation?.destroy();
      this.presentation = undefined;
      return false;
    }
  }

  /** Call after reordering tiles without resizing them. Resize events are observed automatically. */
  updateLayout(): void { this.presentation?.layout(); }

  /** Capture one source at its native dimensions, never the neighbouring tiles. */
  async snapshot(canvas: HTMLCanvasElement): Promise<string | null> {
    return this.presentation?.snapshot(canvas) ?? canvas.toDataURL('image/png');
  }

  private surface?: Surface;
  private unavailable = false;
  private tiles = new Set<WallTileRenderer>();

  attach(canvas: HTMLCanvasElement, style: 'black' | 'no-signal' | 'none', logger: Logger): WallTileRenderer | undefined {
    if (this.unavailable || typeof OffscreenCanvas === 'undefined' ||
        typeof ImageBitmapRenderingContext === 'undefined' || !OffscreenCanvas.prototype.transferToImageBitmap) return;
    if (!this.surface) {
      const target = new OffscreenCanvas(1, 1);
      const renderer = new WebGLVideoRenderer(target, 'black', logger);
      if (!renderer.tryInitWebGL()) {
        renderer.destroy();
        this.unavailable = true;
        return;
      }
      const surface = { canvas: target, renderer, lost: false };
      renderer.onFallback = reason => {
        surface.lost = true;
        for (const tile of this.tiles) tile.onFallback?.(reason);
      };
      renderer.onRecovered = () => {
        surface.lost = false;
        for (const tile of this.tiles) tile.onRecovered?.();
      };
      this.surface = surface;
    }
    const surface = this.surface;
    const output = canvas.getContext('bitmaprenderer');
    if (!output) {
      this.releaseIfEmpty();
      return;
    }
    this.canvases.add(canvas);
    this.presentation?.add(canvas);
    let attached = true;
    let generation = 0;
    let pending = false;
    let primed = false;
    let direct = !!this.options.directVideoFrames && typeof createImageBitmap === 'function' && typeof VideoFrame !== 'undefined';

    // Chrome can present a decoded frame without an intermediate RGBA draw.
    // The caller closes its VideoFrame immediately. Never queue conversions
    // or let an old completion overwrite a gap, a replacement or a YUV frame.
    const submit = (frame: VideoFrame) => {
      const ticket = ++generation;
      pending = true;
      try {
        void createImageBitmap(frame).then(bitmap => {
          try {
            if (attached && !surface.lost && ticket === generation) {
              if (canvas.width !== bitmap.width) canvas.width = bitmap.width;
              if (canvas.height !== bitmap.height) canvas.height = bitmap.height;
              output.transferFromImageBitmap(bitmap);
            }
          } finally {
            bitmap.close();
          }
        }).catch(() => { direct = false; }).finally(() => { pending = false; });
        return true;
      } catch {
        direct = pending = false;
        return false;
      }
    };
    const present = () => {
      if (canvas.width !== surface.canvas.width) canvas.width = surface.canvas.width;
      if (canvas.height !== surface.canvas.height) canvas.height = surface.canvas.height;
      const bitmap = surface.canvas.transferToImageBitmap();
      try {
        output.transferFromImageBitmap(bitmap);
      } finally {
        bitmap.close();
      }
    };
    const tile: WallTileRenderer = {
      renderVideoFrame: frame => {
        if (!attached) return;
        if (this.presentation) {
          if (typeof VideoFrame !== 'undefined' && frame instanceof VideoFrame &&
              this.presentation.present(canvas, frame, output)) {
            generation++;
            primed = false;
            return;
          }
          if (canvas.hasAttribute('data-yum-wall')) this.presentation.hide(canvas);
        }
        if (surface.lost) return;
        // Synchronous first paint preserves the player readiness contract.
        if (primed && direct && frame instanceof VideoFrame) {
          if (!pending && submit(frame)) return;
          // If conversion has not completed by the next frame, keep playing
          // synchronously instead of accumulating work or freezing the tile.
        }
        generation++;
        surface.renderer.renderVideoFrame(frame);
        present();
        primed = true;
      },
      renderYUV: frame => {
        if (!attached || surface.lost) return;
        this.presentation?.hide(canvas);
        generation++;
        surface.renderer.renderYUV(frame);
        present();
      },
      drawGapPlaceholder: () => {
        if (!attached) return;
        this.presentation?.hide(canvas);
        if (style === 'none') return;
        generation++;
        primed = false;
        // Clearing the presentation surface preserves this tile's intrinsic size.
        output.transferFromImageBitmap(null);
      },
      getRenderMode: () => surface.lost ? 'webgl-lost' : 'webgl-shared',
      destroy: () => {
        if (!attached) return;
        attached = false;
        this.presentation?.remove(canvas);
        this.canvases.delete(canvas);
        output.transferFromImageBitmap(null);
        this.tiles.delete(tile);
        this.releaseIfEmpty();
      },
    };
    this.tiles.add(tile);
    return tile;
  }

  private releaseIfEmpty() {
    if (this.tiles.size === 0 && this.surface) {
      this.surface.renderer.destroy();
      this.surface = undefined;
    }
  }
}
