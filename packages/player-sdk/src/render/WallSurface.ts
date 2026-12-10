import { ExternalWall } from './ExternalWall.js';

type Rect = [number, number, number, number];

interface Slot {
  rect?: Rect;
  failed?: boolean;
  active?: boolean;
  request?: (value: string | null) => void;
}

/** A retained drawing buffer lets each decoder update its own rectangle independently. */
export class WallSurface {
  private gl: WebGL2RenderingContext;
  private program?: WebGLProgram;
  private texture?: WebGLTexture;
  private slots = new Map<HTMLCanvasElement, Slot>();
  private observer?: ResizeObserver;
  private resolution?: MediaQueryList;
  private ratio = 1;
  private limit: number;
  private ready = false;

  private external?: ExternalWall;

  constructor(readonly canvas: HTMLCanvasElement, readonly accelerated?: HTMLCanvasElement) {
    const gl = canvas.getContext('webgl2', { preserveDrawingBuffer: true, alpha: true,
      antialias: false, stencil: false, depth: false });
    if (!gl) throw Error('WebGL2 unavailable');
    this.gl = gl;
    this.limit = Math.min(...gl.getParameter(gl.MAX_VIEWPORT_DIMS));
    this.init();
    canvas.addEventListener('webglcontextlost', this.lost);
    canvas.addEventListener('webglcontextrestored', this.restore);
    if (typeof ResizeObserver !== 'undefined') {
      this.observer = new ResizeObserver(this.layout);
      this.observer.observe(canvas);
    }
    canvas.ownerDocument.defaultView?.addEventListener('resize', this.layout);
    this.watchResolution();
    const gpu = canvas.ownerDocument.defaultView?.navigator?.gpu;
    if (gpu && accelerated && accelerated !== canvas) {
      this.external = new ExternalWall(accelerated, gpu, () => {
        if (!this.ready) return;
        // Do not expose old camera images underneath the transparent GPU layer.
        gl.scissor(0, 0, canvas.width, canvas.height);
        gl.clear(gl.COLOR_BUFFER_BIT);
        this.layout();
      });
    }
  }

  private watchResolution = () => {
    this.resolution?.removeEventListener('change', this.watchResolution);
    const view = this.canvas.ownerDocument.defaultView;
    this.resolution = view?.matchMedia?.(`(resolution: ${view.devicePixelRatio}dppx)`);
    this.resolution?.addEventListener('change', this.watchResolution);
    this.layout();
  }

  private init() {
    const gl = this.gl;
    const program = gl.createProgram();
    if (!program) throw Error('No shader program');
    const shader = (type: number, source: string) => {
      const s = gl.createShader(type);
      if (!s) throw Error('No shader');
      gl.shaderSource(s, source);
      gl.compileShader(s);
      gl.attachShader(program, s);
      gl.deleteShader(s);
    };
    try {
      shader(gl.VERTEX_SHADER, `#version 300 es
        out vec2 uv;
        void main() {
          vec2 p = vec2((gl_VertexID << 1) & 2, gl_VertexID & 2);
          uv = vec2(p.x, 1.0 - p.y);
          gl_Position = vec4(p * 2.0 - 1.0, 0, 1);
        }`);
      shader(gl.FRAGMENT_SHADER, `#version 300 es
        precision highp float;
        in vec2 uv;
        uniform sampler2D image;
        out vec4 color;
        void main() { color = texture(image, uv); }`);
      gl.linkProgram(program);
      if (!gl.getProgramParameter(program, gl.LINK_STATUS)) throw Error('Wall shader link failed');
      const texture = gl.createTexture();
      if (!texture) throw Error('No wall texture');
      this.program = program;
      this.texture = texture;
      gl.useProgram(program);
      gl.bindTexture(gl.TEXTURE_2D, texture);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      gl.enable(gl.SCISSOR_TEST);
      this.ready = true;
    } catch (error) {
      gl.deleteProgram(program);
      throw error;
    }
  }

  private lost = (e: Event) => {
    e.preventDefault();
    this.external?.destroy();
    this.ready = false;
    for (const c of this.slots.keys()) this.hide(c);
  };

  private restore = () => {
    try {
      this.init();
      for (const slot of this.slots.values()) slot.failed = false;
      this.layout();
    } catch { this.ready = false; }
  };

  add(c: HTMLCanvasElement) {
    this.slots.set(c, {});
    this.observer?.observe(c);
  }

  private measure(c: HTMLCanvasElement, bounds: DOMRect): Rect {
    const b = c.getBoundingClientRect();
    const ratio = this.ratio;
    if (!c.width || !c.height || !b.width || !b.height) return [0, 0, 0, 0];
    const scale = Math.min(b.width / c.width, b.height / c.height) * ratio;
    const w = Math.round(c.width * scale), h = Math.round(c.height * scale);
    const x = Math.round((b.left - bounds.left + b.width / 2) * ratio - w / 2);
    const y = Math.round((bounds.bottom - b.bottom + b.height / 2) * ratio - h / 2);
    return [x, y, w, h];
  }

  layout = () => {
    if (!this.ready) return;
    const bounds = this.canvas.getBoundingClientRect();
    this.ratio = Math.min(this.canvas.ownerDocument.defaultView?.devicePixelRatio || 1,
      this.limit / Math.max(1, bounds.width, bounds.height));
    const width = Math.max(1, Math.round(bounds.width * this.ratio));
    const height = Math.max(1, Math.round(bounds.height * this.ratio));
    if (this.canvas.width !== width) this.canvas.width = width;
    if (this.canvas.height !== height) this.canvas.height = height;
    this.external?.resize(width, height);
    for (const [c, slot] of this.slots) {
      const next = this.measure(c, bounds);
      if (slot.rect && slot.rect.some((n, i) => n !== next[i])) this.clear(c, slot);
      slot.rect = next;
    }
  };

  private clear(c: HTMLCanvasElement, slot: Slot) {
    if (slot.active && slot.rect && this.ready) {
      this.external?.clear(c, slot.rect);
      this.gl.scissor(...slot.rect);
      this.gl.clear(this.gl.COLOR_BUFFER_BIT);
    }
  }

  hide(c: HTMLCanvasElement) {
    const slot = this.slots.get(c);
    if (!slot) return;
    this.clear(c, slot);
    slot.active = false;
    c.removeAttribute('data-yum-wall');
    slot.request?.(null);
  }

  remove(c: HTMLCanvasElement) {
    this.hide(c);
    this.observer?.unobserve(c);
    this.slots.delete(c);
  }

  present(c: HTMLCanvasElement, frame: VideoFrame, output: ImageBitmapRenderingContext) {
    const slot = this.slots.get(c);
    if (!this.ready || !slot || slot.failed) return false;
    const gl = this.gl;
    try {
      if (!frame.displayWidth || !frame.displayHeight) return false;
      const changed = c.width !== frame.displayWidth || c.height !== frame.displayHeight;
      if (changed || !slot.rect) {
        this.clear(c, slot);
        if (changed) {
          c.width = frame.displayWidth;
          c.height = frame.displayHeight;
        }
        slot.rect = this.measure(c, this.canvas.getBoundingClientRect());
      }
      const rect = slot.rect;
      if (!rect || !rect[2] || !rect[3]) return false;
      if (!this.external?.present(c, frame, rect)) {
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, frame);
        gl.viewport(...rect);
        gl.scissor(...rect);
        gl.drawArrays(gl.TRIANGLES, 0, 3);
        if ((!slot.active || changed) && gl.getError() !== gl.NO_ERROR) throw Error('Unsupported wall frame');
      }
      if (!slot.active || changed) {
        output.transferFromImageBitmap(null);
        c.setAttribute('data-yum-wall', '');
        slot.active = true;
      }
      // Copy only the requested camera, at source size.
      if (slot.request) {
        try {
          const copy = c.ownerDocument.createElement('canvas');
          copy.width = c.width;
          copy.height = c.height;
          const ctx = copy.getContext('2d');
          ctx?.drawImage(frame, 0, 0);
          slot.request(ctx ? copy.toDataURL('image/png') : null);
        } catch {
          slot.request(null);
        }
      }
      return true;
    } catch {
      slot.failed = true;
      this.hide(c);
      return false;
    }
  }

  snapshot(c: HTMLCanvasElement): Promise<string | null> | undefined {
    const slot = this.slots.get(c);
    if (!slot?.active) return;
    slot.request?.(null);
    return new Promise(resolve => {
      const timeout = setTimeout(() => slot.request?.(null), 3000);
      slot.request = value => {
        clearTimeout(timeout);
        slot.request = undefined;
        resolve(value);
      };
    });
  }

  destroy() {
    this.external?.destroy();
    this.observer?.disconnect();
    this.resolution?.removeEventListener('change', this.watchResolution);
    this.canvas.ownerDocument.defaultView?.removeEventListener('resize', this.layout);
    this.canvas.removeEventListener('webglcontextlost', this.lost);
    this.canvas.removeEventListener('webglcontextrestored', this.restore);
    for (const c of this.slots.keys()) this.hide(c);
    this.slots.clear();
    if (this.texture) this.gl.deleteTexture(this.texture);
    if (this.program) this.gl.deleteProgram(this.program);
    this.ready = false;
  }
}
