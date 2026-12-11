import { TimingPolicy } from './TimingPolicy.js';

/** Demux output stays compressed until its decode deadline. Each track keeps
 * decode order, which can differ from presentation order with B-frames. */
export interface MediaPacket {
  type: 'VIDEO' | 'AUDIO';
  codec: 'h264' | 'h265' | 'mjpeg' | 'aac';
  pts: number;
  data: Uint8Array;
  isKeyframe?: boolean;
  parsedCodec?: string;
  description?: Uint8Array;
}

const DECODE_AHEAD = TimingPolicy.LIVE_DECODE_AHEAD;
const FETCH_AHEAD = 1.5;
// While testing a pre-stall timeline, allow up to one additional fetch window.
const WALL_RECOVERY_WINDOW = 2 * FETCH_AHEAD;
const WALL_PACKET_LAG = 0.5;
// Keep a short window across decoder dequeues. A single free slot does not
// mean a full queue can sustain the source rate again.
const WALL_TRIM_MS = 100;
const MAX_KEY_WAIT = 2;
const MAX_BYTES = 32 * 1024 * 1024;
const MAX_PACKETS = 4096;

/** Only drop an entire AVC sample if every length-prefixed NAL is a
 * non-reference, non-IDR slice. Preserve parameter sets and unknown layouts. */
function disposableAVC({ codec, data, description, isKeyframe }: MediaPacket): boolean {
  if (isKeyframe || codec !== 'h264' || !description || description.length < 7 || description[0] !== 1) return false;
  const prefix = (description[4] & 3) + 1;
  if (prefix === 3 || !data.length) return false;
  for (let pos = 0; pos < data.length;) {
    if (pos + prefix > data.length) return false;
    let size = 0;
    for (let i = 0; i < prefix; i++) size = size * 256 + data[pos++];
    if (size < 2 || pos + size > data.length || data[pos] !== 0x01) return false;
    pos += size;
  }
  return true;
}

export class LivePacketQueue {
  private video: MediaPacket[] = [];
  private audio: MediaPacket[] = [];
  private bytes = 0;
  private anchor: number | undefined;
  // Passive upper bound for this continuous media timeline. It never
  // increases the fetch budget or changes playback without new evidence.
  private referenceAnchor?: number;
  private backlogUntil = -Infinity;
  private priorClock?: { anchor: number; until: number; recovered: number; backlog: boolean };
  private timer: ReturnType<typeof setTimeout> | undefined;
  private waitForKeyframe = false;
  private catchingUp = false;
  private wallKeyDeadline?: number;
  private lastTrim = -Infinity;
  private lastArrival = 0;
  public lastSentPTS: number | undefined;

  constructor(
    private send: (packet: MediaPacket) => void,
    private videoBusy: () => boolean,
    private onDrop: (count: number) => void,
    private onCatchUp: (pts: number) => void,
    private readonly mutedWall?: () => boolean,
  ) {}

  get bufferedBytes(): number { return this.bytes; }

  /** A real source restart may replace the anchor during decoder recovery. */
  get wallClock(): number | undefined {
    if (this.anchor !== undefined && !this.waitForKeyframe && this.mutedWall?.()) return this.mediaNow();
  }

  /** Retain the original timeline while the server is demonstrably ahead.
   * Only incoming video PTS may move the clock. An empty playlist or a real
   * pause cannot renew the probe by the mere passage of time. */
  noteLiveBacklog(seconds: number) {
    if (this.anchor === undefined || !this.mutedWall?.() || !Number.isFinite(seconds) || seconds <= 0) return;
    const now = performance.now() / 1000;
    // This notification can precede demux of the first late segment. The
    // next refresh cannot happen until the advertised batch has been read.
    this.backlogUntil = now + WALL_RECOVERY_WINDOW + Math.min(seconds, WALL_RECOVERY_WINDOW);
    if (this.referenceAnchor !== undefined && this.referenceAnchor > this.anchor) {
      this.priorClock = { anchor: this.referenceAnchor, backlog: true,
        recovered: this.priorClock?.recovered ?? 0,
        until: Math.max(this.priorClock?.until ?? 0, this.backlogUntil) };
    }
  }

  /** Avoid polling a live manifest several times per segment on a full wall.
   * Reserve at least 800 ms for a retry, transfer and decode. Never defer a
   * known segment or the evidence needed to recover after a stall. */
  get playlistDelayMs(): number {
    if (!this.mutedWall?.() || this.anchor === undefined || this.priorClock || this.waitForKeyframe) return 0;
    const tail = this.video.at(-1)?.pts;
    if (tail === undefined) return 0;
    const delay = Math.floor((tail - this.mediaNow() - .8) * 1000);
    return delay >= 50 ? Math.min(delay, 750) : 0;
  }

  /** An isolated decoded reference may be the only fresh picture available.
   * Bound its age against the packet clock, independent of display drift. */
  canShowTrimmedFrame(pts: number): boolean {
    const now = performance.now();
    return now - this.lastTrim < WALL_PACKET_LAG * 1000 && this.mediaNow(now) - pts < WALL_PACKET_LAG;
  }

  /** Called only for a muted wall, where the paced queue carries video alone. */
  hasVideoThrough(pts: number): boolean {
    if (this.anchor === undefined || this.waitForKeyframe || this.mediaNow() < pts) return false;
    return (this.lastSentPTS ?? -Infinity) >= pts || this.video.some(packet => packet.pts >= pts);
  }

  /** A replacement decoder may first return an IDR sent ahead of display time. */
  isEarlyStart(pts: number): boolean {
    if (this.anchor === undefined || this.waitForKeyframe) return false;
    const lead = pts - this.mediaNow();
    return lead > .008 && lead <= DECODE_AHEAD;
  }

  /** A late display may recover only up to data that is already decoded. */
  playbackFloor(tailPTS: number): number | undefined {
    if (this.anchor === undefined || this.waitForKeyframe) return;
    return Math.min(this.mediaNow(), tailPTS - DECODE_AHEAD);
  }

  get hasLookahead(): boolean {
    if (this.anchor === undefined) return false;
    const tail = Math.max(this.video.at(-1)?.pts ?? -Infinity, this.audio.at(-1)?.pts ?? -Infinity);
    const now = performance.now() / 1000;
    // The normal throttle can block the very segment that would prove the
    // old clock is still valid. Only extend the compressed queue, never decode ahead.
    const recovering = this.priorClock && now <= this.priorClock.until && this.mutedWall?.();
    return tail - (now + this.anchor) > (recovering ? WALL_RECOVERY_WINDOW : FETCH_AHEAD);
  }

  private mediaNow(now = performance.now()) { return now / 1000 + (this.anchor ?? 0); }

  push(packet: MediaPacket) {
    const now = performance.now() / 1000;
    if (this.referenceAnchor !== undefined && !this.mutedWall?.()) this.referenceAnchor = undefined;
    if (this.waitForKeyframe) {
      if (packet.type !== 'VIDEO' || !packet.isKeyframe) return;
      this.waitForKeyframe = false;
      this.anchor = undefined;
    }
    const empty = !this.audio.length && !this.video.length;
    if (this.anchor === undefined || (empty && now - this.lastArrival > 1 && Math.abs(packet.pts - this.mediaNow()) > 1)) {
      // An expired segment can force a forward jump to a later IDR that
      // still trails the live clock. Only actual packets can confirm a return
      // to the original timeline. A timestamp restart must remain independent.
      const delta = packet.pts - (this.lastSentPTS ?? -Infinity);
      // A second late response must not replace a still recoverable clock
      // with the already delayed one. Bound the amount of speculative data.
      const probe = this.priorClock && now <= this.priorClock.until ? this.priorClock : undefined;
      // A skipped GOP may be ahead of the delayed clock but still behind the
      // original clock. Compare it with the reference on this same timeline.
      const candidate = probe?.anchor ?? this.referenceAnchor ?? this.anchor;
      const forward = delta > 0 && (delta <= .25 || (Number.isFinite(delta) && packet.isKeyframe));
      this.priorClock = candidate !== undefined && packet.type === 'VIDEO' &&
        this.mutedWall?.() && forward && packet.pts < now + candidate
        ? { anchor: candidate, until: Math.max(probe?.until ?? 0, this.backlogUntil, now + WALL_RECOVERY_WINDOW),
            recovered: 0, backlog: !!probe?.backlog || now <= this.backlogUntil } : undefined;
      this.anchor = packet.pts - now;
      if (this.priorClock) this.referenceAnchor ??= this.priorClock.anchor;
      else this.referenceAnchor = packet.type === 'VIDEO' && this.mutedWall?.() ? this.anchor : undefined;
      this.wallKeyDeadline = undefined;
    }
    if (this.priorClock) {
      if (now > this.priorClock.until || packet.type !== 'VIDEO' || !this.mutedWall?.()) {
        this.priorClock = undefined;
      } else if (packet.pts >= now + this.priorClock.anchor + DECODE_AHEAD) {
        this.anchor = this.priorClock.anchor;
        this.priorClock = undefined;
      } else if (this.priorClock.backlog && this.priorClock.anchor - this.anchor > WALL_RECOVERY_WINDOW - DECODE_AHEAD &&
          packet.pts >= this.mediaNow() + FETCH_AHEAD + DECODE_AHEAD) {
        // Two stalls can put the original time beyond the fetch limit. Move
        // one proven window at a time, retaining the normal decoder lead.
        this.anchor += FETCH_AHEAD;
        this.priorClock.recovered = 0;
        this.priorClock.until = Math.max(this.priorClock.until, now + WALL_RECOVERY_WINDOW);
      } else if (packet.isKeyframe) {
        // Renew only on measurable progress between GOPs. A camera resuming
        // at normal cadence after a real pause will not keep this probe alive.
        const recovered = packet.pts - this.mediaNow();
        if (recovered >= this.priorClock.recovered + DECODE_AHEAD && recovered <= WALL_RECOVERY_WINDOW) {
          this.priorClock.recovered = recovered;
          this.priorClock.until = Math.max(this.priorClock.until, now + WALL_RECOVERY_WINDOW);
        }
      }
    }
    this.lastArrival = now;
    (packet.type === 'VIDEO' ? this.video : this.audio).push(packet);
    this.bytes += packet.data.byteLength;
    if (this.bytes > MAX_BYTES || this.video.length + this.audio.length > MAX_PACKETS) {
      const index = this.lastKeyframeBefore(Infinity);
      if (index > 0) {
        this.skipTo(index);
        this.anchor = this.video[0].pts - now;
        this.wallKeyDeadline = undefined;
      }
      if (this.bytes > MAX_BYTES || this.video.length + this.audio.length > MAX_PACKETS) {
        this.onDrop(this.video.length);
        this.reset();
        this.waitForKeyframe = true;
        return;
      }
    }
    if (this.timer === undefined) this.drain();
  }

  private lastKeyframeBefore(pts: number): number {
    for (let i = this.video.length - 1; i >= 0; i--) {
      if (this.video[i].isKeyframe && this.video[i].pts <= pts) return i;
    }
    return -1;
  }

  private skipTo(index: number) {
    const pts = this.video[index].pts;
    for (const packet of this.video.splice(0, index)) this.bytes -= packet.data.byteLength;
    this.onDrop(index);
    while (this.audio.length && this.audio[0].pts < pts) this.bytes -= this.audio.shift()!.data.byteLength;
  }

  /** Stop feeding stale deltas while the decoder drains. Resume in decode
   * order at a recent IDR, including the following packets needed for B-frame
   * reordering. A healthy decoder then continues at source rate immediately. */
  private waitForWallKey(clock: number, trimming: boolean): boolean {
    const head = this.video[0];
    if (!head || this.catchingUp || !this.mutedWall?.()) {
      this.wallKeyDeadline = undefined;
      return false;
    }
    if (this.wallKeyDeadline === undefined) {
      const lag = trimming ? TimingPolicy.WALL_NEWEST_FRAME_MAX_AGE : WALL_PACKET_LAG;
      if (head.pts >= clock - lag) {
        // Clear the end of a congested GOP only when an IDR is already due for decode.
        if (!trimming || head.pts >= clock + TimingPolicy.LIVE_FORWARD_DEADBAND || !this.videoBusy()) return false;
        const next = this.lastKeyframeBefore(clock + DECODE_AHEAD);
        if (next > 0 && this.video[next].pts >= clock) this.skipTo(next);
        return false;
      }
      if (!this.videoBusy()) return false;
      this.wallKeyDeadline = clock + MAX_KEY_WAIT;
    }
    const index = this.lastKeyframeBefore(clock + DECODE_AHEAD);
    if (index >= 0 && this.video[index].pts >= clock - WALL_PACKET_LAG) {
      if (this.videoBusy()) return true;
      if (index > 0) this.skipTo(index);
    } else if (clock < this.wallKeyDeadline || this.videoBusy()) {
      return true;
    }
    // No nearby IDR in a long GOP: retain the ordinary preroll path.
    this.wallKeyDeadline = undefined;
    return false;
  }

  private drain() {
    this.timer = undefined;
    const now = performance.now();
    let clock = this.mediaNow(now);
    const head = this.video[0];
    if (head?.isKeyframe && this.referenceAnchor !== undefined && this.lastSentPTS !== undefined &&
        this.mutedWall?.() && this.lastSentPTS <= clock && head.pts - this.lastSentPTS > 1 && head.pts - clock > 1) {
      // After skipped HLS segments, a ready IDR can sit seconds in the
      // future on a delayed clock. Never cross playable intervening frames
      // or run ahead of the original clock. Keep the decode lead intact.
      const floor = Math.min(now / 1000 + this.referenceAnchor, head.pts - DECODE_AHEAD);
      if (floor > clock) {
        this.anchor = floor - now / 1000;
        clock = floor;
      }
    }
    const waiting = this.waitForWallKey(clock, now - this.lastTrim < WALL_PACKET_LAG * 1000);
    if (!waiting && this.video.length && this.video[0].pts < clock - 1) {
      const index = this.lastKeyframeBefore(clock);
      if (index > 0) this.skipTo(index);
      if (!this.catchingUp && !this.videoBusy()) {
        // A long GOP still needs decoding from its IDR. Drop its stale decoded
        // preroll, otherwise the live clock re-anchors several seconds behind.
        this.catchingUp = true;
        this.onCatchUp(clock);
        while (this.audio.length && this.audio[0].pts < clock) this.bytes -= this.audio.shift()!.data.byteLength;
      }
    } else if (!waiting) {
      this.catchingUp = false;
    }

    for (const track of [this.video, this.audio]) {
      // Bound each turn even after background throttling or a decoder stall.
      for (let n = 0; n < 12 && track.length && track[0].pts <= clock + DECODE_AHEAD; n++) {
        if (track === this.video) {
          if (waiting) break;
          const busy = this.videoBusy();
          if ((busy || now - this.lastTrim < WALL_TRIM_MS) && this.mutedWall?.() && disposableAVC(track[0])) {
            if (busy) this.lastTrim = now;
            this.bytes -= track.shift()!.data.byteLength;
            this.onDrop(1);
            continue;
          }
          if (busy) break;
        }
        const packet = track.shift()!;
        this.bytes -= packet.data.byteLength;
        this.lastSentPTS = Math.max(this.lastSentPTS ?? packet.pts, packet.pts);
        this.send(packet);
      }
    }

    if (this.video.length || this.audio.length) {
      const next = Math.min(this.video[0]?.pts ?? Infinity, this.audio[0]?.pts ?? Infinity);
      const delay = Math.min(100, Math.max(16, (next - clock - DECODE_AHEAD) * 1000));
      this.timer = setTimeout(() => this.drain(), delay);
    }
  }

  reset() {
    if (this.timer !== undefined) clearTimeout(this.timer);
    this.timer = undefined;
    this.audio = [];
    this.video = [];
    this.bytes = 0;
    this.anchor = undefined;
    this.referenceAnchor = undefined;
    this.backlogUntil = -Infinity;
    this.priorClock = undefined;
    this.waitForKeyframe = false;
    this.catchingUp = false;
    this.wallKeyDeadline = undefined;
    this.lastSentPTS = undefined;
    this.lastTrim = -Infinity;
  }
}
