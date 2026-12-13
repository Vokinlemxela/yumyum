import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { WebGLVideoRenderer, YUVFrameData } from './WebGLVideoRenderer.js';
import { WebGLContextPool } from './WebGLContextPool.js';
import { SharedWebGLWall, YumYumPlayer } from '../index.js';
import type { MediaPacket } from '../sync/LivePacketQueue.js';
import { Logger } from '../utils/Logger.js';

describe('WebGLVideoRenderer & WebGLContextPool', () => {
  let logger: Logger;
  let mockCanvas: any;
  let mockGL: any;
  let mock2D: any;

  beforeEach(() => {
    logger = new Logger('test', 'silent');
    WebGLContextPool.clear();

    // Reset static probe state so context tests run fresh
    (WebGLVideoRenderer as any)._webgl2Usable = true;

    // Create minimal mock WebGL2 context
    mockGL = {
      createShader: vi.fn().mockReturnValue({}),
      shaderSource: vi.fn(),
      compileShader: vi.fn(),
      getShaderParameter: vi.fn().mockReturnValue(true),
      createProgram: vi.fn().mockReturnValue({}),
      attachShader: vi.fn(),
      linkProgram: vi.fn(),
      getProgramParameter: vi.fn().mockReturnValue(true),
      createBuffer: vi.fn().mockReturnValue({}),
      bindBuffer: vi.fn(),
      bufferData: vi.fn(),
      useProgram: vi.fn(),
      uniform1i: vi.fn(),
      getUniformLocation: vi.fn().mockReturnValue({}),
      getAttribLocation: vi.fn().mockReturnValue(1),
      enableVertexAttribArray: vi.fn(),
      vertexAttribPointer: vi.fn(),
      viewport: vi.fn(),
      clear: vi.fn(),
      activeTexture: vi.fn(),
      bindTexture: vi.fn(),
      texSubImage2D: vi.fn(),
      createTexture: vi.fn().mockReturnValue({}),
      texParameteri: vi.fn(),
      texStorage2D: vi.fn(),
      deleteTexture: vi.fn(),
      deleteShader: vi.fn(),
      deleteProgram: vi.fn(),
      deleteBuffer: vi.fn(),
      drawArrays: vi.fn(),
      getExtension: vi.fn().mockReturnValue({ loseContext: vi.fn() }),
    };

    // Create mock 2D context
    mock2D = {
      createImageData: vi.fn().mockReturnValue({ data: new Uint8Array(16) }),
      putImageData: vi.fn(),
      drawImage: vi.fn(),
      fillRect: vi.fn(),
      strokeRect: vi.fn(),
      beginPath: vi.fn(),
      moveTo: vi.fn(),
      lineTo: vi.fn(),
      stroke: vi.fn(),
      arc: vi.fn(),
      fill: vi.fn(),
      fillText: vi.fn(),
    };

    mockCanvas = {
      width: 0,
      height: 0,
      getContext: vi.fn().mockImplementation((type: string) => {
        if (type === 'webgl2') return mockGL;
        if (type === '2d') return mock2D;
        return null;
      }),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    };
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('allocates context pool slot and renders WebGL on first frame', () => {
    const renderer = new WebGLVideoRenderer(mockCanvas, 'black', logger);
    expect(WebGLContextPool.getGLCount()).toBe(0);

    const frame: YUVFrameData = {
      width: 320,
      height: 180,
      yPlane: new Uint8Array(320 * 180),
      uPlane: new Uint8Array(160 * 90),
      vPlane: new Uint8Array(160 * 90),
    };

    renderer.renderYUV(frame);

    expect(WebGLContextPool.getGLCount()).toBe(1);
    expect(renderer.getRenderMode()).toBe('webgl');
    expect(mockCanvas.getContext).toHaveBeenCalledWith('webgl2', expect.any(Object));
    expect(mockGL.useProgram).toHaveBeenCalled();

    renderer.destroy();
    expect(WebGLContextPool.getGLCount()).toBe(0);
  });

  it('caches shader locations and does not query getAttrib/UniformLocation on hot path', () => {
    const renderer = new WebGLVideoRenderer(mockCanvas, 'black', logger);
    const frame: YUVFrameData = {
      width: 320,
      height: 180,
      yPlane: new Uint8Array(320 * 180),
      uPlane: new Uint8Array(160 * 90),
      vPlane: new Uint8Array(160 * 90),
    };

    // First frame initializes shaders and queries locations
    renderer.renderYUV(frame);
    const initialAttribCalls = mockGL.getAttribLocation.mock.calls.length;
    const initialUniformCalls = mockGL.getUniformLocation.mock.calls.length;
    expect(initialAttribCalls).toBeGreaterThan(0);
    expect(initialUniformCalls).toBeGreaterThan(0);

    // Second frame should NOT invoke getAttribLocation or getUniformLocation
    mockGL.getAttribLocation.mockClear();
    mockGL.getUniformLocation.mockClear();

    renderer.renderYUV(frame);
    expect(mockGL.getAttribLocation).not.toHaveBeenCalled();
    expect(mockGL.getUniformLocation).not.toHaveBeenCalled();

    renderer.destroy();
  });

  it.each(['h264', 'h265'] as const)('only creates the %s decoder used by a wall tile', async codec => {
    const created = vi.fn();
    const closed = vi.fn();
    const probe = vi.fn().mockResolvedValue({ supported: true });
    vi.stubGlobal('VideoDecoder', class {
      static isConfigSupported = probe;
      constructor() { created(); }
      state = 'configured';
      configure() {}
      async flush() {}
      close = closed;
    });
    const player = new YumYumPlayer({ canvas: mockCanvas, sharedWebGL: new SharedWebGLWall() });
    const internal = player as unknown as { decodePacket(packet: MediaPacket): void };
    try {
      player.getTelemetry();
      expect(created).not.toHaveBeenCalled();
      expect(probe).not.toHaveBeenCalled();
      const packet: MediaPacket = { type: 'VIDEO', codec, pts: 0, data: new Uint8Array([1]) };
      internal.decodePacket(packet);
      internal.decodePacket(packet);
      await Promise.resolve();
      expect(created).toHaveBeenCalledOnce();
      expect(probe).toHaveBeenCalledTimes(codec === 'h265' ? 1 : 0);
      player.destroy();
      expect(closed).toHaveBeenCalledOnce();
      internal.decodePacket({ type: 'VIDEO', codec: 'h264', pts: 1, data: new Uint8Array([1]) });
      expect(created).toHaveBeenCalledOnce();
    } finally {
      player.destroy();
      vi.unstubAllGlobals();
    }
  });

  it.each([true, false])('keeps excess live packets compressed under decoder pressure (muted: %s)', muted => {
    vi.useFakeTimers();
    const player = new YumYumPlayer({ canvas: mockCanvas, sharedWebGL: new SharedWebGLWall(), muted, deferMutedAudio: true });
    let pending = 0;
    const sent: number[] = [];
    player['decoders'].register('h264', {
      pendingFrames: () => pending,
      decode: (_, timestamp) => { sent.push(timestamp); pending++; },
      flush() {},
      destroy() {},
    });
    try {
      for (let i = 0; i < 25; i++) {
        player['livePackets'].push({ type: 'VIDEO', codec: 'h264', pts: i / 25, data: new Uint8Array(1) });
      }
      vi.advanceTimersByTime(300);
      expect(pending).toBe(muted ? 4 : 12);
      pending -= 2;
      vi.advanceTimersByTime(50);
      expect(pending).toBe(muted ? 4 : 12);
      expect(sent).toEqual(Array.from({ length: muted ? 6 : 14 }, (_, i) => i * 40_000));
    } finally {
      player.destroy();
      vi.useRealTimers();
    }
  });

  it('does not start audio on navigation away from a muted idle archive', async () => {
    vi.stubGlobal('window', {});
    vi.stubGlobal('document', new EventTarget());
    const player = new YumYumPlayer({ canvas: mockCanvas, muted: true });
    const resume = vi.spyOn(player['audioRenderer'], 'resume').mockResolvedValue();
    try {
      player['lifecycleState'] = 'LOADED';
      document.dispatchEvent(new Event('pointerdown'));
      document.dispatchEvent(new Event('click'));
      expect(resume).not.toHaveBeenCalled();
      player.mute(false);
      expect(resume).toHaveBeenCalledOnce();
    } finally {
      player.destroy();
      vi.unstubAllGlobals();
    }
  });

  it('keeps a muted live wall silent until an explicit unmute', async () => {
    const player = new YumYumPlayer({ canvas: mockCanvas, muted: true, deferMutedAudio: true });
    const internal = player as unknown as {
      lifecycleState: string;
      isInitialized: boolean;
      audioRenderer: { resume(): Promise<void> };
      playbackController: { start(): void };
    };
    const resume = vi.spyOn(internal.audioRenderer, 'resume').mockResolvedValue();
    vi.spyOn(internal.playbackController, 'start').mockImplementation(() => {});
    try {
      internal.lifecycleState = 'LOADED';
      internal.isInitialized = true;
      await player.play();
      await player.unlockAudio();
      player.setVolume(0.5);
      expect(resume).not.toHaveBeenCalled();
      player.mute(false);
      expect(resume).toHaveBeenCalledOnce();
    } finally { player.destroy(); }
  });

  it('preserves Auto and the caller ceiling across overflow and context restoration', () => {
    const player = new YumYumPlayer({ canvas: mockCanvas });
    player.setQualityMode('auto');
    const renderer = (player as unknown as { videoRenderer: WebGLVideoRenderer }).videoRenderer;
    try {
      renderer.onFallback?.('overflow');
      expect(player.getMaxQualityKind()).toBe('sub');
      expect(player.getQualityMode()).toBe('auto');
      player.setMaxQualityKind(null);
      expect(player.getMaxQualityKind()).toBe('sub');
      const restored = mockCanvas.addEventListener.mock.calls.find(([name]: [string]) => name === 'webglcontextrestored')[1];
      restored();
      expect(player.getMaxQualityKind()).toBe(null);
      expect(player.getQualityMode()).toBe('auto');
      renderer.onFallback?.('overflow');
      player.setMaxQualityKind('sub');
      restored();
      expect(player.getMaxQualityKind()).toBe('sub');
    } finally { player.destroy(); }
  });

  it('enforces context limit and triggers overflow fallback', () => {
    const renderers: WebGLVideoRenderer[] = [];
    const fallbacks: string[] = [];

    // Create 10 renderers
    for (let i = 0; i < 10; i++) {
      const r = new WebGLVideoRenderer(mockCanvas, 'black', logger);
      r.onFallback = (reason) => {
        fallbacks.push(reason);
      };
      renderers.push(r);
    }

    const frame = {
      width: 320,
      height: 180,
      close: vi.fn(),
    } as any;

    // Render on all of them
    for (const r of renderers) {
      r.renderVideoFrame(frame);
    }

    // Limit is 8 GL slots (TimingPolicy.MAX_GL_CONTEXTS)
    expect(WebGLContextPool.getGLCount()).toBe(8);

    // The first 8 should be webgl, remaining 2 should be overflowed
    expect(renderers[0].getRenderMode()).toBe('webgl');
    expect(renderers[7].getRenderMode()).toBe('webgl');
    expect(renderers[8].getRenderMode()).toBe('2d-overflow');
    expect(renderers[9].getRenderMode()).toBe('2d-overflow');

    expect(fallbacks).toContain('overflow');
    expect(fallbacks).toHaveLength(2);

    // Clean up
    for (const r of renderers) {
      r.destroy();
    }
    expect(WebGLContextPool.getGLCount()).toBe(0);
  });

  it('drops raw YUV frames if JS fallback cell limit is exceeded', () => {
    const renderers: WebGLVideoRenderer[] = [];
    // Disable webgl2 entirely so all renderers fall back to JS per-pixel YUV rendering
    (WebGLVideoRenderer as any)._webgl2Usable = false;

    for (let i = 0; i < 4; i++) {
      renderers.push(new WebGLVideoRenderer(mockCanvas, 'black', logger));
    }

    const frame: YUVFrameData = {
      width: 160,
      height: 90,
      yPlane: new Uint8Array(160 * 90),
      uPlane: new Uint8Array(80 * 45),
      vPlane: new Uint8Array(80 * 45),
    };

    for (const r of renderers) {
      r.renderYUV(frame);
    }

    // TimingPolicy.MAX_JS_CELLS is 2
    expect(WebGLContextPool.getJSCount()).toBe(2);
    expect(renderers[0].getRenderMode()).toBe('js-fallback');
    expect(renderers[1].getRenderMode()).toBe('js-fallback');
    expect(renderers[2].getRenderMode()).toBe('js-fallback-dropped');
    expect(renderers[3].getRenderMode()).toBe('js-fallback-dropped');

    for (const r of renderers) {
      r.destroy();
    }
    expect(WebGLContextPool.getJSCount()).toBe(0);
  });

  it('re-allocates YUV textures after context restore even when frame size is unchanged (RES-H1)', () => {
    const renderer = new WebGLVideoRenderer(mockCanvas, 'black', logger);

    const frame: YUVFrameData = {
      width: 320,
      height: 180,
      yPlane: new Uint8Array(320 * 180),
      uPlane: new Uint8Array(160 * 90),
      vPlane: new Uint8Array(160 * 90),
    };

    // First frame: initializes WebGL and allocates the Y/U/V textures.
    renderer.renderYUV(frame);
    expect(mockGL.createTexture).toHaveBeenCalledTimes(3);
    expect(mockGL.texStorage2D).toHaveBeenCalledTimes(3);

    // Simulate the browser firing 'webglcontextlost' then 'webglcontextrestored'
    // by invoking the handlers the renderer registered via addEventListener.
    const lostHandler = mockCanvas.addEventListener.mock.calls.find(
      (call: unknown[]) => call[0] === 'webglcontextlost'
    )?.[1];
    const restoredHandler = mockCanvas.addEventListener.mock.calls.find(
      (call: unknown[]) => call[0] === 'webglcontextrestored'
    )?.[1];
    expect(lostHandler).toBeTypeOf('function');
    expect(restoredHandler).toBeTypeOf('function');

    lostHandler({ preventDefault: vi.fn() });
    expect(WebGLContextPool.getGLCount()).toBe(0);

    restoredHandler();
    expect(WebGLContextPool.getGLCount()).toBe(1);

    // The bug (RES-H1): lastWidth/lastHeight must be reset on restore, otherwise
    // a same-dimension frame skips allocateTextures and binds the null textures
    // left behind by handleContextRestored, rendering blank.
    expect((renderer as any).lastWidth).toBe(0);
    expect((renderer as any).lastHeight).toBe(0);
    expect((renderer as any).yTexture).toBeNull();

    mockGL.createTexture.mockClear();
    mockGL.texStorage2D.mockClear();
    mockGL.bindTexture.mockClear();

    // Same dimensions as the first frame — this must still re-allocate textures
    // because the underlying GL context (and its texture objects) was lost.
    renderer.renderYUV(frame);

    expect(mockGL.createTexture).toHaveBeenCalledTimes(3);
    expect(mockGL.texStorage2D).toHaveBeenCalledTimes(3);
    expect((renderer as any).yTexture).not.toBeNull();
    expect((renderer as any).uTexture).not.toBeNull();
    expect((renderer as any).vTexture).not.toBeNull();
    // Never bind a null texture handle for the Y plane after restore.
    expect(mockGL.bindTexture).not.toHaveBeenCalledWith(expect.anything(), null);
    expect(renderer.getRenderMode()).toBe('webgl');

    renderer.destroy();
  });

  it('prevents visual resize flash for degenerate microscopic initial frames', () => {
    const renderer = new WebGLVideoRenderer(mockCanvas, 'black', logger);

    // Initialize with a real size frame
    const realFrame = {
      width: 1280,
      height: 720,
      close: vi.fn(),
    } as any;
    renderer.renderVideoFrame(realFrame);
    expect(mockCanvas.width).toBe(1280);
    expect(mockCanvas.height).toBe(720);

    // Now render a degenerate 16x16 frame
    const degenerateFrame = {
      width: 16,
      height: 16,
      close: vi.fn(),
    } as any;
    renderer.renderVideoFrame(degenerateFrame);

    // Canvas size should remain 1280x720, avoiding visual layout flash!
    expect(mockCanvas.width).toBe(1280);
    expect(mockCanvas.height).toBe(720);

    renderer.destroy();
  });
});
