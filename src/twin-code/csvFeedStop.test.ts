import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/printerTransport", () => ({ printerTransport: { sendCommand: vi.fn(async () => ({ success: true, response: "" })) } }));
vi.mock("./cloudLedger", () => ({ cloudLedger: { claimSerial: async () => ({ ok: true }), recordMiss: async () => {} } }));

import { twinDispatcher } from "./twinDispatcher";
import { catalog } from "./catalog";
import { interruptionLog } from "./interruptionLog";

type Result = { ok: boolean; reason?: string; acks?: string; sawT?: boolean; rttMs?: number; tT?: number };

/** Stand-in for one printer's 1-1 session: holds the loaded code until told how it ended. */
function fakePrinter() {
  let pending: { acks: string; tT?: number; resolve: (r: Result) => void } | null = null;
  const p = {
    printerId: 1,
    loaded: [] as string[],
    exit: vi.fn(async () => { p.abortInFlight("detached"); }),
    enter: vi.fn(async () => ({ ok: true })),
    sendMD: (cmd: string) => { p.loaded.push(cmd); return new Promise<Result>((resolve) => { pending = { acks: "R", resolve }; }); },
    abortInFlight: (reason = "partner-failed") => {
      if (!pending) return 0;
      const cur = pending; pending = null;
      cur.resolve({ ok: false, reason, acks: cur.acks, sawT: cur.acks.includes("T") });
      return 1;
    },
    trigger: (at = 1000) => { if (pending) { pending.acks += "T"; pending.tT = at; } },
    complete: () => { const cur = pending!; pending = null; cur.resolve({ ok: true, rttMs: 5, acks: cur.acks + "C", sawT: cur.acks.includes("T"), tT: cur.tT }); },
    isLoaded: () => !!pending,
  };
  return p;
}

const flush = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); };
const CODES = ["07A286900001U", "07A286900002U", "07A286900003U"];

describe("CSV production feed: stop handling", () => {
  let a: ReturnType<typeof fakePrinter>;
  let b: ReturnType<typeof fakePrinter>;
  const d = twinDispatcher as unknown as { a: unknown; b: unknown; needsResync: boolean };

  beforeEach(async () => {
    twinDispatcher.stopPhotocellMirror();
    await twinDispatcher.whenCsvFeedSettled();
    a = fakePrinter(); b = fakePrinter();
    d.a = a; d.b = b; d.needsResync = false;
    catalog.load(CODES);
    catalog.reset();
    interruptionLog.clear();
    twinDispatcher.startPhotocellMirror({ autoCode: false });
    await flush();
  });

  it("Stop with a code loaded and no bottle: code is kept, nothing is recorded, printers are cleared", async () => {
    expect(a.isLoaded() && b.isLoaded()).toBe(true);
    twinDispatcher.stopPhotocellMirror();
    await twinDispatcher.whenCsvFeedSettled();
    expect(a.isLoaded() || b.isLoaded()).toBe(false);
    expect(catalog.peek()).toBe(CODES[0]);
    expect(catalog.getRecords()).toHaveLength(0);
    expect(a.exit).toHaveBeenCalled(); expect(a.enter).toHaveBeenCalled();
    expect(b.exit).toHaveBeenCalled(); expect(b.enter).toHaveBeenCalled();
    expect(a.loaded).toHaveLength(1); // nothing loaded after Stop
  });

  it("a completed pair is consumed once and the next code is loaded", async () => {
    a.trigger(); b.trigger(); a.complete(); b.complete();
    await flush();
    expect(catalog.getRecords()).toMatchObject([{ outcome: "printed", serial: CODES[0] }]);
    expect(catalog.peek()).toBe(CODES[1]);
    expect(a.loaded[1]).toContain(CODES[1]);
    expect(interruptionLog.getEvents()).toHaveLength(0);
  });

  it("Stop after only one printer triggered: code is withdrawn as missed with its serial and the affected printer", async () => {
    a.trigger();
    twinDispatcher.stopPhotocellMirror();
    await twinDispatcher.whenCsvFeedSettled();
    expect(catalog.getRecords()).toMatchObject([{ outcome: "missed", serial: CODES[0], side: "B" }]);
    expect(catalog.peek()).toBe(CODES[1]); // never issued again
    expect(interruptionLog.getEvents()).toMatchObject([{ serial: CODES[0], side: "B", kind: "partial", outcome: "missed" }]);
    expect(a.loaded).toHaveLength(1);
  });

  it("a pair whose second printer triggers late is still consumed once, but flagged with the late printer and delay", async () => {
    a.trigger(1000); a.complete();
    await flush();
    expect(catalog.getRecords()).toHaveLength(0); // still waiting for B
    b.trigger(3850); b.complete();
    await flush();
    expect(catalog.getRecords()).toMatchObject([{ outcome: "printed", serial: CODES[0], flag: "split-trigger", side: "B", triggerGapMs: 2850 }]);
    expect(catalog.peek()).toBe(CODES[1]);
    expect(interruptionLog.getEvents()).toMatchObject([{ serial: CODES[0], kind: "split-trigger", side: "B", outcome: "printed-split" }]);
    // the next pair, triggered together, is clean
    a.trigger(5000); b.trigger(5003); a.complete(); b.complete();
    await flush();
    expect(catalog.getRecords()[1]).toMatchObject({ outcome: "printed", serial: CODES[1] });
    expect(catalog.getRecords()[1].flag).toBeUndefined();
    expect(interruptionLog.getEvents()).toHaveLength(1);
  });
});
