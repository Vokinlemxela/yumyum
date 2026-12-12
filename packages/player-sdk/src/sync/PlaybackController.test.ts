import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { PlaybackController } from './PlaybackController.js';
import { LivePacketQueue } from './LivePacketQueue.js';
import { Logger } from '../utils/Logger.js';

// PlaybackController.start() schedules a tick via requestAnimationFrame, which
// is absent in the default node test environment. Stub it so it never fires
// (returns a handle without invoking the callback), keeping the clock static
// between our explicit performance.now() steps.
beforeEach(() => {
  vi.stubGlobal('requestAnimationFrame', () => 1);
  vi.stubGlobal('cancelAnimationFrame', () => {});
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const makeController = (audioClock: (() => number | null) | null = null) =>
  new PlaybackController(audioClock, null, null, null, null, undefined, undefined, undefined, new Logger('test', 'silent'));

describe('PlaybackController playback rate', () => {
  it('defaults to 1x', () => {
    expect(makeController().getPlaybackRate()).toBe(1);
  });

  it('advances the system clock in real time at 1x', () => {
    const now = vi.spyOn(performance, 'now').mockReturnValue(1000); // ms
    const c = makeController();
    c.start(); // anchors playStartTime = 1.0s, mediaStartClock = 0
    now.mockReturnValue(3000); // +2s of real time
    expect(c.getCurrentTime()).toBeCloseTo(2, 6);
  });

  it('advances twice as fast at 2x', () => {
    const now = vi.spyOn(performance, 'now').mockReturnValue(1000);
    const c = makeController();
    c.start();
    c.setPlaybackRate(2);
    now.mockReturnValue(3000); // +2s real
    expect(c.getCurrentTime()).toBeCloseTo(4, 6); // scaled 2x
  });

  it('advances half as fast at 0.5x', () => {
    const now = vi.spyOn(performance, 'now').mockReturnValue(1000);
    const c = makeController();
    c.start();
    c.setPlaybackRate(0.5);
    now.mockReturnValue(3000); // +2s real
    expect(c.getCurrentTime()).toBeCloseTo(1, 6); // scaled 0.5x
  });

  it('preserves position when changing rate mid-playback (re-anchor, no jump)', () => {
    const now = vi.spyOn(performance, 'now').mockReturnValue(1000);
    const c = makeController();
    c.start();
    now.mockReturnValue(5000); // +4s at 1x → pos 4
    expect(c.getCurrentTime()).toBeCloseTo(4, 6);
    c.setPlaybackRate(2); // re-anchor at the current position
    expect(c.getCurrentTime()).toBeCloseTo(4, 6); // no jump on switch
    now.mockReturnValue(6000); // +1s real at 2x → +2 → 6
    expect(c.getCurrentTime()).toBeCloseTo(6, 6);
  });

  it('uses the audio clock at 1x (once converged) but ignores it at non-1x speed', () => {
    const now = vi.spyOn(performance, 'now').mockReturnValue(1000);
    let audio: number | null = 0.2; // plausible: near the system clock (starts at 0)
    const c = makeController(() => audio);
    c.start();
    expect(c.getCurrentTime()).toBeCloseTo(0.2, 6); // 1x → converged audio clock wins
    c.setPlaybackRate(1.5); // re-anchors to current pos, then ignores audio
    audio = 99; // even a bogus audio value is ignored at non-1x
    expect(c.getCurrentTime()).toBeCloseTo(0.2, 6); // system clock, same instant
  });

  it('rejects a wildly divergent audio clock instead of jumping to it', () => {
    // A bad PTS marker / underrun overshoot can momentarily make the audio clock
    // jump far from the real position. The video clock must not follow it.
    const now = vi.spyOn(performance, 'now').mockReturnValue(1000);
    let audio: number | null = 0.1; // converged → trusted
    const c = makeController(() => audio);
    c.start();
    expect(c.getCurrentTime()).toBeCloseTo(0.1, 6);
    now.mockReturnValue(1100); // +0.1s; keep audio converged so it stays trusted
    audio = 0.2;
    expect(c.getCurrentTime()).toBeCloseTo(0.2, 6);
    // Audio clock spikes far ahead (bad marker). Reject it: stay on the smooth
    // system clock, which is slaved to the last good audio position (0.2).
    audio = 50;
    expect(c.getCurrentTime()).toBeCloseTo(0.2, 6);
  });

  it('holds the last audio position during a brief underrun (no jump)', () => {
    const now = vi.spyOn(performance, 'now').mockReturnValue(1000);
    let audio: number | null = 0.3; // near system (0) → trusted
    const c = makeController(() => audio);
    c.start();
    expect(c.getCurrentTime()).toBeCloseTo(0.3, 6); // lastAudioWall = 1.0s
    // Underrun: audio clock vanishes. Within the hold window the clock freezes at
    // the last audio position rather than racing the realtime system clock.
    audio = null;
    now.mockReturnValue(1500); // +0.5s into the underrun (< UNDERRUN_HOLD = 1s)
    expect(c.getCurrentTime()).toBeCloseTo(0.3, 6); // held, not 0.5
    // After the hold window expires, freewheel on the system clock from the held
    // position so playback continues even if audio never returns.
    now.mockReturnValue(2100); // 1.1s after last audio → hold expired, re-anchor at 0.3
    expect(c.getCurrentTime()).toBeCloseTo(0.3, 6);
    now.mockReturnValue(2600); // +0.5s of freewheel
    expect(c.getCurrentTime()).toBeCloseTo(0.8, 6);
  });

  it('ignores a stale audio clock right after a seek until it reconverges', () => {
    const now = vi.spyOn(performance, 'now').mockReturnValue(1000);
    let audio: number | null = 0.1; // converged before the seek
    const c = makeController(() => audio);
    c.start();
    expect(c.getCurrentTime()).toBeCloseTo(0.1, 6);
    c.seek(10); // flush → distrust audio; system clock anchored at 10s
    audio = 99; // stale/old-position audio must be ignored
    expect(c.getCurrentTime()).toBeCloseTo(10, 6);
    now.mockReturnValue(1500); // +0.5s real
    expect(c.getCurrentTime()).toBeCloseTo(10.5, 6); // system clock, not stale audio 99
    // Once the audio pipeline re-anchors near the new position, trust it again.
    audio = 10.5;
    expect(c.getCurrentTime()).toBeCloseTo(10.5, 6);
  });

  it('advances 4× as fast at 4x', () => {
    const now = vi.spyOn(performance, 'now').mockReturnValue(1000);
    const c = makeController();
    c.start();
    c.setPlaybackRate(4);
    now.mockReturnValue(3000); // +2s real
    expect(c.getCurrentTime()).toBeCloseTo(8, 6); // scaled 4x
  });

  it('advances 16× as fast at 16x', () => {
    const now = vi.spyOn(performance, 'now').mockReturnValue(1000);
    const c = makeController();
    c.start();
    c.setPlaybackRate(16);
    now.mockReturnValue(2000); // +1s real
    expect(c.getCurrentTime()).toBeCloseTo(16, 6); // scaled 16x
  });

  it('preserves position when switching from 1x to 4x mid-playback', () => {
    const now = vi.spyOn(performance, 'now').mockReturnValue(1000);
    const c = makeController();
    c.start();
    now.mockReturnValue(3000); // +2s at 1x → pos 2
    expect(c.getCurrentTime()).toBeCloseTo(2, 6);
    c.setPlaybackRate(4); // re-anchor at pos 2
    expect(c.getCurrentTime()).toBeCloseTo(2, 6); // no jump
    now.mockReturnValue(4000); // +1s real at 4x → +4 → 6
    expect(c.getCurrentTime()).toBeCloseTo(6, 6);
  });

  it('preserves position when switching from 4x to 16x mid-playback', () => {
    const now = vi.spyOn(performance, 'now').mockReturnValue(1000);
    const c = makeController();
    c.start();
    c.setPlaybackRate(4);
    now.mockReturnValue(2000); // +1s at 4x → pos 4
    expect(c.getCurrentTime()).toBeCloseTo(4, 6);
    c.setPlaybackRate(16); // re-anchor at pos 4
    expect(c.getCurrentTime()).toBeCloseTo(4, 6); // no jump
    now.mockReturnValue(3000); // +1s real at 16x → +16 → 20
    expect(c.getCurrentTime()).toBeCloseTo(20, 6);
  });

  it('preserves position when switching from 16x back to 1x', () => {
    const now = vi.spyOn(performance, 'now').mockReturnValue(1000);
    const c = makeController();
    c.start();
    c.setPlaybackRate(16);
    now.mockReturnValue(1500); // +0.5s at 16x → pos 8
    expect(c.getCurrentTime()).toBeCloseTo(8, 6);
    c.setPlaybackRate(1); // re-anchor at pos 8
    expect(c.getCurrentTime()).toBeCloseTo(8, 6); // no jump
    now.mockReturnValue(2500); // +1s real at 1x → +1 → 9
    expect(c.getCurrentTime()).toBeCloseTo(9, 6);
  });

  it('rejects non-positive / non-finite rates', () => {
    const c = makeController();
    c.setPlaybackRate(0);
    c.setPlaybackRate(-1);
    c.setPlaybackRate(NaN);
    expect(c.getPlaybackRate()).toBe(1);
  });

  describe('lowPower and targetFps options', () => {
    it('applies frame decimation under targetFps', () => {
      const c = new PlaybackController(null, null, null, null, null, 10, undefined, undefined, new Logger('test', 'silent'));
      // targetFps = 10, so interval is 0.1s. Margin is 0.005s, so frames < 0.095s apart in PTS should be dropped.
      
      const mockClose1 = vi.fn();
      const mockClose2 = vi.fn();
      const mockClose3 = vi.fn();

      c.enqueueFrame({ pts: 0.0, duration: 0.033, data: { close: mockClose1 } as any });
      // 0.03s is < 0.095s from 0.0 -> should be dropped
      c.enqueueFrame({ pts: 0.03, duration: 0.033, data: { close: mockClose2 } as any });
      // 0.11s is >= 0.095s from 0.0 -> should be kept
      c.enqueueFrame({ pts: 0.11, duration: 0.033, data: { close: mockClose3 } as any });

      expect(mockClose1).not.toHaveBeenCalled();
      expect(mockClose2).toHaveBeenCalled();
      expect(mockClose3).not.toHaveBeenCalled();
      
      const diag = c.getDiagnostics();
      expect(diag.decodedFrames).toBe(3);
      expect(diag.droppedFrames).toBe(1);
      expect(diag.queueLength).toBe(2);
    });

    it('preserves fractional target cadence across a 12 FPS source', () => {
      const c = new PlaybackController(null, null, null, null, null, 8, undefined, false, new Logger('test'));
      try {
        for (let i = 0; i < 120; i++) {
          c.enqueueFrame({ pts: i / 12, duration: 1 / 12, data: { close() {} } as VideoFrame });
        }
        expect(c.getDiagnostics().queueLength).toBe(80);
      } finally { c.destroy(); }
    });

    it('optimizes queue limits and sets default FPS when lowPower is true', () => {
      const c = new PlaybackController(null, null, null, null, null, undefined, undefined, true, new Logger('test', 'silent'));
      c.duration = 60;
      const diag = c.getDiagnostics();
      
      // When lowPower is active, maxQueueSize defaults to 5.
      // Let's check if backpressure triggers at queue size 5.
      let backpressureChange = false;
      const bpController = new PlaybackController(
        null,
        null,
        (pause) => { backpressureChange = pause; },
        null,
        null,
        undefined,
        undefined,
        true,
        new Logger('test', 'silent')
      );
      bpController.duration = 60;

      for (let i = 0; i < 5; i++) {
        bpController.enqueueFrame({ pts: i * 0.2, duration: 0.2, data: { close: vi.fn() } as any });
      }
      expect(backpressureChange).toBe(true); // Should pause decoding at queue size 5
    });

  });

  describe('buffering signal', () => {
    // Build a controller wired with a render sink and a buffering listener.
    const makeBufferingController = (events: boolean[]) => {
      const c = new PlaybackController(
        null,
        () => {},          // onRenderFrame (no-op sink)
        null,
        null,
        (b) => events.push(b),
        undefined,
        undefined,
        undefined,
        new Logger('test', 'silent'),
      );
      return c;
    };

    it('emits waiting=true once on a gap-stall during PLAYING, not every frame', () => {
      const now = vi.spyOn(performance, 'now').mockReturnValue(1000);
      const events: boolean[] = [];
      const c = makeBufferingController(events);
      c.duration = 60; // finite = VOD → 250ms GAP_THRESHOLD
      c.start();

      // Render one frame so lastRenderedPTS is set and gap detection can engage.
      c.enqueueFrame({ pts: 0, duration: 0.04, data: { close: vi.fn() } as any });
      (c as any).tick();
      expect(c.isBuffering).toBe(false);

      // Advance the clock well past GAP_THRESHOLD with an empty queue → stall.
      now.mockReturnValue(2000); // +1s, no new frames
      (c as any).tick();
      (c as any).tick(); // a second stalled tick must NOT re-emit
      now.mockReturnValue(2500);
      (c as any).tick();

      expect(c.isBuffering).toBe(true);
      // Exactly one true transition despite multiple stalled ticks.
      expect(events).toEqual([true]);

      c.destroy();
    });

    it('emits playing=false when a fresh frame ends the stall', () => {
      const now = vi.spyOn(performance, 'now').mockReturnValue(1000);
      const events: boolean[] = [];
      const c = makeBufferingController(events);
      c.duration = 60; // VOD → 250ms threshold
      c.start();

      c.enqueueFrame({ pts: 0, duration: 0.04, data: { close: vi.fn() } as any });
      (c as any).tick();

      now.mockReturnValue(2000); // stall
      (c as any).tick();
      expect(c.isBuffering).toBe(true);

      // A frame at the current clock arrives and renders → buffering clears.
      c.enqueueFrame({ pts: 1.0, duration: 0.04, data: { close: vi.fn() } as any });
      (c as any).tick();
      expect(c.isBuffering).toBe(false);
      expect(events).toEqual([true, false]);

      c.destroy();
    });

    it('clears buffering on pause (no sticky spinner)', () => {
      const now = vi.spyOn(performance, 'now').mockReturnValue(1000);
      const events: boolean[] = [];
      const c = makeBufferingController(events);
      c.duration = 60; // VOD → 250ms threshold
      c.start();
      c.enqueueFrame({ pts: 0, duration: 0.04, data: { close: vi.fn() } as any });
      (c as any).tick();
      now.mockReturnValue(2000);
      (c as any).tick();
      expect(c.isBuffering).toBe(true);

      c.pause();
      expect(c.isBuffering).toBe(false);
      expect(events).toEqual([true, false]);

      c.destroy();
    });

    it('clears buffering on seek/flush', () => {
      const now = vi.spyOn(performance, 'now').mockReturnValue(1000);
      const events: boolean[] = [];
      const c = makeBufferingController(events);
      c.duration = 60; // VOD → 250ms threshold
      c.start();
      c.enqueueFrame({ pts: 0, duration: 0.04, data: { close: vi.fn() } as any });
      (c as any).tick();
      now.mockReturnValue(2000);
      (c as any).tick();
      expect(c.isBuffering).toBe(true);

      c.seek(10); // flush() resets the stall
      expect(c.isBuffering).toBe(false);
      expect(events).toEqual([true, false]);

      c.destroy();
    });

    it('uses higher threshold for live (duration=Infinity) to avoid segment-gap spinners', () => {
      const now = vi.spyOn(performance, 'now').mockReturnValue(1000);
      const events: boolean[] = [];
      const c = makeBufferingController(events);
      // duration defaults to Infinity (live) → 2s GAP_THRESHOLD
      c.start();
      c.enqueueFrame({ pts: 0, duration: 0.04, data: { close: vi.fn() } as any });
      (c as any).tick();

      // +1s gap — within the live 2s threshold → no buffering signal.
      now.mockReturnValue(2000);
      (c as any).tick();
      expect(c.isBuffering).toBe(false);
      expect(events).toEqual([]);

      // +2.5s gap — exceeds the 2s threshold → buffering starts.
      now.mockReturnValue(3500);
      (c as any).tick();
      expect(c.isBuffering).toBe(true);
      expect(events).toEqual([true]);

      c.destroy();
    });

    it('does not flag buffering while paused/idle', () => {
      const events: boolean[] = [];
      const c = makeBufferingController(events);
      // Never started: tick is a no-op, no buffering ever emitted.
      (c as any).tick();
      expect(c.isBuffering).toBe(false);
      expect(events).toEqual([]);
      c.destroy();
    });
  });

  describe('extra diagnostics', () => {
    it('tracks effectiveFps and decodedFrames in diagnostics', () => {
      const now = vi.spyOn(performance, 'now').mockReturnValue(1000);
      let rendered: any = null;
      const c = new PlaybackController(
        null,
        (frame) => { rendered = frame; },
        null,
        null,
        null,
        undefined,
        undefined,
        undefined,
        new Logger('test', 'silent')
      );
      c.start();

      const f1 = { pts: 0.0, duration: 0.03, data: { close: vi.fn() } as any };
      const f2 = { pts: 0.03, duration: 0.03, data: { close: vi.fn() } as any };

      c.enqueueFrame(f1);
      c.enqueueFrame(f2);
      
      // Trigger a tick by manually calling the private tick method (or through mock requestAnimationFrame if ticked)
      // Since requestAnimationFrame is stubbed, we can trigger the tick method or just simulate it by invoking it directly.
      (c as any).tick();
      
      const diag = c.getDiagnostics();
      expect(diag.decodedFrames).toBe(2);
      expect(diag.effectiveFps).toBe(1); // One frame rendered in the last second
    });
  });

  describe('VOD synchronization and clock drift correction', () => {
    it('aligns the clock back for VOD streams when it has drifted ahead (stalled queue) to prevent frame drop', () => {
      const now = vi.spyOn(performance, 'now').mockReturnValue(1000);
      let renderedFrame: any = null;
      const c = new PlaybackController(
        null,
        (frame) => { renderedFrame = frame; },
        null,
        null,
        null,
        undefined,
        undefined,
        undefined,
        new Logger('test', 'silent')
      );
      c.duration = 100; // VOD stream
      c.start();

      // Render the first frame to exit the initial lazy alignment state
      const f1Data = { close: vi.fn() };
      const f1 = { pts: 0.0, duration: 0.04, data: f1Data as any };
      c.enqueueFrame(f1);
      (c as any).tick();
      expect(renderedFrame).toBe(f1Data);
      renderedFrame = null;

      // Advance the performance clock by 3 seconds, mimicking a decoder/network stall
      now.mockReturnValue(4000);

      // Now the clock has progressed to 3.0s, but the next frame is at 0.04s.
      // Without clock drift correction, delta = 0.04 - 3.0 = -2.96, which is < -0.100 (discarded as late).
      // With our fix, the clock is adjusted back to 0.04, and the frame is rendered.
      const f2Data = { close: vi.fn() };
      const f2 = { pts: 0.04, duration: 0.04, data: f2Data as any };
      c.enqueueFrame(f2);
      (c as any).tick();

      expect(renderedFrame).toBe(f2Data);
      expect(c.getCurrentTime()).toBeCloseTo(0.04, 6);
    });

    it('does not align the clock forward for VOD streams if the clock is behind (waiting for future frames)', () => {
      const now = vi.spyOn(performance, 'now').mockReturnValue(1000);
      let renderedFrame: any = null;
      const c = new PlaybackController(
        null,
        (frame) => { renderedFrame = frame; },
        null,
        null,
        null,
        undefined,
        undefined,
        undefined,
        new Logger('test', 'silent')
      );
      c.duration = 100; // VOD stream
      c.start();

      // Render the first frame to exit the initial lazy alignment state
      const f1Data = { close: vi.fn() };
      const f1 = { pts: 0.0, duration: 0.04, data: f1Data as any };
      c.enqueueFrame(f1);
      (c as any).tick();
      expect(renderedFrame).toBe(f1Data);
      renderedFrame = null;

      // Enqueue a frame that is in the future (e.g. 1.0s, while the clock is at 0.0s)
      const f2Data = { close: vi.fn() };
      const f2 = { pts: 1.0, duration: 0.04, data: f2Data as any };
      c.enqueueFrame(f2);
      (c as any).tick();

      // The clock should NOT align forward to 1.0s. It should stay at 0.0s.
      // So f2 should not be rendered yet.
      expect(renderedFrame).toBeNull();
      expect(c.getCurrentTime()).toBeCloseTo(0.0, 6);
    });

    it('prevents flapping in live clock drift correction via cooldown logic', () => {
      // Set performance.now() to start at 3000ms (3.0s) so that the first tick (which
      // triggers the cooldown start) is far past 0, letting the first drift correction
      // pass the cooldown filter.
      const now = vi.spyOn(performance, 'now').mockReturnValue(3000); 
      let renderCount = 0;
      const c = new PlaybackController(
        null,
        () => { renderCount++; },
        null,
        null,
        null,
        25, // targetFps = 25
        25, // renderFps = 25
        undefined,
        new Logger('test', 'silent')
      );
      c.duration = Infinity; // Live stream
      c.start();

      // Initial alignment: f1 PTS is 0.0
      c.enqueueFrame({ pts: 0.0, duration: 0.04, data: {} as any });
      (c as any).tick(); // aligned to 0.0, clock at 0.0

      // We can mock masterClock.setAnchor to spy on it:
      const setAnchorSpy = vi.spyOn((c as any).masterClock, 'setAnchor');

      // 1. Trigger a small drift correction forward (pts is 0.09s, clock is at 0.0s -> diff 0.09s > 0.08s)
      now.mockReturnValue(3000); // clock = 0
      c.enqueueFrame({ pts: 0.09, duration: 0.04, data: {} as any });
      (c as any).tick();
      expect(setAnchorSpy).toHaveBeenCalledTimes(1); // corrected!
      expect((c as any).lastCorrectionTime).toBe(3000 / 1000); // 3.0

      setAnchorSpy.mockClear();

      // 2. Trigger another drift correction forward immediately after (10ms later: now = 3010ms).
      // Since it is only 10ms after the first correction, it should be BLOCKED by the 2.0s cooldown!
      now.mockReturnValue(3010); // +10ms
      c.enqueueFrame({ pts: 0.19, duration: 0.04, data: {} as any });
      (c as any).tick();
      expect(setAnchorSpy).not.toHaveBeenCalled(); // blocked by cooldown!

      // 3. Advance wall clock by 2.1s (now = 5110ms)
      // The cooldown is now elapsed. Let's trigger another correction.
      now.mockReturnValue(5110);
      // Clear the late frame that is still in the queue so it doesn't block correction
      (c as any).frameQueue = [];
      // Predicted clock = 0.09 + 2.1 = 2.19s. PTS = 2.30s -> diff = 0.11s > 0.08s.
      c.enqueueFrame({ pts: 2.30, duration: 0.04, data: {} as any });
      (c as any).tick();
      expect(setAnchorSpy).toHaveBeenCalledTimes(1); // corrected after cooldown elapsed!
    });

    it('bypasses cooldown for large discontinuities in live clock drift correction', () => {
      const now = vi.spyOn(performance, 'now').mockReturnValue(3000);
      const c = new PlaybackController(
        null,
        () => {},
        null,
        null,
        null,
        25,
        25,
        undefined,
        new Logger('test', 'silent')
      );
      c.duration = Infinity;
      c.start();

      // Initial alignment: f1 PTS is 0.0
      c.enqueueFrame({ pts: 0.0, duration: 0.04, data: {} as any });
      (c as any).tick();

      const setAnchorSpy = vi.spyOn((c as any).masterClock, 'setAnchor');

      // 1. Trigger small correction
      c.enqueueFrame({ pts: 0.09, duration: 0.04, data: {} as any });
      (c as any).tick();
      expect(setAnchorSpy).toHaveBeenCalledTimes(1);
      setAnchorSpy.mockClear();

      // 2. Trigger huge correction immediately after (10ms later).
      // diff is 0.6s > 0.15s (discontinuity). Cooldown should be bypassed!
      now.mockReturnValue(3010);
      c.enqueueFrame({ pts: 0.70, duration: 0.04, data: {} as any }); // clock is 0.09 + 0.01 = 0.10. diff = 0.6s
      (c as any).tick();
      expect(setAnchorSpy).toHaveBeenCalledTimes(1); // bypassed cooldown!
    });

    it('drops frames to catch up when the live queue exceeds catchupThreshold', () => {
      const c = new PlaybackController(
        null,
        () => {},
        null,
        null,
        null,
        25, // targetFps = 25
        25, // renderFps = 25
        undefined,
        new Logger('test', 'silent')
      );
      c.duration = Infinity; // Live
      c.start();

      // Alignment
      c.enqueueFrame({ pts: 0.0, duration: 0.04, data: { close: vi.fn() } as any });
      (c as any).tick();

      // catchupThreshold is Math.max(150, fps * CATCHUP_THRESHOLD_MULT (6)) = Math.max(150, 150) = 150 frames.
      // Let's enqueue 160 frames. Start at i = 1 to avoid frame decimation collision with the first aligned frame.
      const closeSpies: any[] = [];
      for (let i = 1; i <= 160; i++) {
        const closeSpy = vi.fn();
        c.enqueueFrame({ pts: i * 0.04, duration: 0.04, data: { close: closeSpy } as any });
        closeSpies.push(closeSpy);
      }

      // Check current queue length before tick
      expect((c as any).frameQueue.length).toBe(160);

      // Run tick: it should trigger queue size catchup and drop frames down to catchupTarget.
      // catchupTarget = Math.max(60, fps * CATCHUP_TARGET_MULT (2.5)) = Math.max(60, 62) = 62 frames.
      // So it should drop: 160 - 62 = 98 frames.
      // 1 frame of the remaining 62 is also consumed/rendered by this tick, leaving 61 in the queue.
      (c as any).tick();

      expect((c as any).frameQueue.length).toBe(61);
      expect((c as any).droppedFramesCount).toBe(98);
      // Verify that dropped frames were closed (indices 0 to 97 corresponding to i = 1 to 98)
      for (let i = 0; i < 98; i++) {
        expect(closeSpies[i]).toHaveBeenCalledTimes(1);
      }
      // Frame at index 98 (i = 99) was rendered, so it was also closed
      expect(closeSpies[98]).toHaveBeenCalledTimes(1);
      // Remaining frames (indices 99 to 159) should not be closed
      for (let i = 99; i < 160; i++) {
        expect(closeSpies[i]).not.toHaveBeenCalled();
      }
    });
  });
});

describe('PlaybackController keyframe-aware dropping and live backpressure', () => {
  it('snaps the live catch-up drop boundary forward to the nearest keyframe, preserving GOP continuity', () => {
    let renderedData: any = null;
    const c = new PlaybackController(
      null,
      (data) => { renderedData = data; },
      null,
      null,
      null,
      25, // targetFps = 25
      25, // renderFps = 25
      undefined,
      new Logger('test', 'silent')
    );
    c.duration = Infinity; // Live
    c.start();

    // Alignment
    c.enqueueFrame({ pts: 0.0, duration: 0.04, data: { close: vi.fn() } as any });
    (c as any).tick();

    // Same burst as the plain catch-up test: catchupThreshold = 150, catchupTarget = 62,
    // so the naive cut (without keyframe awareness) would be dropCount = 160 - 62 = 98,
    // landing the surviving head on frame i=99 (a delta frame here). Tag i=101 (queue
    // index 100, two frames past the naive cut) as the GOP's keyframe — the boundary
    // must snap forward to it so decode continuity is preserved.
    const KEYFRAME_I = 101;
    const closeSpies: any[] = [];
    const keyframeData = { close: vi.fn(), marker: KEYFRAME_I };
    for (let i = 1; i <= 160; i++) {
      if (i === KEYFRAME_I) {
        c.enqueueFrame({ pts: i * 0.04, duration: 0.04, data: keyframeData as any, isKeyframe: true });
        closeSpies.push(keyframeData.close);
      } else {
        const closeSpy = vi.fn();
        c.enqueueFrame({ pts: i * 0.04, duration: 0.04, data: { close: closeSpy } as any });
        closeSpies.push(closeSpy);
      }
    }

    expect((c as any).frameQueue.length).toBe(160);

    (c as any).tick();

    // The boundary snapped from the naive 98 to 100 (queue index of the keyframe),
    // dropping 100 frames (i = 1..100) instead of 98.
    expect((c as any).droppedFramesCount).toBe(100);
    for (let i = 0; i < 100; i++) {
      expect(closeSpies[i]).toHaveBeenCalledTimes(1);
    }

    // The keyframe (i=101, dropped-index 100) was NOT among the dropped/closed
    // frames from the catch-up splice — it survived as the new head and was
    // immediately rendered (drift correction re-anchors the clock to it, so
    // this tick's scheduling loop consumes it as the best frame).
    expect(renderedData).toBe(keyframeData);
    expect(renderedData.marker).toBe(KEYFRAME_I);
    expect(keyframeData.close).toHaveBeenCalledTimes(1); // closed after render, not as a drop

    // Frames after the keyframe were untouched by this tick.
    for (let i = 101; i < 160; i++) {
      expect(closeSpies[i]).not.toHaveBeenCalled();
    }
  });

  it('falls back to the naive cut when no keyframe exists at or after the boundary (no GOP info available)', () => {
    // Mirrors the plain catch-up test but documents the fallback explicitly:
    // when none of the surviving frames are tagged as keyframes, the snap loop
    // finds nothing and dropCount is left at the naive cut rather than
    // degrading to "drop everything looking for a keyframe that isn't there".
    const c = new PlaybackController(
      null,
      () => {},
      null,
      null,
      null,
      25,
      25,
      undefined,
      new Logger('test', 'silent')
    );
    c.duration = Infinity;
    c.start();

    c.enqueueFrame({ pts: 0.0, duration: 0.04, data: { close: vi.fn() } as any });
    (c as any).tick();

    for (let i = 1; i <= 160; i++) {
      c.enqueueFrame({ pts: i * 0.04, duration: 0.04, data: { close: vi.fn() } as any });
    }

    (c as any).tick();

    expect((c as any).droppedFramesCount).toBe(98); // unchanged naive cut
    expect((c as any).frameQueue.length).toBe(61);
  });

  describe('live producer backpressure', () => {
    const makeLiveBackpressureController = (fps: number | undefined = undefined) => {
      const events: boolean[] = [];
      const c = new PlaybackController(
        null,
        null,
        (pause) => { events.push(pause); },
        null,
        null,
        fps,
        fps,
        undefined,
        new Logger('test', 'silent')
      );
      c.duration = Infinity; // Live — no explicit fps → default 25 in the watermark formula
      return { c, events };
    };

    it('pauses decoding when the live queue exceeds the high-water mark', () => {
      const { c, events } = makeLiveBackpressureController();

      // High-water mark = max(150, fps(25) * CATCHUP_THRESHOLD_MULT(6)) = 150.
      // Enqueue one past it — enqueueFrame calls checkBackpressure() after
      // every insert, so backpressure must engage without needing a tick().
      for (let i = 0; i < 151; i++) {
        c.enqueueFrame({ pts: i * 0.04, duration: 0.04, data: { close: vi.fn() } as any });
      }

      expect((c as any).isBackpressurePaused).toBe(true);
      expect(events).toEqual([true]);
    });

    it('does not engage backpressure below the high-water mark', () => {
      const { c, events } = makeLiveBackpressureController();

      for (let i = 0; i < 150; i++) {
        c.enqueueFrame({ pts: i * 0.04, duration: 0.04, data: { close: vi.fn() } as any });
      }

      expect((c as any).isBackpressurePaused).toBe(false);
      expect(events).toEqual([]);
    });

    it('resumes decoding once the live queue drains below the low-water mark', () => {
      const { c, events } = makeLiveBackpressureController();

      for (let i = 0; i < 151; i++) {
        c.enqueueFrame({ pts: i * 0.04, duration: 0.04, data: { close: vi.fn() } as any });
      }
      expect((c as any).isBackpressurePaused).toBe(true);

      // Low-water mark = max(60, floor(fps(25) * CATCHUP_TARGET_MULT(2.5))) = 62.
      // Drain the queue directly (simulating consumption) down to the mark and
      // re-run the same check tick() would perform.
      (c as any).frameQueue.length = 62;
      (c as any).checkBackpressure();

      expect((c as any).isBackpressurePaused).toBe(false);
      expect(events).toEqual([true, false]);
    });

    it('does not resume while still above the low-water mark', () => {
      const { c, events } = makeLiveBackpressureController();

      for (let i = 0; i < 151; i++) {
        c.enqueueFrame({ pts: i * 0.04, duration: 0.04, data: { close: vi.fn() } as any });
      }
      expect((c as any).isBackpressurePaused).toBe(true);

      (c as any).frameQueue.length = 100; // still above the low-water mark (62)
      (c as any).checkBackpressure();

      expect((c as any).isBackpressurePaused).toBe(true);
      expect(events).toEqual([true]); // no second (false) event yet
    });

    it('keeps VOD backpressure thresholds (maxQueueSize/minQueueSize) unaffected by the live watermark logic', () => {
      const events: boolean[] = [];
      const c = new PlaybackController(
        null,
        null,
        (pause) => { events.push(pause); },
        null,
        null,
        undefined,
        undefined,
        undefined,
        new Logger('test', 'silent')
      );
      c.duration = 60; // VOD — default maxQueueSize = 30, well below the live high-water mark (150)

      for (let i = 0; i < 30; i++) {
        c.enqueueFrame({ pts: i * 0.04, duration: 0.04, data: { close: vi.fn() } as any });
      }

      // VOD threshold (30) triggers pause long before the live threshold (150) would.
      expect((c as any).isBackpressurePaused).toBe(true);
      expect(events).toEqual([true]);
    });
  });
});

describe('PlaybackController signals interval', () => {
  it('restores both configured caps and queue limits; intentional decimation is not ABR pressure', () => {
    vi.useFakeTimers();
    const sample = vi.fn();
    const controller = new PlaybackController(null, null, null, null, null, 30, 24, false, new Logger('test'), sample);
    try {
      controller.duration = 60;
      controller.setLowPower(true);
      for (let i = 0; i < 25; i++) {
        controller.enqueueFrame({ pts: i / 25, duration: 0.04, data: { close() {} } as VideoFrame });
      }
      vi.advanceTimersByTime(1000);
      expect(sample.mock.lastCall?.[0]).toMatchObject({ droppedFps: 0, targetFps: 8 });
      expect(controller.getDiagnostics().backpressureActive).toBe(true);
      controller.setLowPower(false);
      expect(controller.getDiagnostics().backpressureActive).toBe(false);
      vi.advanceTimersByTime(1000);
      expect(sample.mock.lastCall?.[0].targetFps).toBe(24);
      controller.flush();
      for (let i = 0; i < 15; i++) {
        controller.enqueueFrame({ pts: i / 15, duration: 1 / 15, data: { close() {} } as VideoFrame });
      }
      vi.advanceTimersByTime(1000);
      expect(sample.mock.lastCall?.[0].targetFps).toBeCloseTo(15);
    } finally {
      controller.destroy();
      vi.useRealTimers();
    }
  });

  it('fires onSignals callback at 1 Hz with headroom data', async () => {
    vi.useFakeTimers();
    const signals: any[] = [];
    const c = new PlaybackController(
      null, null, null, null, null,
      25, undefined, undefined,
      new Logger('test', 'silent'),
      (s) => signals.push({ ...s }),
    );
    // Advance 1 second to trigger the interval
    vi.advanceTimersByTime(1000);
    expect(signals.length).toBe(1);
    expect(signals[0].targetFps).toBe(25);
    expect(signals[0].throughputKbps).toBe(0); // no loader enrichment
    expect(signals[0].droppedFps).toBe(0);
    expect(typeof signals[0].avgQueueLen).toBe('number');
    expect(typeof signals[0].ts).toBe('number');
    c.destroy();
    vi.useRealTimers();
  });

  it('reports droppedFps accurately from dropped frame timestamps', async () => {
    vi.useFakeTimers();
    const signals: any[] = [];
    const c = new PlaybackController(
      null, null, null, null, null,
      undefined, undefined, undefined,
      new Logger('test', 'silent'),
      (s) => signals.push({ ...s }),
    );
    // Advance to a non-zero time so timestamps are valid
    vi.advanceTimersByTime(500);
    // Simulate drops by manually pushing timestamps within the last 1s
    const now = performance.now();
    (c as any).droppedFrameTimes.push(now - 200);
    (c as any).droppedFrameTimes.push(now - 100);
    (c as any).droppedFrameTimes.push(now - 50);

    vi.advanceTimersByTime(500);
    expect(signals.length).toBe(1);
    expect(signals[0].droppedFps).toBe(3);
    c.destroy();
    vi.useRealTimers();
  });

  it('stops the interval on destroy', async () => {
    vi.useFakeTimers();
    const signals: any[] = [];
    const c = new PlaybackController(
      null, null, null, null, null,
      undefined, undefined, undefined,
      new Logger('test', 'silent'),
      (s) => signals.push({ ...s }),
    );
    c.destroy();
    vi.advanceTimersByTime(3000);
    expect(signals.length).toBe(0);
    vi.useRealTimers();
  });

  it('computes avgQueueLen from tick samples', async () => {
    vi.useFakeTimers();
    const signals: any[] = [];
    const c = new PlaybackController(
      null, null, null, null, null,
      undefined, undefined, undefined,
      new Logger('test', 'silent'),
      (s) => signals.push({ ...s }),
    );
    // Manually push queue length samples
    (c as any).queueLengthSamples.push(10, 20, 30);

    vi.advanceTimersByTime(1000);
    expect(signals.length).toBe(1);
    expect(signals[0].avgQueueLen).toBe(20); // (10+20+30)/3 = 20
    // Samples should be cleared after emission
    expect((c as any).queueLengthSamples.length).toBe(0);
    c.destroy();
    vi.useRealTimers();
  });

  it('prunes renderedFrameTimes in tick() to prevent memory leak without getDiagnostics()', () => {
    const c = new PlaybackController(
      null, null, null, null, null,
      undefined, undefined, undefined,
      new Logger('test', 'silent')
    );
    c.start();
    const ctrl = c as any;

    // Simulate rendering 100 frames at old timestamps
    const nowSpy = vi.spyOn(performance, 'now');
    nowSpy.mockReturnValue(1000);
    for (let i = 0; i < 100; i++) {
      ctrl.renderedFrameTimes.push(1000);
    }
    expect(ctrl.renderedFrameTimes.length).toBe(100);

    // Advance time by 2 seconds and call tick()
    nowSpy.mockReturnValue(3000);
    ctrl.tick();

    // After tick() is processed, all timestamps older than 3000 - 1000 = 2000 should be pruned!
    expect(ctrl.renderedFrameTimes.length).toBe(0);

    c.destroy();
    nowSpy.mockRestore();
  });
});


describe('paced live wall clock', () => {
  it('does not advance a muted wall to a predecoded delta after a gap', () => {
    const start = 3000; // Past the initial correction cooldown.
    const now = vi.spyOn(performance, 'now').mockReturnValue(start);
    const paint = vi.fn();
    const q = new LivePacketQueue(vi.fn(), () => false, vi.fn(), vi.fn(), () => true);
    const c = new PlaybackController(null, paint, null, null, null, undefined, undefined, false,
      new Logger('test', 'silent'), null, () => q);
    const push = (pts: number) => c.enqueueFrame({
      pts, duration: .04, isKeyframe: pts === 0,
      data: { timestamp: pts * 1e6, close: vi.fn() } as unknown as VideoFrame,
    });
    try {
      q.push({ type: 'VIDEO', codec: 'h264', pts: 0, data: new Uint8Array(1), isKeyframe: true });
      c.start();
      push(0);
      c['tick']();
      // After a short hole the decoder is 120 ms ahead of playout. Its
      // following callbacks arrive in pairs, still before their deadlines.
      now.mockReturnValue(start + 40);
      push(.16);
      c['tick']();
      const afterGap = c.getCurrentTime();
      for (let ms = 50; ms <= 1000; ms += 10) {
        now.mockReturnValue(start + ms);
        if (ms >= 160 && ms < 960 && ms % 80 === 0) {
          push((ms + 40) / 1000);
          push((ms + 80) / 1000);
        }
        c['tick']();
      }
      expect(c.getDiagnostics()).toMatchObject({
        decodedFrames: 22, renderedFrames: 22, frameDrops: { late: 0, superseded: 0 },
      });
      expect(afterGap).toBeCloseTo(.04);
      expect(c.getCurrentTime()).toBeCloseTo(1);

      // A real jump outside the decode window must still resynchronise.
      push(2);
      c['tick']();
      expect(c.getCurrentTime()).toBeCloseTo(2);
      expect(paint).toHaveBeenCalledTimes(23);
    } finally { c.destroy(); q.reset(); }
  });

  it('paints progress when all 49 decoder outputs precede the packet catch-up clock', () => {
    vi.useFakeTimers({ now: 0 });
    const paint = vi.fn();
    let busy = false;
    const q: LivePacketQueue = new LivePacketQueue(packet => {
      c.enqueueFrame({ pts: packet.pts, duration: .04, isKeyframe: packet.isKeyframe,
        data: { timestamp: packet.pts * 1e6, close: vi.fn() } as unknown as VideoFrame });
    }, () => busy, vi.fn(), pts => c.catchUpLive(pts), () => true);
    const c = new PlaybackController(null, paint, null, null, null, undefined, undefined, false,
      new Logger('test', 'silent'), null, () => q);
    c.duration = Infinity;
    try {
      c.start();
      const send = (i: number) => q.push({ type: 'VIDEO', codec: 'h264', pts: i / 25,
        data: new Uint8Array(1), isKeyframe: i === 0 });
      send(0);
      c['tick']();
      busy = true;
      for (let i = 1; i <= 49; i++) send(i);
      vi.advanceTimersByTime(2600);
      busy = false;
      for (let n = 0; n < 10; n++) {
        vi.advanceTimersByTime(16);
        c['tick']();
      }
      expect(c.getDiagnostics().decodedFrames).toBe(50);
      expect(c.getDiagnostics().frameDrops.preroll).toBe(0);
      expect(paint.mock.calls.length).toBeGreaterThan(1);
      expect(paint.mock.calls.at(-1)![0].timestamp).toBe(1_960_000);
      expect(c.getCurrentTime()).toBeCloseTo(2.76);
    } finally { c.destroy(); q.reset(); vi.useRealTimers(); }
  });

  it.each(['audio', 'archive', 'rendition'])('retains a strict %s boundary', mode => {
    const paint = vi.fn();
    const q = new LivePacketQueue(vi.fn(), () => false, vi.fn(), vi.fn(), () => mode !== 'audio');
    const c = new PlaybackController(null, paint, null, null, null, undefined, undefined, false,
      new Logger('test', 'silent'), null, () => q);
    c.duration = mode === 'archive' ? 60 : Infinity;
    try {
      c.start();
      q.push({ type: 'VIDEO', codec: 'h264', pts: 0, data: new Uint8Array(1), isKeyframe: true });
      if (mode === 'rendition') c.seek(4);
      c.catchUpLive(3);
      const data = { close: vi.fn() } as unknown as VideoFrame;
      c.enqueueFrame({ pts: mode === 'rendition' ? 3.5 : 2.9, duration: .04, data });
      c['tick']();
      expect(data.close).toHaveBeenCalledOnce();
      expect(paint).not.toHaveBeenCalled();
    } finally { c.destroy(); q.reset(); }
  });

  it('keeps the newest available picture across repeated wall catch-ups, then returns to normal deadlines', () => {
    const now = vi.spyOn(performance, 'now').mockReturnValue(1000);
    const paint = vi.fn();
    const q = new LivePacketQueue(vi.fn(), () => false, vi.fn(), vi.fn(), () => true);
    const c = new PlaybackController(null, paint, null, null, null, undefined, undefined, false,
      new Logger('test', 'silent'), null, () => q);
    c.duration = Infinity;
    const push = (pts: number) => {
      const data = { close: vi.fn() } as unknown as VideoFrame;
      c.enqueueFrame({ pts, duration: .04, data });
      return data;
    };
    try {
      q.push({ type: 'VIDEO', codec: 'h264', pts: 0, data: new Uint8Array(1), isKeyframe: true });
      c.start();
      push(0);
      c['tick']();
      for (let i = 1; i <= 5; i++) {
        now.mockReturnValue(1000 + (i + 2) * 1000);
        const old = push(i);
        c.catchUpLive(i + 2);
        const latest = push(i + .36);
        const reordered = push(i + .32);
        c['tick']();
        expect(paint).toHaveBeenLastCalledWith(latest);
        expect(c.getCurrentTime()).toBeCloseTo(i + 2);
        for (const f of [old, latest, reordered]) expect(f.close).toHaveBeenCalledOnce();
      }
      const duplicate = push(5.36);
      const current = push(7), future = push(7.04);
      c['tick']();
      expect(duplicate.close).toHaveBeenCalledOnce();
      expect(paint).toHaveBeenLastCalledWith(current);
      expect(future.close).not.toHaveBeenCalled();
      for (let i = 1; i <= 25; i++) {
        now.mockReturnValue(8000 + i * 40);
        if (i > 1) push(7 + i / 25);
        c['tick']();
      }
      expect(c.getDiagnostics()).toMatchObject({
        renderedFrames: 32, queueLength: 0, frameDrops: { preroll: 0, flushed: 0 },
      });
      expect(future.close).toHaveBeenCalledOnce();
      expect(c.getCurrentTime()).toBeCloseTo(8);
    } finally { c.destroy(); q.reset(); }
  });

  it('does not consume the decode lead when the first successful frame is the second IDR', () => {
    const now = vi.spyOn(performance, 'now').mockReturnValue(1000);
    const q = new LivePacketQueue(vi.fn(), () => false, vi.fn(), vi.fn(), () => true);
    const paint = vi.fn();
    const c = new PlaybackController(null, paint, null, null, null, undefined, undefined, false,
      new Logger('test', 'silent'), null, () => q);
    c.duration = Infinity;
    c.start();
    try {
      q.push({ type: 'VIDEO', codec: 'h264', pts: 0, data: new Uint8Array(1), isKeyframe: true });
      now.mockReturnValue(1780);
      q.push({ type: 'VIDEO', codec: 'h264', pts: 1, data: new Uint8Array(1), isKeyframe: true });
      c.enqueueFrame({ pts: 1, duration: .04, isKeyframe: true, data: { close: vi.fn() } as unknown as VideoFrame });
      c['tick']();
      expect(paint).not.toHaveBeenCalled();
      now.mockReturnValue(2000);
      c['tick']();
      expect(paint).toHaveBeenCalledOnce();
      expect(c.getCurrentTime()).toBeCloseTo(1);
    } finally {
      q.reset();
      c.destroy();
    }
  });

  it.each([true, false])('distinguishes a delayed decoder from a gap (packets buffered: %s)', buffered => {
    const now = vi.spyOn(performance, 'now').mockReturnValue(1000);
    const paint = vi.fn();
    const c = new PlaybackController(null, paint, null, null, null, undefined, undefined, false,
      new Logger('test', 'silent'), null, () => ({
        wallClock: undefined, hasVideoThrough:() => buffered, playbackFloor:() => undefined, canShowTrimmedFrame: () => false, isEarlyStart: () => false,
      }));
    c.duration = Infinity;
    c.start();
    const frame = (pts: number) => ({ pts, duration: .04, data: { close: vi.fn() } as unknown as VideoFrame });
    try {
      c.enqueueFrame(frame(0));
      c['tick']();
      const late = Array.from({length:6}, (_, i) => frame((i+1)*.04));
      for (const f of late) c.enqueueFrame(f);
      now.mockReturnValue(1800);
      c['tick']();
      if (!buffered) {
        expect(c.getCurrentTime()).toBeCloseTo(.04);
        return;
      }
      expect(c.getCurrentTime()).toBeCloseTo(.8);
      for (const f of late) expect(f.data.close).toHaveBeenCalledOnce();
      const fresh = frame(.8);
      c.enqueueFrame(fresh);
      c['tick']();
      expect(paint).toHaveBeenLastCalledWith(fresh.data);
      expect(c.getDiagnostics().queueLength).toBe(0);
    } finally {
      c.destroy();
    }
  });
});

it('releases a decoded backlog when a delayed wall resumes at its normal packet cadence', () => {
  const now = vi.spyOn(performance, 'now').mockReturnValue(1000);
  const c = new PlaybackController(null, null, null, null, null, undefined, undefined, false,
    new Logger('test', 'silent'), null, () => ({
      wallClock: undefined, hasVideoThrough:() => true, playbackFloor:() => .8, canShowTrimmedFrame: () => false, isEarlyStart: () => false,
    }));
  c.duration = Infinity;
  c.start();
  const frames = Array.from({ length:27 }, (_,i) => ({
    pts: i / 25, duration:.04, data:{ close:vi.fn() } as unknown as VideoFrame,
  }));
  try {
    c.enqueueFrame(frames[0]);
    c['tick']();
    now.mockReturnValue(1040);
    for (const frame of frames.slice(1)) c.enqueueFrame(frame);
    c['tick']();
    expect(c.getCurrentTime()).toBeCloseTo(.8);
    expect(c.getDiagnostics().queueLength).toBe(6);
    for (const frame of frames.slice(0,21)) expect(frame.data.close).toHaveBeenCalledOnce();
    for (const frame of frames.slice(21)) expect(frame.data.close).not.toHaveBeenCalled();
  } finally {
    c.destroy();
  }
});

describe('wall presentation accounting', () => {
  function setup(wall: boolean, canShowTrimmedFrame = (_pts: number) => false) {
    const now = vi.spyOn(performance, 'now').mockReturnValue(1000);
    const paint = vi.fn();
    const c = new PlaybackController(null, paint, null, null, null, undefined, undefined, false,
      new Logger('test', 'silent'), null, wall ? () => ({
        wallClock: undefined, hasVideoThrough: () => true, playbackFloor: () => undefined, canShowTrimmedFrame, isEarlyStart: () => false,
      }) : undefined);
    const push = (pts: number) => {
      const data = { close: vi.fn() } as unknown as VideoFrame;
      c.enqueueFrame({ pts, duration: .04, data });
      return data;
    };
    const step = (ms: number) => { now.mockReturnValue(1000 + ms); c['tick'](); };
    c.start();
    push(0);
    step(0);
    return { c, step, paint, push };
  }

  it('preserves the decode lead at a recovery IDR but still follows a discontinuity', () => {
    const { c, step, paint } = setup(true);
    const key = (pts: number) => c.enqueueFrame({
      pts, duration: .04, isKeyframe: true, data: { close: vi.fn() } as unknown as VideoFrame,
    });
    try {
      key(2);
      step(1800);
      expect(c.getCurrentTime()).toBeCloseTo(1.8);
      expect(paint).toHaveBeenCalledTimes(1);
      step(2000);
      expect(paint).toHaveBeenCalledTimes(2);
      key(7);
      step(2100);
      expect(c.getCurrentTime()).toBeCloseTo(7);
    } finally { c.destroy(); }
  });

  it('uses only the newest frame within the packet deadline during active trimming', () => {
    const allow = vi.fn((pts: number) => pts <= .12);
    const { c, step, paint, push } = setup(true, allow);
    try {
      const older = push(.08), newest = push(.12);
      step(450);
      expect(paint).toHaveBeenLastCalledWith(newest);
      expect(allow).toHaveBeenCalledOnce();
      expect(allow).toHaveBeenCalledWith(.12);
      expect(older.close).toHaveBeenCalledOnce();
      const stale = push(.16);
      step(800);
      expect(stale.close).toHaveBeenCalledOnce();
      expect(paint).toHaveBeenCalledTimes(2);
      expect(c.getCurrentTime()).toBeCloseTo(.8);
    } finally { c.destroy(); }
  });

  it('keeps a full-rate wall moving across staggered decoder delays without rewinding the clock', () => {
    const counts: number[] = [];
    for (let tile = 0; tile < 48; tile++) {
      const { c, step, push } = setup(true);
      try {
        // Each decoder still delivers 25 fps, but the last callback is 188 ms late.
        const delay = tile * 4;
        for (let i = 1; i <= 50; i++) {
          push(i / 25);
          step(i * 40 + delay);
        }
        counts.push(c.getDiagnostics().renderedFrames - 1);
        expect(c.getCurrentTime()).toBeCloseTo(2 + delay / 1000);
        expect(c.getDiagnostics().queueLength).toBe(0);
      } finally { c.destroy(); }
    }
    expect(Math.min(...counts)).toBe(50);
  });

  it('uses only the newest bounded fallback and resumes fresh video immediately', () => {
    const { c, step, push, paint } = setup(true);
    try {
      const stale = push(.04), older = push(.12), newest = push(.16);
      step(320);
      expect(paint).toHaveBeenLastCalledWith(newest);
      for (const f of [stale, older, newest]) expect(f.close).toHaveBeenCalledOnce();
      expect(c.getDiagnostics().frameDrops.late).toBe(2);
      const expired = push(.2);
      step(500);
      expect(paint).toHaveBeenCalledTimes(2);
      expect(expired.close).toHaveBeenCalledOnce();
      const fresh = push(.52);
      step(520);
      expect(paint).toHaveBeenLastCalledWith(fresh);
      expect(c.getCurrentTime()).toBeCloseTo(.52);
    } finally { c.destroy(); }
  });

  it('keeps the normal deadline outside the muted wall', () => {
    const { c, step, push, paint } = setup(false);
    try {
      const late = push(.04);
      step(160);
      expect(paint).toHaveBeenCalledTimes(1);
      expect(late.close).toHaveBeenCalledOnce();
      expect(c.getDiagnostics().frameDrops.late).toBe(1);
    } finally { c.destroy(); }
  });

  it('keeps adjacent frames across a late refresh without accumulating latency', () => {
    const {c, step, paint, push} = setup(true);
    try {
      const a = push(.04), b = push(.08), d = push(.12);
      step(83);
      expect(paint).toHaveBeenLastCalledWith(a);
      expect(b.close).not.toHaveBeenCalled();
      step(100);
      expect(paint).toHaveBeenLastCalledWith(b);
      step(119);
      expect(paint).toHaveBeenLastCalledWith(d);
      expect(c.getDiagnostics()).toMatchObject({ renderedFrames:4, droppedFrames:0, queueLength:0 });
    } finally { c.destroy(); }
  });

  it.each([false, true])('accounts for replacements, old PTS, flushes and compressed skips (wall %s)', wall => {
    const {c, step, paint, push} = setup(wall);
    try {
      const a = push(.04), b = push(.08), d = push(.12);
      step(122);
      expect(paint).toHaveBeenLastCalledWith(d);
      for (const item of [a,b,d]) expect(item.close).toHaveBeenCalledOnce();
      const duplicate = push(.12);
      step(133);
      expect(duplicate.close).toHaveBeenCalledOnce();
      push(.16);
      c.reportSkippedLiveFrames(7);
      const before = c.getDiagnostics();
      expect(before).toMatchObject({decodedFrames:6, renderedFrames:2, queueLength:1, droppedFrames:10,
        frameDrops:{superseded:2, nonIncreasing:1, flushed:0, beforeDecode:7}});
      c.flush();
      expect(before.frameDrops.flushed).toBe(0);
      expect(c.getDiagnostics()).toMatchObject({queueLength:0, droppedFrames:11, frameDrops:{flushed:1}});
    } finally { c.destroy(); }
  });

  it('retains latest-due selection on ordinary playback and on a capped wall', () => {
    for (const wall of [false,true]) {
      const { c, step, paint, push } = setup(wall);
      try {
        push(.04);
        const b = push(.08);
        if (wall) c.setLowPower(true);
        step(83);
        expect(paint).toHaveBeenLastCalledWith(b);
      } finally { c.destroy(); }
    }
  });

  it('separates output failures, late arrivals and preroll from successful paints', () => {
    const { c, step, paint, push } = setup(true);
    try {
      paint.mockImplementationOnce(() => { throw Error('render failed'); });
      const failed = push(.04);
      step(40);
      const late = push(.08);
      push(.24);
      step(240);
      c.seek(2);
      const stale = push(1.9);
      const d = c.getDiagnostics();
      expect(d).toMatchObject({ decodedFrames:5, renderedFrames:2, droppedFrames:3, queueLength:0,
        frameDrops:{renderError:1, late:1, preroll:1} });
      expect(Object.values(d.frameDrops).reduce((a,b) => a+b, 0)).toBe(d.droppedFrames);
      for (const item of [failed, late, stale]) expect(item.close).toHaveBeenCalledOnce();
    } finally { c.destroy(); }
  });

  it('does not trade a sustained refresh shortage for an increasing live delay', () => {
    const { c, step, push } = setup(true);
    try {
      let next = 1;
      for (let ms=60; ms<=6000; ms+=60) {
        while (next*40 <= ms+120) push(next++ / 25);
        step(ms);
        expect(ms/1000 - c['lastRenderedPTS']).toBeLessThan(.056);
      }
      const d = c.getDiagnostics();
      expect(d.frameDrops.superseded).toBeGreaterThan(0);
      expect(d.decodedFrames).toBe(d.renderedFrames + d.droppedFrames + d.queueLength);
    } finally { c.destroy(); }
  });
});
