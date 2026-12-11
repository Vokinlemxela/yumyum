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
