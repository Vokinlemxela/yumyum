import { WebGLVideoRenderer, type YUVFrameData } from './WebGLVideoRenderer.js';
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

/** One shader pipeline per wall. Each visible canvas owns its last presented bitmap. */
export class SharedWebGLWall {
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
    let attached = true;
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
      renderVideoFrame(frame) {
        if (!attached || surface.lost) return;
        surface.renderer.renderVideoFrame(frame);
        present();
      },
      renderYUV(frame) {
        if (!attached || surface.lost) return;
        surface.renderer.renderYUV(frame);
        present();
      },
      drawGapPlaceholder() {
        if (!attached || style === 'none') return;
        // Clearing the presentation surface preserves this tile's intrinsic size.
        output.transferFromImageBitmap(null);
      },
      getRenderMode: () => surface.lost ? 'webgl-lost' : 'webgl-shared',
      destroy: () => {
        if (!attached) return;
        attached = false;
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
