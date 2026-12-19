import { beforeEach, describe, expect, it } from "vitest";
import { classifyInterruption, csvFeedDisposition, describeInterruption, interruptionLog, splitTrigger } from "./interruptionLog";
import { catalog } from "./catalog";

// Thomas's bench test: trigger cable pulled from printer B. A prints, B never sees the photocell.
const cablePulledFromB = { ok: false, reason: "B:timeout-C", bReason: "timeout-C", aAcks: "RTC", bAcks: "R" };
const idleLine = { ok: false, reason: "A:timeout-C / B:partner-failed", aReason: "timeout-C", bReason: "partner-failed", aAcks: "R", bAcks: "R" };

describe("interruption classification", () => {
  it("names the printer that did not see the trigger", () => {
    expect(classifyInterruption(cablePulledFromB)).toEqual({ kind: "partial", side: "B" });
    expect(classifyInterruption({ ...cablePulledFromB, aAcks: "R", bAcks: "RT" })).toEqual({ kind: "partial", side: "A" });
  });
  it("treats no trigger on either printer as an idle line, not a printer fault", () => {
    expect(classifyInterruption(idleLine)).toEqual({ kind: "no-trigger", side: "both" });
  });
  it("attributes a jet stop to the printer that reported it", () => {
    expect(classifyInterruption({ ok: false, aReason: "partner-failed", bReason: "jet-stop", aAcks: "R", bAcks: "R" }))
      .toEqual({ kind: "fault", side: "B" });
  });
});

describe("CSV feed disposition (recovery rule unchanged)", () => {
  it("consumes a printed code, withdraws a partial one and reloads an untriggered one", () => {
    expect(csvFeedDisposition({ ok: true, aAcks: "RTC", bAcks: "RTC" })).toBe("printed");
    expect(csvFeedDisposition(cablePulledFromB)).toBe("missed");
    expect(csvFeedDisposition(idleLine)).toBe("reload");
  });
  it("keeps the code when Stop aborts the wait before any trigger", () => {
    expect(csvFeedDisposition({ ok: false, aReason: "stopped", bReason: "stopped", aAcks: "R", bAcks: "R" })).toBe("reload");
  });
  it("withdraws the code when Stop lands after one printer already triggered", () => {
    expect(csvFeedDisposition({ ok: false, aReason: "stopped", bReason: "stopped", aAcks: "RT", bAcks: "R" })).toBe("missed");
  });
});

describe("interruption log", () => {
  beforeEach(() => interruptionLog.clear());

  it("records an interruption the pair recovers from, with printer, code, times and reloads", () => {
    interruptionLog.recordFailure({ source: "csv-feed", serial: "07A286900001U", result: idleLine, now: 1000 });
    interruptionLog.recordFailure({ source: "csv-feed", serial: "07A286900001U", result: idleLine, now: 31000 });
    interruptionLog.resolve("07A286900001U", "recovered", 40000);
    const [ev, ...rest] = interruptionLog.getEvents();
    expect(rest).toHaveLength(0);
    expect(ev).toMatchObject({ serial: "07A286900001U", side: "both", kind: "no-trigger", attempts: 2, startedAt: 1000, endedAt: 40000, outcome: "recovered" });
  });

  it("records a partial print as missed against the affected printer and keeps the code", () => {
    const ev = interruptionLog.recordFailure({ source: "csv-feed", serial: "07A286900002U", result: cablePulledFromB, final: "missed", now: 5000 });
    expect(ev).toMatchObject({ serial: "07A286900002U", side: "B", outcome: "missed", endedAt: 5000 });
    expect(describeInterruption(ev)).toContain("code: 07A286900002U");
    expect(describeInterruption(ev)).toContain("printer: B");
  });

  it("a clean print with no open interruption logs nothing", () => {
    expect(interruptionLog.resolve("07A286900003U", "recovered")).toBeNull();
    expect(interruptionLog.getEvents()).toHaveLength(0);
  });

  it("returns only the events that started inside a run", () => {
    interruptionLog.recordFailure({ source: "conveyor", serial: "A", result: cablePulledFromB, final: "missed", now: 100 });
    interruptionLog.recordFailure({ source: "conveyor", serial: "B", result: cablePulledFromB, final: "missed", now: 900 });
    expect(interruptionLog.between(500, 1000).map((e) => e.serial)).toEqual(["B"]);
  });
});

describe("missed ledger records", () => {
  it("retain the serial, reason and affected printer", () => {
    const before = catalog.getRecords().length;
    catalog.recordMissed(7, { serial: "07A286900002U", reason: "B:timeout-C", side: "B" });
    expect(catalog.getRecords()[before]).toMatchObject({ outcome: "missed", serial: "07A286900002U", reason: "B:timeout-C", side: "B", bottleIndex: 7 });
  });
});

// Thomas's run of 18 Dec: trigger cable off one printer for about 2.85 s, then
// reconnected. Both printers finished, so the pair counted as a clean print.
describe("split triggers on a pair that printed", () => {
  beforeEach(() => interruptionLog.clear());
  const printed = { ok: true, aAcks: "RTC", bAcks: "RTC" };

  it("flags the late printer when triggers are more than 0.25 s apart", () => {
    expect(splitTrigger({ ...printed, aTriggerAt: 1000, bTriggerAt: 3850 })).toEqual({ lateSide: "B", gapMs: 2850 });
    expect(splitTrigger({ ...printed, aTriggerAt: 1251, bTriggerAt: 1000 })).toEqual({ lateSide: "A", gapMs: 251 });
  });
  it("does not flag triggers 0.25 s apart or closer, a failed pair, or unknown trigger times", () => {
    expect(splitTrigger({ ...printed, aTriggerAt: 1000, bTriggerAt: 1250 })).toBeNull();
    expect(splitTrigger({ ...printed, aTriggerAt: 1000, bTriggerAt: 1004 })).toBeNull();
    expect(splitTrigger({ ...cablePulledFromB, aTriggerAt: 1000, bTriggerAt: 5000 })).toBeNull();
    expect(splitTrigger({ ...printed, aTriggerAt: 1000 })).toBeNull();
  });
  it("lists it in the report with the code, late printer and delay, without changing recovery", () => {
    const res = { ...printed, aTriggerAt: 1000, bTriggerAt: 3850 };
    expect(csvFeedDisposition(res)).toBe("printed");
    const ev = interruptionLog.recordSplitTrigger({ source: "csv-feed", serial: "25X053100017U", result: res, now: 10000 })!;
    expect(ev).toMatchObject({ kind: "split-trigger", side: "B", outcome: "printed-split", triggerGapMs: 2850, startedAt: 7150, endedAt: 10000 });
    const line = describeInterruption(ev);
    expect(line).toContain("code: 25X053100017U");
    expect(line).toContain("printer: B");
    expect(line).toContain("B triggered 2.85s after A");
    expect(line).toContain("hold affected items for inspection");
    expect(interruptionLog.recordSplitTrigger({ source: "csv-feed", serial: "X", result: { ...printed, aTriggerAt: 1, bTriggerAt: 5 } })).toBeNull();
  });
});
