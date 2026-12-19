/**
 * Twin Code — interruption log.
 *
 * Records every dispatch that did not complete cleanly on both printers:
 * which printer was affected, which code was loaded, when it started, why,
 * and how it ended (pair printed after a reload, code withdrawn as missed,
 * or line stopped). Reporting only — this module never decides recovery.
 */

export type InterruptionKind = "no-trigger" | "partial" | "fault" | "split-trigger";
export type InterruptionSide = "A" | "B" | "both" | "unknown";
export type InterruptionOutcome = "open" | "recovered" | "missed" | "stopped" | "printed-split";
export type InterruptionSource = "csv-feed" | "conveyor" | "bench";

/** Subset of TwinDispatchResult the log needs. */
export interface DispatchLike {
  ok: boolean;
  reason?: string;
  aReason?: string;
  bReason?: string;
  aAcks?: string;
  bAcks?: string;
  /** performance.now() ms when each printer reported its trigger (T). */
  aTriggerAt?: number;
  bTriggerAt?: number;
}

export interface InterruptionEvent {
  id: number;
  source: InterruptionSource;
  /** Code loaded in the printers when the interruption happened. */
  serial: string | null;
  kind: InterruptionKind;
  /** Printer the interruption is attributed to. */
  side: InterruptionSide;
  /** Raw combined failure reason from the dispatcher. */
  reason: string;
  aReason?: string;
  bReason?: string;
  /** Printer replies seen per side (R = ready, T = trigger, C = complete). */
  aAcks?: string;
  bAcks?: string;
  /** Wall-clock epoch ms of the first failed attempt. */
  startedAt: number;
  /** Wall-clock epoch ms when it ended; null while still open. */
  endedAt: number | null;
  /** Number of failed attempts with this code (1 = no reload yet). */
  attempts: number;
  outcome: InterruptionOutcome;
  /** Split-trigger events only: time between the two printers' triggers. */
  triggerGapMs?: number;
}

/**
 * A pair whose two printers saw the photocell further apart than this did not
 * print as one event: the late mark may be on a different item.
 */
export const SPLIT_TRIGGER_MS = 250;

/**
 * For a pair that completed on both printers: which printer triggered late and
 * by how much, when the gap exceeds SPLIT_TRIGGER_MS. Null when the triggers
 * were together or either trigger time is unknown.
 */
export function splitTrigger(res: DispatchLike): { lateSide: "A" | "B"; gapMs: number } | null {
  if (!res.ok || res.aTriggerAt == null || res.bTriggerAt == null) return null;
  const gapMs = Math.abs(res.aTriggerAt - res.bTriggerAt);
  if (gapMs <= SPLIT_TRIGGER_MS) return null;
  return { lateSide: res.aTriggerAt > res.bTriggerAt ? "A" : "B", gapMs: Math.round(gapMs) };
}

/** Reasons that are a consequence of the other side / a stop, not a cause. */
const SECONDARY = /^(partner-failed|stopped|detached)$/;
const sawTrigger = (acks?: string) => /T/.test(acks ?? "");

export function classifyInterruption(res: DispatchLike): { kind: InterruptionKind; side: InterruptionSide } {
  const tA = sawTrigger(res.aAcks);
  const tB = sawTrigger(res.bAcks);
  // One printer saw the photocell and the other did not: the printer without
  // a trigger is the affected one. Needs replies from both sides to judge.
  if (res.aAcks != null && res.bAcks != null && tA !== tB) {
    return { kind: "partial", side: tA ? "B" : "A" };
  }
  const realA = !!res.aReason && !SECONDARY.test(res.aReason);
  const realB = !!res.bReason && !SECONDARY.test(res.bReason);
  const waiting = (r?: string) => !r || SECONDARY.test(r) || r === "timeout-C" || r === "no-photocell";
  if (!tA && !tB && (realA || realB) && waiting(res.aReason) && waiting(res.bReason)) {
    return { kind: "no-trigger", side: "both" };
  }
  return { kind: "fault", side: realA && realB ? "both" : realA ? "A" : realB ? "B" : "unknown" };
}

/**
 * What the CSV photocell feed does with a dispatch result. Unchanged rule:
 * printed → consume; a trigger seen without a clean finish → withdraw the
 * code as missed (never print it twice); no trigger at all → load it again.
 */
export function csvFeedDisposition(res: DispatchLike): "printed" | "missed" | "reload" {
  if (res.ok) return "printed";
  return sawTrigger(res.aAcks) || sawTrigger(res.bAcks) ? "missed" : "reload";
}

const STORAGE_KEY = "twincode.interruptions.v1";
const LIMIT = 1000;

class InterruptionLog {
  private events: InterruptionEvent[] = [];
  private seq = 1;

  constructor() {
    try {
      const raw = typeof localStorage === "undefined" ? null : localStorage.getItem(STORAGE_KEY);
      const saved = raw ? (JSON.parse(raw) as InterruptionEvent[]) : [];
      if (Array.isArray(saved)) {
        this.events = saved;
        this.seq = saved.reduce((m, e) => Math.max(m, e.id), 0) + 1;
      }
    } catch { /* ignore */ }
  }

  /**
   * Record a failed attempt. Repeated failures of the same code from the same
   * source extend the open event instead of creating a new one. Pass
   * `final: "missed"` when the code is being withdrawn.
   */
  recordFailure(input: {
    source: InterruptionSource;
    serial: string | null;
    result: DispatchLike;
    final?: "missed" | null;
    now?: number;
  }): InterruptionEvent {
    const now = input.now ?? Date.now();
    const { kind, side } = classifyInterruption(input.result);
    const patch = {
      kind,
      side,
      reason: input.result.reason ?? "unknown",
      aReason: input.result.aReason,
      bReason: input.result.bReason,
      aAcks: input.result.aAcks,
      bAcks: input.result.bAcks,
    };
    let ev = input.serial != null
      ? this.events.find((e) => e.outcome === "open" && e.source === input.source && e.serial === input.serial)
      : undefined;
    if (ev) {
      Object.assign(ev, patch);
      ev.attempts += 1;
    } else {
      ev = { id: this.seq++, source: input.source, serial: input.serial, ...patch, startedAt: now, endedAt: null, attempts: 1, outcome: "open" };
      this.events.push(ev);
      if (this.events.length > LIMIT) this.events.splice(0, this.events.length - LIMIT);
    }
    if (input.final) { ev.outcome = input.final; ev.endedAt = now; }
    this.persist();
    return ev;
  }

  /**
   * Record a pair that printed on both printers but with split triggers.
   * Reporting only: the code stays consumed as printed. Returns null when the
   * triggers were together.
   */
  recordSplitTrigger(input: { source: InterruptionSource; serial: string | null; result: DispatchLike; now?: number }): InterruptionEvent | null {
    const split = splitTrigger(input.result);
    if (!split) return null;
    const now = input.now ?? Date.now();
    const ev: InterruptionEvent = {
      id: this.seq++, source: input.source, serial: input.serial,
      kind: "split-trigger", side: split.lateSide,
      reason: `${split.lateSide} triggered ${(split.gapMs / 1000).toFixed(2)}s after ${split.lateSide === "A" ? "B" : "A"}`,
      aAcks: input.result.aAcks, bAcks: input.result.bAcks,
      startedAt: now - split.gapMs, endedAt: now, attempts: 1,
      outcome: "printed-split", triggerGapMs: split.gapMs,
    };
    this.events.push(ev);
    if (this.events.length > LIMIT) this.events.splice(0, this.events.length - LIMIT);
    this.persist();
    return ev;
  }

  /** Close the open event for this code, if any. Returns it when one was closed. */
  resolve(serial: string, outcome: "recovered" | "stopped", now = Date.now()): InterruptionEvent | null {
    const ev = this.events.find((e) => e.outcome === "open" && e.serial === serial);
    if (!ev) return null;
    ev.outcome = outcome;
    ev.endedAt = now;
    this.persist();
    return ev;
  }

  /** Events that started inside [fromMs, toMs]. Returns copies. */
  between(fromMs: number, toMs: number): InterruptionEvent[] {
    return this.events.filter((e) => e.startedAt >= fromMs && e.startedAt <= toMs).map((e) => ({ ...e }));
  }

  getEvents(): InterruptionEvent[] { return this.events.map((e) => ({ ...e })); }

  clear() { this.events = []; this.persist(); }

  private persist() {
    try {
      if (typeof localStorage !== "undefined") localStorage.setItem(STORAGE_KEY, JSON.stringify(this.events));
    } catch { /* ignore */ }
  }
}

export const interruptionLog = new InterruptionLog();

const KIND_LABEL: Record<InterruptionKind, string> = {
  "no-trigger": "no trigger on either printer (line idle or trigger lost)",
  partial: "trigger seen on one printer only",
  fault: "printer or link fault",
  "split-trigger": "printers triggered at different times (late printer shown)",
};
const OUTCOME_LABEL: Record<InterruptionOutcome, string> = {
  open: "unresolved when the report was made",
  recovered: "pair printed after reload",
  missed: "code withdrawn as missed - hold affected item for inspection",
  stopped: "line stopped before printing - code kept for next start",
  "printed-split": "printed, triggers split - late mark may be on a different item, hold affected items for inspection",
};
const SIDE_LABEL: Record<InterruptionSide, string> = { A: "A", B: "B", both: "A and B", unknown: "not identified" };

/** One human-readable line per event, for the run report. */
export function describeInterruption(e: InterruptionEvent): string {
  const end = e.endedAt != null ? new Date(e.endedAt).toISOString() : "open";
  const dur = e.endedAt != null ? `${((e.endedAt - e.startedAt) / 1000).toFixed(1)}s` : "n/a";
  return [
    `${new Date(e.startedAt).toISOString()} to ${end} (${dur})`,
    `printer: ${SIDE_LABEL[e.side]}`,
    `code: ${e.serial ?? "n/a"}`,
    `cause: ${KIND_LABEL[e.kind]}`,
    `detail: ${e.reason}`,
    `replies A=${e.aAcks || "-"} B=${e.bAcks || "-"}`,
    `attempts: ${e.attempts}`,
    `result: ${OUTCOME_LABEL[e.outcome]}`,
  ].join(" | ");
}
