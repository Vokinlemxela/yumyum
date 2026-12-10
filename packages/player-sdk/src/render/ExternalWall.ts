/// <reference types="@webgpu/types" />

type Rect = [number, number, number, number];
type Entry = { frame: VideoFrame; rect: Rect };
const shader = `
  struct Vertex { @builtin(position) pos: vec4f, @location(0) uv: vec2f };
  @vertex fn vs(@builtin(vertex_index) id: u32) -> Vertex {
    let p = vec2f(f32((id << 1u) & 2u), f32(id & 2u));
    return Vertex(vec4f(p * 2. - 1., 0., 1.), vec2f(p.x, 1. - p.y));
  }
  @group(0) @binding(0) var s: sampler;
  @group(0) @binding(1) var t: texture_external;
  @fragment fn fs(v: Vertex) -> @location(0) vec4f { return textureSampleBaseClampToEdge(t, s, v.uv); }
  @fragment fn erase(v: Vertex) -> @location(0) vec4f { return vec4f(0.); }
`;

/** Retain pixels, not decoded frames. Import each changed tile once per display refresh. */
export class ExternalWall {
  private pending = new Map<HTMLCanvasElement, Entry>();
  private clears: Rect[] = [];
  private counts = new WeakMap<HTMLCanvasElement, { submitted: number; replaced: number }>();
  private scheduled?: number;
  private stopped = false;
  private device?: GPUDevice;
  private context?: GPUCanvasContext;
  private pipeline?: GPURenderPipeline;
  private erase?: GPURenderPipeline;
  private bind?: GPUBindGroupLayout;
  private sampler?: GPUSampler;
  private format?: GPUTextureFormat;
  private buffer?: GPUTexture;
  private view?: GPUTextureView;

  constructor(private canvas: HTMLCanvasElement, gpu: GPU, activate: () => void) {
    canvas.style.visibility = 'hidden';
    void this.start(gpu).then(() => {
      if (!this.stopped) activate();
    }).catch(this.destroy);
  }

  private async start(gpu: GPU) {
    const adapter = await gpu.requestAdapter();
    if (this.stopped) return;
    if (!adapter || adapter.info?.isFallbackAdapter) throw Error('No hardware adapter');
    const device = await adapter.requestDevice();
    if (this.stopped) { device.destroy(); return; }
    this.device = device;
    void device.lost.then(this.destroy);
    device.addEventListener('uncapturederror', this.destroy);
    const context = this.canvas.getContext('webgpu');
    if (!context) throw Error('No GPU canvas');
    this.context = context;
    const format = this.format = gpu.getPreferredCanvasFormat();
    context.configure({ device, format, alphaMode: 'premultiplied',
      usage: GPUTextureUsage.COPY_DST | GPUTextureUsage.RENDER_ATTACHMENT });
    const module = device.createShaderModule({ code: shader });
    const create = (entryPoint: string) => device.createRenderPipelineAsync({
      layout: 'auto', vertex: { module, entryPoint: 'vs' },
      fragment: { module, entryPoint, targets: [{ format }] },
    });
    const [video, erase] = await Promise.all([create('fs'), create('erase')]);
    if (this.stopped) return;
    this.bind = video.getBindGroupLayout(0);
    this.sampler = device.createSampler({ minFilter: 'linear', magFilter: 'linear' });
    this.erase = erase;
    this.pipeline = video;
  }

  resize(width: number, height: number) {
    if (!this.pipeline || this.stopped || (this.buffer && this.canvas.width === width && this.canvas.height === height)) return;
    try {
      if (Math.max(width, height) > this.device!.limits.maxTextureDimension2D) return this.destroy();
      this.discard();
      this.buffer?.destroy();
      this.canvas.width = width;
      this.canvas.height = height;
      this.buffer = this.device!.createTexture({ size: [width, height], format: this.format!,
        usage: GPUTextureUsage.COPY_SRC | GPUTextureUsage.RENDER_ATTACHMENT });
      this.view = this.buffer.createView();
    } catch { this.destroy(); }
  }

  present(tile: HTMLCanvasElement, source: VideoFrame, rect: Rect) {
    if (!this.buffer) return false;
    try {
      const previous = this.pending.get(tile);
      if (!this.counts.has(tile)) this.counts.set(tile, { submitted: 0, replaced: 0 });
      if (previous) {
        previous.frame.close();
        this.counts.get(tile)!.replaced++;
      }
      this.pending.set(tile, { frame: source.clone(), rect });
      this.schedule();
      return true;
    } catch { this.destroy(); return false; }
  }

  clear(tile: HTMLCanvasElement, rect: Rect) {
    if (!this.buffer) return;
    this.pending.get(tile)?.frame.close();
    this.pending.delete(tile);
    this.clears.push(rect);
    this.schedule();
  }

  private schedule() {
    this.scheduled ??= requestAnimationFrame(this.draw);
  }

  private draw = () => {
    this.scheduled = undefined;
    try {
      const { width, height } = this.canvas;
      const d = this.device!;
      const encoder = d.createCommandEncoder();
      const pass = encoder.beginRenderPass({ colorAttachments: [
        { view: this.view!, loadOp: 'load', storeOp: 'store' },
      ] });
      const position = ([x, y, w, h]: Rect) => {
        const top = height - y - h;
        const left = Math.max(x, 0), upper = Math.max(top, 0);
        const right = Math.min(width, x + w), lower = Math.min(height, top + h);
        if (right <= left || lower <= upper) return false;
        pass.setViewport(x, top, w, h, 0, 1);
        pass.setScissorRect(left, upper, right - left, lower - upper);
        return true;
      };
      if (this.clears.length) {
        pass.setPipeline(this.erase!);
        for (const rect of this.clears) if (position(rect)) pass.draw(3);
      }
      pass.setPipeline(this.pipeline!);
      for (const [tile, { frame, rect }] of this.pending) {
        if (!position(rect)) { frame.close(); this.pending.delete(tile); continue; }
        const group = d.createBindGroup({ layout: this.bind!, entries: [
          { binding: 0, resource: this.sampler! },
          { binding: 1, resource: d.importExternalTexture({ source: frame }) },
        ] });
        pass.setBindGroup(0, group);
        pass.draw(3);
      }
      pass.end();
      encoder.copyTextureToTexture({ texture: this.buffer! },
        { texture: this.context!.getCurrentTexture() }, [width, height]);
      d.queue.submit([encoder.finish()]);
      for (const tile of this.pending.keys()) this.counts.get(tile)!.submitted++;
      this.canvas.style.visibility = 'visible';
    } catch { this.destroy(); }
    finally { this.discard(); }
  };

  private discard() {
    if (this.scheduled !== undefined) cancelAnimationFrame(this.scheduled);
    this.scheduled = undefined;
    for (const { frame } of this.pending.values()) frame.close();
    this.pending.clear();
    this.clears.length = 0;
  }

  destroy = () => {
    if (this.stopped) return;
    this.stopped = true;
    this.canvas.style.visibility = 'hidden';
    this.discard();
    this.buffer?.destroy();
    this.buffer = undefined;
    this.view = undefined;
    this.context?.unconfigure();
    this.device?.removeEventListener('uncapturederror', this.destroy);
    this.device?.destroy();
    this.device = undefined;
    this.pipeline = this.erase = this.sampler = this.bind = undefined;
  };
}
