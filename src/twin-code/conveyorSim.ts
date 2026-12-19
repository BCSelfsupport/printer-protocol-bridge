/**
 * Twin Code — Conveyor Simulation Engine.
 *
 * Models a photocell-triggered bonded twin printer station:
 *   - Bottles march along the conveyor at a configurable line speed.
 *   - When a bottle's centerline crosses the photocell beam, fires Print Go.
 *   - Print Go consumes one serial from the catalog (or logs a miss-print)
 *     and simulates the bonded ^FD send through both printers, capturing
 *     full T0–T4 timing into the existing profilerBus.
 *
 * Speed model (industrial, matches how the customer thinks):
 *   - Line speed in ft/min  ↔  mm/sec via 1 ft = 304.8 mm.
 *   - Pitch (mm) = distance between bottle centerlines.
 *   - bpm = (lineSpeed_mm_per_sec / pitch_mm) * 60.
 *   - Edit any one of {ftPerMin, pitchMm, bpm} → other two recompute.
 *
 * The simulator drives the SAME profilerBus + ledger that the real
 * Phase 1b/2 hot path will use. No throwaway code.
 */

import { profilerBus } from "./profilerBus";
import { catalog } from "./catalog";
import { faultGuard } from "./faultGuard";
import { twinPairStore } from "./twinPairStore";
import { autoCodeSerial } from "./autoCodeSerial";
import { interruptionLog } from "./interruptionLog";

/**
 * Pluggable per-bottle dispatcher. When set (e.g. via `setLiveDispatcher`),
 * `firePhotocell` awaits the real wire round-trip instead of synthesizing
 * `wireAMean` / `wireBMean`. Returns per-printer RTTs in ms.
 *
 * `null` = synthetic mode (default). Set to a function = LIVE mode.
 */
export type LiveDispatcher = (serial: string) => Promise<{
  ok: boolean;
  aMs?: number;
  bMs?: number;
  reason?: string;
  /** Per-side failure reasons (undefined when that side succeeded). */
  aReason?: string;
  bReason?: string;
}>;

export interface ConveyorConfig {
  /** Line speed in ft/min. */
  ftPerMin: number;
  /** Centerline-to-centerline pitch between bottles (mm). */
  pitchMm: number;
  /** Bottle diameter (mm) — visual + collision width. */
  bottleDiameterMm: number;
  /** Photocell beam x-position as fraction of conveyor length (0..1). */
  photocellPos: number;
  /** Mean simulated wire round-trip for printer A (ms). */
  wireAMean: number;
  /** Mean simulated wire round-trip for printer B (ms). */
  wireBMean: number;
  /** Jitter ratio (0..1). */
  jitter: number;
  /** Probability of a per-bottle firmware stall (0..1). */
  stallRate: number;
}

export const DEFAULT_CONVEYOR_CONFIG: ConveyorConfig = {
  // Realistic small-bottle line defaults: 60 ft/min × 152 mm pitch ≈ 120 BPM.
  // Previous defaults (250 ft/min × 80 mm = ~950 BPM) made dry-test runs
  // burn through 50 bottles in ~3 seconds, which felt broken to operators.
  ftPerMin: 60,
  pitchMm: 152,
  bottleDiameterMm: 60,
  photocellPos: 0.6,
  wireAMean: 8,
  wireBMean: 6,
  jitter: 0.25,
  stallRate: 0.01,
};

/** Common bottling-line presets surfaced in the Start Run dialog so operators
 *  can pace a no-product dry run at a realistic speed without hunting through
 *  the Debug panel. Values are conveyor (ftPerMin, pitchMm) → resulting BPM. */
export const LINE_SPEED_PRESETS: { label: string; ftPerMin: number; pitchMm: number; description: string }[] = [
  { label: "Slow (60 BPM)",   ftPerMin: 30,  pitchMm: 152, description: "Bench / hand-fed test, 1 per second" },
  { label: "Medium (120 BPM)", ftPerMin: 60,  pitchMm: 152, description: "Typical small-bottle line" },
  { label: "Fast (240 BPM)",  ftPerMin: 120, pitchMm: 152, description: "High-speed bottling" },
  { label: "Stress (480 BPM)", ftPerMin: 240, pitchMm: 152, description: "Push the printer pair to its envelope" },
];

export interface Bottle {
  id: number;
  /** Position along conveyor (mm from left edge). */
  xMm: number;
  /** State machine for visualization. */
  state: "pending" | "printing" | "printed" | "missed" | "stale";
  /** Serial stamped onto the bottle (null = miss-print). */
  serial: string | null;
  /** Skew between A/B ACKs in ms (visualization tint). */
  skewMs: number | null;
  /** Cycle time in ms. */
  cycleMs: number | null;
  /** True once photocell has fired for this bottle (one-shot). */
  triggered: boolean;
}

export interface ConveyorSnapshot {
  bottles: Bottle[];
  conveyorLengthMm: number;
  lineSpeedMmPerSec: number;
  bpm: number;
}

type Listener = (snapshot: ConveyorSnapshot) => void;

const FT_TO_MM = 304.8;

export function ftPerMinToMmPerSec(ftPerMin: number): number {
  return (ftPerMin * FT_TO_MM) / 60;
}
export function computeBpm(ftPerMin: number, pitchMm: number): number {
  if (pitchMm <= 0) return 0;
  return (ftPerMinToMmPerSec(ftPerMin) / pitchMm) * 60;
}
export function pitchFromBpm(ftPerMin: number, bpm: number): number {
  if (bpm <= 0) return 0;
  return (ftPerMinToMmPerSec(ftPerMin) * 60) / bpm;
}
export function ftPerMinFromBpm(pitchMm: number, bpm: number): number {
  return (bpm * pitchMm * 60) / (FT_TO_MM * 60);
}

function noise(jitter: number): number {
  const u1 = Math.random() || 1e-9;
  const u2 = Math.random();
  const z = Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2);
  return Math.max(0.1, 1 + z * jitter * 0.4);
}

class ConveyorSim {
  private config: ConveyorConfig = DEFAULT_CONVEYOR_CONFIG;
  /** Visible conveyor length in mm — derived from container width at render time. */
  private conveyorLengthMm = 1200;
  private bottles: Bottle[] = [];
  private nextBottleId = 0;
  private nextSpawnAtMm = 0;
  private rafId: number | null = null;
  private lastFrameMs = 0;
  private startedAtPerf = 0;
  private listeners = new Set<Listener>();
  private bottleCount = 0;
  /** Live dispatcher — when set, wire latencies are real; when null, synthesized. */
  private liveDispatcher: LiveDispatcher | null = null;
  /**
   * Optional pre-dispatch gate. Called once per photocell crossing BEFORE the
   * catalog is dispensed. Return `false` to let the bottle roll past silently
   * (no serial issued, no miss recorded, no ^MD sent to either printer). Used
   * by ProductionRun to enforce an exact target-count cut-off so the bonded
   * printers' hardware counters stay in lock-step at end-of-lot.
   *
   * Gate is expected to atomically check-and-account on each call (i.e. count
   * its own issued tokens internally), so the conveyor doesn't need to know
   * about the run's target.
   */
  private dispatchGate: (() => boolean) | null = null;

  /** Plug a real bonded-pair dispatcher (LIVE mode) or pass null to revert to synthetic. */
  setLiveDispatcher(fn: LiveDispatcher | null) {
    this.liveDispatcher = fn;
  }
  isLive(): boolean { return this.liveDispatcher !== null; }

  /** Install/clear the pre-dispatch gate (see field comment). */
  setDispatchGate(fn: (() => boolean) | null) {
    this.dispatchGate = fn;
  }

  configure(patch: Partial<ConveyorConfig>) {
    this.config = { ...this.config, ...patch };
  }
  getConfig(): ConveyorConfig { return this.config; }

  setConveyorLength(mm: number) {
    this.conveyorLengthMm = mm;
  }

  isRunning(): boolean { return this.rafId !== null; }

  start() {
    if (this.rafId !== null) return;
    this.lastFrameMs = performance.now();
    this.startedAtPerf = this.lastFrameMs;
    this.nextSpawnAtMm = 0; // first bottle enters immediately
    this.tick();
  }

  stop() {
    if (this.rafId !== null) {
      cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
  }

  reset() {
    this.stop();
    this.bottles = [];
    this.nextBottleId = 0;
    this.nextSpawnAtMm = 0;
    this.bottleCount = 0;
    this.notify();
  }

  /**
   * Zero the per-bottle counters WITHOUT stopping the sim or clearing in-flight
   * bottles. Called by `productionRun.start()` so the active run's first
   * bottle is #1 (not #299 from the prior shift's leftover counter), which
   * lines up with the "Resume from bottle #N" guidance.
   */
  resetBottleCounter() {
    this.nextBottleId = 0;
    this.bottleCount = 0;
    // Re-id any bottles already on the belt sequentially so the counter and
    // visible IDs agree. Pending bottles get fresh ids; printed/missed ones
    // are left alone (they're already in the ledger under their old id).
    for (const b of this.bottles) {
      if (b.state === "pending" || b.state === "printing") {
        b.id = this.nextBottleId++;
      }
    }
  }

  /** Manually fire the photocell — useful for one-shot debugging. */
  manualFire() {
    // Find the closest bottle to the photocell beam that hasn't triggered yet
    const beamMm = this.config.photocellPos * this.conveyorLengthMm;
    let target: Bottle | null = null;
    let bestDist = Infinity;
    for (const b of this.bottles) {
      if (b.triggered) continue;
      const d = Math.abs(b.xMm - beamMm);
      if (d < bestDist) { bestDist = d; target = b; }
    }
    if (target) this.firePhotocell(target);
  }

  subscribe(fn: Listener): () => void {
    this.listeners.add(fn);
    fn(this.snapshot());
    return () => this.listeners.delete(fn);
  }

  private tick = () => {
    const now = performance.now();
    const dtSec = Math.min(0.1, (now - this.lastFrameMs) / 1000);
    this.lastFrameMs = now;

    const speedMmPerSec = ftPerMinToMmPerSec(this.config.ftPerMin);
    const beamMm = this.config.photocellPos * this.conveyorLengthMm;

    // Advance bottles
    for (const b of this.bottles) {
      const prevX = b.xMm;
      b.xMm += speedMmPerSec * dtSec;
      // Photocell crossing detection (centerline)
      if (!b.triggered && prevX < beamMm && b.xMm >= beamMm) {
        this.firePhotocell(b);
      }
    }

    // Spawn new bottles with EXACT pitch spacing.
    // `nextSpawnAtMm` is the x-position where the next bottle should appear.
    // It is decremented by belt motion each frame; whenever it falls at or
    // below 0, we spawn a bottle at that exact position (preserving the
    // sub-frame residual) and add `pitch` for the next one. This keeps
    // centerline-to-centerline distance equal to `pitchMm` regardless of fps.
    const advanceMm = speedMmPerSec * dtSec;
    this.nextSpawnAtMm -= advanceMm;
    while (this.nextSpawnAtMm <= 0) {
      this.bottles.push({
        id: this.nextBottleId++,
        xMm: this.nextSpawnAtMm, // residual = how far past the entry the bottle should already be
        state: "pending",
        serial: null,
        skewMs: null,
        cycleMs: null,
        triggered: false,
      });
      this.nextSpawnAtMm += this.config.pitchMm;
      this.bottleCount++;
    }

    // Cull bottles past the right edge (with a small buffer for visualization)
    const cullX = this.conveyorLengthMm + 50;
    this.bottles = this.bottles.filter((b) => b.xMm < cullX);

    this.notify();
    this.rafId = requestAnimationFrame(this.tick);
  };

  /** Photocell triggers bonded Print Go. Times stages and pushes to profilerBus. */
  private firePhotocell(bottle: Bottle) {
    bottle.triggered = true;
    bottle.state = "printing";

    const c = this.config;
    const t0 = performance.now() - this.startedAtPerf;

    // Pre-dispatch gate (e.g. ProductionRun target-count cap). When the gate
    // denies, the bottle simply rolls past — no serial dispensed, no miss
    // recorded, no ^MD issued. This keeps A and B counters in lock-step at
    // end-of-lot regardless of conveyor stop-latency.
    if (this.dispatchGate && !this.dispatchGate()) {
      bottle.serial = null;
      bottle.state = "pending"; // visually unprinted, will be culled
      bottle.cycleMs = 0;
      bottle.skewMs = 0;
      return;
    }

    // Auto-Code Mode: serials are computed natively (no CSV catalog). The
    // host mirrors the printer's counter so the LID DataMatrix always encodes
    // the same string the SIDE prints natively this same cycle.
    const autoCodeMode = !!twinPairStore.getState().autoCodeMode;

    let serial: string | null;
    if (autoCodeMode) {
      const r = autoCodeSerial.next();
      serial = r ? r.serial : null;
    } else {
      // Catalog dispense
      serial = catalog.dispense();
    }
    if (serial === null) {
      // Miss-print: catalog exhausted (autoCode never reaches here unless
      // pair config is incomplete).
      bottle.serial = null;
      bottle.state = "missed";
      bottle.cycleMs = 0;
      bottle.skewMs = 0;
      catalog.recordMissed(bottle.id);

      profilerBus.push({
        serial: null,
        outcome: "missed",
        t0, t1: t0, t2a: t0, t2b: t0, t3a: t0, t3b: t0, t4: t0,
        ingressMs: 0, dispatchMs: 0, wireAMs: 0, wireBMs: 0, skewMs: 0, cycleMs: 0,
      });
      return;
    }

    // Stamp serial onto the bottle immediately for visual feedback.
    bottle.serial = serial;

    // ---- LIVE path: real bonded dispatch via oneToOne controller ----
    if (this.liveDispatcher) {
      const ingressMs = 0.5 * noise(c.jitter);
      const dispatchMs = 1.5 * noise(c.jitter);
      const t1 = t0 + ingressMs;
      const t2a = t1 + dispatchMs;
      const t2b = t1 + dispatchMs;
      const tWireStart = performance.now();

      this.liveDispatcher(serial).then((res) => {
        const tWireEnd = performance.now() - this.startedAtPerf;
        const wireAMs = res.aMs ?? (tWireEnd - t2a);
        const wireBMs = res.bMs ?? (tWireEnd - t2b);
        const t3a = t2a + wireAMs;
        const t3b = t2b + wireBMs;
        const t4 = Math.max(t3a, t3b);
        const cycleMs = t4 - t0;
        const skewMs = Math.abs(wireAMs - wireBMs);

        if (res.ok) {
          try {
            const split = interruptionLog.recordSplitTrigger({ source: "conveyor", serial, result: res });
            catalog.recordPrinted(serial, bottle.id, split ? { side: split.side as "A" | "B", triggerGapMs: split.triggerGapMs! } : null);
            bottle.state = "printed";
            bottle.cycleMs = cycleMs;
            bottle.skewMs = skewMs;
          } catch (err) {
            // Anti-duplicate guard fired — should be impossible since dispense()
            // is sequential, but never trust the network. Convert to a miss.
            console.error('[twin-live] duplicate-serial guard:', err);
            bottle.state = "missed";
            bottle.cycleMs = cycleMs;
            bottle.skewMs = skewMs;
            catalog.recordMissed(bottle.id, { serial, reason: "duplicate-serial" });
          }
        } else {
          bottle.state = "missed";
          bottle.cycleMs = cycleMs;
          bottle.skewMs = skewMs;
          const ev = interruptionLog.recordFailure({ source: "conveyor", serial, result: res, final: "missed" });
          catalog.recordMissed(bottle.id, { serial, reason: res.reason, side: ev.side });
        }

        // Wire the result through the fault guard — it may auto-pause the
        // conveyor when it detects JET STOP, disconnects, or sustained misses.
        faultGuard.observeDispatch({
          ok: res.ok,
          reason: res.reason,
          aReason: res.aReason,
          bReason: res.bReason,
          bottleIndex: bottle.id,
        });

        profilerBus.push({
          serial,
          outcome: res.ok ? "printed" : "missed",
          t0, t1, t2a, t2b, t3a, t3b, t4,
          ingressMs, dispatchMs, wireAMs, wireBMs, skewMs, cycleMs,
        });
      }).catch((err) => {
        // Silent fault — record as miss-print
        bottle.state = "missed";
        catalog.recordMissed(bottle.id, { serial, reason: "dispatch-error" });
        console.warn('[twin-live] dispatch error', err);
      });
      // Avoid blocking the next photocell — measurements arrive async via .then
      // (sim treats this exactly like the synthetic path's setTimeout settle).
      // Suppress the synthetic timing path below.
      // Mark so we don't double-time-stamp.
      // eslint-disable-next-line no-unused-expressions
      tWireStart;
      return;
    }

    // ---- SYNTHETIC path (default) ----
    const ingressMs = 0.5 * noise(c.jitter);
    const dispatchMs = 1.5 * noise(c.jitter);
    let wireAMs = c.wireAMean * noise(c.jitter);
    let wireBMs = c.wireBMean * noise(c.jitter);
    if (Math.random() < c.stallRate) {
      const stall = 50 + Math.random() * 100;
      if (Math.random() < 0.5) wireAMs += stall; else wireBMs += stall;
    }

    const t1 = t0 + ingressMs;
    const t2a = t1 + dispatchMs;
    const t2b = t1 + dispatchMs;
    const t3a = t2a + wireAMs;
    const t3b = t2b + wireBMs;
    const t4 = Math.max(t3a, t3b);

    const cycleMs = t4 - t0;
    const skewMs = Math.abs(t3a - t3b);
    const settleAfterMs = Math.min(cycleMs, 200); // cap visual delay

    setTimeout(() => {
      try {
        catalog.recordPrinted(serial, bottle.id);
        bottle.state = "printed";
        bottle.cycleMs = cycleMs;
        bottle.skewMs = skewMs;
      } catch (err) {
        console.error('[twin-sim] duplicate-serial guard:', err);
        bottle.state = "missed";
        catalog.recordMissed(bottle.id, { serial, reason: "duplicate-serial" });
      }
    }, settleAfterMs);

    profilerBus.push({
      serial,
      outcome: "printed",
      t0, t1, t2a, t2b, t3a, t3b, t4,
      ingressMs, dispatchMs, wireAMs, wireBMs, skewMs, cycleMs,
    });
  }

  private snapshot(): ConveyorSnapshot {
    return {
      bottles: this.bottles,
      conveyorLengthMm: this.conveyorLengthMm,
      lineSpeedMmPerSec: ftPerMinToMmPerSec(this.config.ftPerMin),
      bpm: computeBpm(this.config.ftPerMin, this.config.pitchMm),
    };
  }

  private notify() {
    const snap = this.snapshot();
    this.listeners.forEach((l) => l(snap));
  }
}

export const conveyorSim = new ConveyorSim();
