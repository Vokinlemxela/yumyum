import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LivePacketQueue, type MediaPacket } from './LivePacketQueue.js';

function sample(index: number, audio = false): MediaPacket {
  return {
    type: audio ? 'AUDIO' : 'VIDEO',
    codec: audio ? 'aac' : 'h264',
    pts: index / 25,
    data: new Uint8Array(16),
    isKeyframe: !audio && index % 25 === 0,
  };
}

describe('live HLS packet pacing', () => {
  beforeEach(() => vi.useFakeTimers({ now: 0 }));
  afterEach(() => vi.useRealTimers());

  it('only skips complete non-reference AVC samples on a busy muted wall', () => {
    const delta = { ...sample(1), description: Uint8Array.of(1, 100, 0, 31, 255, 225, 0),
      data: Uint8Array.of(0, 0, 0, 2, 1, 128) };
    const test = (packet: MediaPacket, busy = true, wall = true) => {
      const sent = vi.fn(), skipped = vi.fn();
      const q = new LivePacketQueue(sent, () => busy, skipped, vi.fn(), () => wall);
      try {
        q.push(packet);
        busy = false;
        vi.advanceTimersByTime(40);
        expect(q.bufferedBytes).toBe(0);
        expect(sent.mock.calls.length + skipped.mock.calls.length).toBe(1);
        return skipped.mock.calls.length;
      } finally { q.reset(); }
    };
    expect(test(delta)).toBe(1);
    expect(test(delta, false)).toBe(0);
    expect(test(delta, true, false)).toBe(0);
    expect(test({ ...delta, isKeyframe: true })).toBe(0);
    expect(test({ ...delta, codec: 'h265' })).toBe(0);
    expect(test({ ...delta, description: undefined })).toBe(0);
    for (const width of [1, 2, 3, 4]) {
      const description = delta.description.slice();
      description[4] = 0xfc | (width - 1);
      expect(test({ ...delta, description, data: delta.data.slice(4 - width) })).toBe(width === 3 ? 0 : 1);
    }
    expect(test({ ...delta, data: Uint8Array.of(...delta.data, ...delta.data) })).toBe(1);
    for (const tail of [[0], [0, 0, 0, 0], [0, 0, 0, 3, 1, 128], [0, 0, 0, 2, 0x41, 128],
      [0, 0, 0, 2, 0x67, 128], [0, 0, 0, 2, 0x65, 128], [0xff, 0xff, 0xff, 0xff]]) {
      expect(test({ ...delta, data: Uint8Array.of(...delta.data, ...tail) })).toBe(0);
    }
  });

  it('stops trimming automatically after a brief burst and immediately on reset or unmute', () => {
    let busy = true, muted = true;
    const sent = vi.fn();
    const q = new LivePacketQueue(sent, () => busy, vi.fn(), vi.fn(), () => muted);
    const packet = { ...sample(1), description: Uint8Array.of(1, 100, 0, 31, 255, 225, 0),
      data: Uint8Array.of(0, 0, 0, 2, 1, 128) };
    try {
      expect(q.canShowTrimmedFrame(0)).toBe(false);
      q.push(packet);
      busy = false;
      vi.advanceTimersByTime(20);
      expect(q.canShowTrimmedFrame(.04)).toBe(true);
      expect(q.canShowTrimmedFrame(-.45)).toBe(false);
      q.push(packet);
      expect(sent).not.toHaveBeenCalled();
      muted = false;
      q.push(packet);
      expect(sent).toHaveBeenCalledOnce();
      muted = true;
      vi.advanceTimersByTime(120);
      q.push(packet);
      expect(sent).toHaveBeenCalledTimes(2);
      busy = true;
      q.push(packet);
      q.reset();
      expect(q.canShowTrimmedFrame(.04)).toBe(false);
      busy = false;
      q.push(packet);
      expect(sent).toHaveBeenCalledTimes(3);
    } finally { q.reset(); }
  });

  it('preserves references when a muted wall decoder has capacity for 20 of 25 frames/s', () => {
    const sent: number[] = [];
    const drop = vi.fn(), seek = vi.fn();
    let pending = 0;
    const q = new LivePacketQueue(p => {
      sent.push(Math.round(p.pts * 25));
      pending++;
    }, () => pending >= 4, drop, seek, () => true);
    const timer = setInterval(() => { if (pending) pending--; }, 50);
    try {
      for (let i = 0; i < 250; i++) q.push({
        ...sample(i), isKeyframe: i % 50 === 0,
        description: Uint8Array.of(1, 100, 0, 31, 255, 225, 0),
        data: Uint8Array.of(0, 0, 0, 2, i % 2 ? 0x01 : 0x41, 0x80),
      });
      vi.advanceTimersByTime(10000);
      expect(sent.filter(i => !(i % 2))).toHaveLength(125);
      expect(sent.length).toBeGreaterThanOrEqual(190);
      expect(sent.length + drop.mock.calls.reduce((sum, [n]) => sum + n, 0)).toBe(250);
      expect(q.bufferedBytes).toBe(0);
      expect(seek).not.toHaveBeenCalled();
    } finally { clearInterval(timer); q.reset(); }
  });

  it('cuts a delayed run of references only when the next IDR enters the decode window', () => {
    let busy = false;
    const sent: number[] = [];
    const seek = vi.fn();
    const q = new LivePacketQueue(p => sent.push(p.pts), () => busy, vi.fn(), seek, () => true);
    try {
      q.push(sample(0));
      vi.advanceTimersByTime(720);
      busy = true;
      q.push({ ...sample(17), description: Uint8Array.of(1, 100, 0, 31, 255, 225, 0),
        data: Uint8Array.of(0, 0, 0, 2, 1, 128) });
      for (let i = 18; i <= 25; i++) q.push(sample(i));
      vi.advanceTimersByTime(70);
      busy = false;
      vi.advanceTimersByTime(50);
      expect(sent).toEqual([0, 1]);
      expect(seek).not.toHaveBeenCalled();
      expect(q.bufferedBytes).toBe(0);
    } finally { q.reset(); }
  });

  it('feeds a ten-second burst at camera cadence with a bounded decode lead for both tracks', () => {
    const video: number[] = [], audio: number[] = [];
    const onDrop = vi.fn();
    const queue = new LivePacketQueue(p => (p.type === 'VIDEO' ? video : audio).push(p.pts), () => false, onDrop, vi.fn());
    // fMP4 can deliver a complete video track before any audio from the same fragment.
    for (const isAudio of [false, true]) for (let i = 0; i < 250; i++) queue.push(sample(i, isAudio));
    expect(queue.hasLookahead).toBe(true);
    expect(video.length).toBeLessThan(10);
    expect(audio.length).toBeLessThan(10);
    for (let seconds = 1; seconds <= 10; seconds++) {
      vi.advanceTimersByTime(1000);
      for (const track of [audio, video]) {
        expect(track.length).toBeGreaterThanOrEqual(seconds * 25);
        expect(track.length).toBeLessThanOrEqual(seconds * 25 + 7);
      }
    }
    expect(onDrop).not.toHaveBeenCalled();
    expect(video).toEqual(audio);
    expect(queue.hasLookahead).toBe(false);
    expect(queue.bufferedBytes).toBe(0);
  });

  it('recovers at a recent keyframe instead of decoding seconds of stale video after a stall', () => {
    let congested = true;
    const video: MediaPacket[] = [];
    const onDrop = vi.fn();
    const onCatchUp = vi.fn();
    const queue = new LivePacketQueue(p => video.push(p), () => congested, onDrop, onCatchUp);
    for (let i = 0; i < 250; i++) queue.push(sample(i));
    vi.advanceTimersByTime(5550);
    expect(video).toHaveLength(0);
    congested = false;
    vi.advanceTimersByTime(300);
    expect(video[0].isKeyframe).toBe(true);
    expect(video[0].pts).toBeGreaterThanOrEqual(4);
    expect(video.at(-1)!.pts).toBeGreaterThan(5.5);
    expect(onDrop.mock.calls.reduce((sum, [n]) => sum + n, 0)).toBeGreaterThanOrEqual(100);
    queue.reset();
    const delivered = video.length;
    vi.advanceTimersByTime(10_000);
    expect(video).toHaveLength(delivered);
  });

  it('decodes a long GOP as preroll while presenting from the recovered live clock', () => {
    let congested = true;
    const onCatchUp = vi.fn();
    const queue = new LivePacketQueue(vi.fn(), () => congested, vi.fn(), onCatchUp);
    for (let i = 0; i < 250; i++) queue.push({ ...sample(i), isKeyframe: i === 0 });
    vi.advanceTimersByTime(5500);
    expect(onCatchUp).not.toHaveBeenCalled();
    congested = false;
    vi.advanceTimersByTime(500);
    expect(onCatchUp).toHaveBeenCalledTimes(1);
    expect(onCatchUp.mock.calls[0][0]).toBeCloseTo(5.5, 1);
    queue.reset();
  });

  it('caps retained payload size and waits for a keyframe after an oversized GOP', () => {
    const queue = new LivePacketQueue(vi.fn(), () => true, vi.fn(), vi.fn());
    const data = new Uint8Array(1024 * 1024);
    for (let i = 0; i < 40; i++) {
      queue.push({ ...sample(i), isKeyframe: i === 0, data });
      expect(queue.bufferedBytes).toBeLessThanOrEqual(32 * 1024 * 1024);
    }
    expect(queue.bufferedBytes).toBe(0);
    queue.push(sample(50));
    expect(queue.bufferedBytes).toBe(16);
    queue.reset();
  });

  it('keeps each new IDR decodable under pressure and resumes 25 fps without seeking', () => {
    const sent: MediaPacket[] = [];
    const dropped = vi.fn(), seek = vi.fn();
    let pending = 0;
    const q = new LivePacketQueue(p => {
      sent.push(p);
      pending++;
    }, () => pending >= 4, dropped, seek, () => true);
    const timer = setInterval(() => { if (pending) pending--; }, 200);
    try {
      for (let i = 0; i < 300; i++) q.push({ ...sample(i), isKeyframe: i % 50 === 0 });
      vi.advanceTimersByTime(7200);
      expect(seek).not.toHaveBeenCalled();
      expect(sent.filter(p => p.isKeyframe).map(p => p.pts)).toEqual([0, 2, 4, 6]);
      for (let i = 1; i < sent.length; i++) {
        if (sent[i].pts - sent[i - 1].pts > .05) expect(sent[i].isKeyframe).toBe(true);
      }
      clearInterval(timer);
      pending = 0;
      const fast = setInterval(() => { pending = 0; }, 10);
      vi.advanceTimersByTime(5000);
      clearInterval(fast);
      expect(sent.filter(p => p.pts >= 8)).toHaveLength(100);
      expect(sent.length + dropped.mock.calls.reduce((s, [n]) => s + n, 0)).toBe(300);
      expect(q.bufferedBytes).toBe(0);
    } finally { clearInterval(timer); q.reset(); }
  });

  it('resumes ordinary preroll for a long GOP without repeatedly pausing the same GOP', () => {
    const seek = vi.fn();
    let pending = 4;
    const q = new LivePacketQueue(() => pending++, () => pending >= 4, vi.fn(), seek, () => true);
    try {
      for (let i = 0; i < 150; i++) q.push({ ...sample(i), isKeyframe: i === 0 });
      vi.advanceTimersByTime(900);
      pending = 0;
      vi.advanceTimersByTime(1800);
      expect(seek).toHaveBeenCalledOnce();
      expect(pending).toBe(4);
      pending = 0;
      vi.advanceTimersByTime(100);
      expect(pending).toBe(4);
      expect(seek).toHaveBeenCalledOnce();
    } finally { q.reset(); }
  });

  it.each(['audio', 'reset'])('cancels waiting for an IDR on %s', action => {
    let busy = true, muted = true;
    const send = vi.fn();
    const q = new LivePacketQueue(send, () => busy, vi.fn(), vi.fn(), () => muted);
    try {
      for (let i = 0; i < 50; i++) q.push(sample(i));
      vi.advanceTimersByTime(700);
      busy = false;
      if (action === 'audio') muted = false;
      else { q.reset(); q.push(sample(10)); }
      vi.advanceTimersByTime(50);
      expect(send).toHaveBeenCalled();
      expect(send.mock.calls[0][0].pts).toBe(action === 'audio' ? 0 : .4);
    } finally { q.reset(); }
  });
});

describe('live packet horizon', () => {
  it('requires a running clock and video covering the requested position', () => {
    vi.useFakeTimers({ now: 0 });
    const queue = new LivePacketQueue(vi.fn(), () => true, vi.fn(), vi.fn());
    try {
      expect(queue.hasVideoThrough(0)).toBe(false);
      for (let i = 0; i <= 25; i++) queue.push(sample(i));
      expect(queue.hasVideoThrough(.8)).toBe(false);
      vi.advanceTimersByTime(850);
      expect(queue.hasVideoThrough(.8)).toBe(true);
      expect(queue.playbackFloor(1.04)).toBeCloseTo(.8);
      expect(queue.playbackFloor(10)).toBeCloseTo(.85);
      vi.advanceTimersByTime(400);
      expect(queue.hasVideoThrough(1.2)).toBe(false);
      queue.reset();
      expect(queue.playbackFloor(1.04)).toBeUndefined();
      expect(queue.hasVideoThrough(.8)).toBe(false);
    } finally {
      queue.reset();
      vi.useRealTimers();
    }
  });
});

describe('delayed contiguous segments on a muted wall', () => {
  beforeEach(() => vi.useFakeTimers({now:0}));
  afterEach(() => vi.useRealTimers());

  it('backs off playlist polls only while a muted tile has enough compressed video', () => {
    let muted = true;
    const q = new LivePacketQueue(vi.fn(), () => false, vi.fn(), vi.fn(), () => muted);
    try {
      for (let i = 0; i < 36; i++) q.push(sample(i));
      expect(q.playlistDelayMs).toBeGreaterThan(590);
      expect(q.playlistDelayMs).toBeLessThanOrEqual(600);
      muted = false;
      expect(q.playlistDelayMs).toBe(0);
      muted = true;
      vi.advanceTimersByTime(600);
      expect(q.playlistDelayMs).toBe(0);
      vi.advanceTimersByTime(2100);
      for (let i = 36; i < 75; i++) q.push(sample(i));
      expect(q.playlistDelayMs).toBe(0);
    } finally { q.reset(); }
  });

  it.each([350, 520])('recovers when the missing HLS segments arrive %i ms apart', spacing => {
    const q = new LivePacketQueue(vi.fn(), () => false, vi.fn(), vi.fn(), () => true);
    try {
      for (let i = 0; i < 25; i++) q.push(sample(i));
      vi.advanceTimersByTime(3055);
      // The loader cannot request the next segment while hasLookahead is set.
      for (let segment = 1; segment <= 4; segment++) {
        if (segment > 1) vi.advanceTimersByTime(spacing);
        expect(q.hasLookahead).toBe(false);
        for (let i = 0; i < 25; i++) q.push(sample(segment * 25 + i));
        if (segment < 4) expect(q.playbackFloor(10)).toBeCloseTo(1 + (segment - 1) * spacing / 1000);
      }
      vi.advanceTimersByTime(200);
      expect(q.playbackFloor(10)).toBeCloseTo(performance.now() / 1000);
      expect(q.lastSentPTS).toBeGreaterThanOrEqual(performance.now() / 1000);
    } finally { q.reset(); }
  });

  it('keeps a real pause on the new timeline once recovery expires', () => {
    const q = new LivePacketQueue(vi.fn(), () => false, vi.fn(), vi.fn(), () => true);
    try {
      for (let i = 0; i < 25; i++) q.push(sample(i));
      vi.advanceTimersByTime(3055);
      for (let segment = 1; segment <= 5; segment++) {
        for (let i = 0; i < 25; i++) q.push(sample(segment * 25 + i));
        vi.advanceTimersByTime(1000);
        expect(q.playbackFloor(20)).toBeCloseTo(segment + 1);
      }
      for (let i = 150; i < 225; i++) q.push(sample(i));
      expect(q.hasLookahead).toBe(true);
      expect(q.playbackFloor(20)).toBeCloseTo(6);
    } finally { q.reset(); }
  });

  it.each([1150, 1850])('does not lock in a %i ms delay while the playlist stays ahead', lag => {
    const q = new LivePacketQueue(vi.fn(), () => false, vi.fn(), vi.fn(), () => true);
    const segment = (id: number) => {
      for (let i = 0; i < 25; i++) q.push(sample(id * 25 + i));
    };
    try {
      segment(0);
      vi.advanceTimersByTime(lag + 1000);
      for (let id = 1; id <= 8; id++) {
        if (id > 1) vi.advanceTimersByTime(1000);
        segment(id);
        if (id === 1 || id === 5) q.noteLiveBacklog(4);
        // Another published segment alone is not a decodable frame.
        expect(q.wallClock).toBeCloseTo(id);
      }
      for (let id = 9; id <= 11; id++) {
        vi.advanceTimersByTime(350);
        expect(q.hasLookahead).toBe(false);
        segment(id);
      }
      vi.advanceTimersByTime(250);
      expect(q.wallClock).toBeCloseTo(performance.now() / 1000);
      expect(q.lastSentPTS).toBeGreaterThanOrEqual(q.wallClock!);
    } finally { q.reset(); }
  });

  it('keeps the original timeline through several consecutive late deliveries', () => {
    const q = new LivePacketQueue(vi.fn(), () => false, vi.fn(), vi.fn(), () => true);
    const segment = (id: number) => {
      for (let i = 0; i < 25; i++) q.push(sample(id * 25 + i));
    };
    try {
      segment(0);
      vi.advanceTimersByTime(2350);
      segment(1);
      vi.advanceTimersByTime(2100);
      segment(2);
      for (let i = 3; i <= 6; i++) {
        vi.advanceTimersByTime(350);
        segment(i);
      }
      vi.advanceTimersByTime(350);
      expect(q.playbackFloor(10)).toBeCloseTo(6.2);
    } finally { q.reset(); }
  });

  it('recovers two stalls larger in total than the compressed queue limit', () => {
    const q = new LivePacketQueue(vi.fn(), () => false, vi.fn(), vi.fn(), () => true);
    const segment = (id: number) => {
      expect(q.hasLookahead).toBe(false);
      for (let i = 0; i < 25; i++) q.push(sample(id * 25 + i));
    };
    try {
      segment(0);
      vi.advanceTimersByTime(2700);
      segment(1);
      q.noteLiveBacklog(3);
      vi.advanceTimersByTime(2650);
      segment(2);
      q.noteLiveBacklog(3);
      expect(q.wallClock).toBeCloseTo(2);
      for (let id = 3; id <= 7; id++) {
        vi.advanceTimersByTime(350);
        segment(id);
      }
      vi.advanceTimersByTime(250);
      expect(q.wallClock).toBeCloseTo(performance.now() / 1000);
      expect(q.lastSentPTS).toBeGreaterThanOrEqual(q.wallClock!);
    } finally { q.reset(); }
  });

  it('retains the clock across skipped live segments when the replacement IDR is still late', () => {
    const q = new LivePacketQueue(vi.fn(), () => false, vi.fn(), vi.fn(), () => true);
    const segment = (id: number) => {
      for (let i = 0; i < 25; i++) q.push(sample(id * 25 + i));
    };
    try {
      segment(0);
      vi.advanceTimersByTime(6850);
      segment(5);
      expect(q.wallClock).toBeCloseTo(5);
      for (let id = 6; id <= 8; id++) {
        vi.advanceTimersByTime(350);
        segment(id);
      }
      expect(q.wallClock).toBeCloseTo(7.9);
    } finally { q.reset(); }
  });

  it('preserves the original pace when a replacement GOP leads the delayed clock', () => {
    const q = new LivePacketQueue(vi.fn(), () => false, vi.fn(), vi.fn(), () => true);
    const segment = (id: number) => {
      for (let i = 0; i < 25; i++) q.push(sample(id * 25 + i));
    };
    try {
      segment(0);
      vi.advanceTimersByTime(3300);
      segment(1);
      vi.advanceTimersByTime(3200);
      segment(6);
      expect(q.wallClock).toBeCloseTo(6.5);
      vi.advanceTimersByTime(500);
      segment(7);
      vi.advanceTimersByTime(400);
      expect(q.wallClock).toBeCloseTo(7.4);
    } finally { q.reset(); }
  });

  it('resumes a dormant clock only when a fresh manifest proves there is a backlog', () => {
    const q = new LivePacketQueue(vi.fn(), () => false, vi.fn(), vi.fn(), () => true);
    const segment = (id: number) => {
      for (let i = 0; i < 25; i++) q.push(sample(id * 25 + i));
    };
    try {
      segment(0);
      vi.advanceTimersByTime(2850);
      for (let id = 1; id <= 7; id++) {
        if (id > 1) vi.advanceTimersByTime(1000);
        segment(id);
        expect(q.wallClock).toBeCloseTo(id);
      }
      q.noteLiveBacklog(3);
      for (let id = 8; id <= 10; id++) {
        vi.advanceTimersByTime(350);
        expect(q.hasLookahead).toBe(false);
        segment(id);
      }
      expect(q.wallClock).toBeCloseTo(performance.now() / 1000);
    } finally { q.reset(); }
  });

  it('does not wait on a stale clock with only a later playable GOP available', () => {
    const q = new LivePacketQueue(vi.fn(), () => false, vi.fn(), vi.fn(), () => true);
    const segment = (id: number) => {
      for (let i = 0; i < 25; i++) q.push(sample(id * 25 + i));
    };
    try {
      segment(0);
      vi.advanceTimersByTime(8100);
      segment(1);
      for (let id = 2; id <= 6; id++) {
        vi.advanceTimersByTime(1000);
        segment(id);
      }
      vi.advanceTimersByTime(500);
      segment(13);
      // Play the tail of segment 6 first, even though the next IDR is ready.
      vi.advanceTimersByTime(260);
      expect(q.lastSentPTS).toBeLessThan(7);
      vi.advanceTimersByTime(800);
      expect(q.lastSentPTS).toBeGreaterThan(13);
      expect(q.wallClock).toBeLessThanOrEqual(performance.now() / 1000);
    } finally { q.reset(); }
  });

  it.each(['timestamp restart', 'reset', 'unmute'])('does not reuse a dormant reference after %s', boundary => {
    let muted = true;
    const q = new LivePacketQueue(vi.fn(), () => false, vi.fn(), vi.fn(), () => muted);
    const segment = (id: number) => {
      for (let i = 0; i < 25; i++) q.push(sample(id * 25 + i));
    };
    try {
      segment(0);
      vi.advanceTimersByTime(2900);
      segment(1);
      for (let id = 2; id <= 6; id++) {
        vi.advanceTimersByTime(1000);
        segment(id);
      }
      if (boundary === 'reset') q.reset();
      if (boundary === 'unmute') {
        muted = false;
        vi.advanceTimersByTime(1000);
        segment(7);
        muted = true;
      }
      vi.advanceTimersByTime(2200);
      // A real timestamp restart is unrelated to the previous source time.
      segment(0);
      q.noteLiveBacklog(3);
      for (let i = 1; i <= 2; i++) {
        vi.advanceTimersByTime(200);
        segment(i);
      }
      expect(q.wallClock).toBeCloseTo(.4);
    } finally { q.reset(); }
  });

  it('keeps catching up when each new GOP closes only part of the gap', () => {
    const q = new LivePacketQueue(vi.fn(), () => false, vi.fn(), vi.fn(), () => true);
    const segment = (id: number) => {
      for (let i = 0; i < 25; i++) q.push(sample(id * 25 + i));
    };
    try {
      segment(0);
      vi.advanceTimersByTime(3055);
      segment(1);
      for (let i = 2; i <= 8; i++) {
        vi.advanceTimersByTime(i <= 5 ? 850 : 520);
        expect(q.hasLookahead).toBe(false);
        segment(i);
      }
      vi.advanceTimersByTime(250);
      expect(q.playbackFloor(20)).toBeCloseTo(performance.now() / 1000);
    } finally { q.reset(); }
  });

  it('bounds recovery reads and restores the usual limit immediately on unmute', () => {
    let muted = true;
    const q = new LivePacketQueue(vi.fn(), () => false, vi.fn(), vi.fn(), () => muted);
    try {
      for (let i = 0; i < 25; i++) q.push(sample(i));
      vi.advanceTimersByTime(7000);
      for (let i = 25; i < 75; i++) q.push(sample(i));
      expect(q.hasLookahead).toBe(false);
      muted = false;
      expect(q.hasLookahead).toBe(true);
      muted = true;
      for (let i = 75; i < 110; i++) q.push(sample(i));
      expect(q.hasLookahead).toBe(true);
      expect(q.lastSentPTS).toBeLessThanOrEqual(1.24);
    } finally { q.reset(); }
  });

  it.each([true,false])('recovers the previous timeline only with new evidence (burst: %s)', burst => {
    const q = new LivePacketQueue(vi.fn(), () => false, vi.fn(), vi.fn(), () => true);
    try {
      for (let i=0; i<25; i++) q.push(sample(i));
      vi.advanceTimersByTime(2400);
      for (let i=25; i<50; i++) q.push(sample(i));
      expect(q.playbackFloor(10)).toBeCloseTo(1);
      vi.advanceTimersByTime(burst ? 50 : 1000);
      for (let i=50; i<75; i++) q.push(sample(i));
      vi.advanceTimersByTime(250);
      expect(q.playbackFloor(10)).toBeCloseTo(burst ? 2.7 : 2.25);
      expect(q.lastSentPTS).toBeGreaterThan(burst ? 2.8 : 2.35);
    } finally { q.reset(); }
  });

  it('keeps a genuine time jump and a reset independent of old data', () => {
    const q = new LivePacketQueue(vi.fn(), () => false, vi.fn(), vi.fn(), () => true);
    try {
      for (let i=0; i<25; i++) q.push(sample(i));
      vi.advanceTimersByTime(3000);
      q.push(sample(125));
      expect(q.playbackFloor(10)).toBeCloseTo(5);
      q.reset();
      q.push(sample(0));
      expect(q.playbackFloor(10)).toBeCloseTo(0);
    } finally { q.reset(); }
  });
});
