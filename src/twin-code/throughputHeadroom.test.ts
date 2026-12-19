import { describe, expect, it } from "vitest";
import { computeHeadroom, cycleSamplesForRun, runPace } from "./throughputHeadroom";
import type { BottleSample } from "./types";

// Print times (ms after the first print) from Thomas's run of 18 Dec 2026:
// 33 labels about 0.41 s apart, one 3.26 s break before ...17U, inside an 85 s run.
const OFFSETS = [0, 532, 968, 1387, 1799, 2209, 2622, 3034, 3445, 3858, 4263, 4674, 5082, 5494, 5902, 6310, 6716, 9973, 10377, 10787, 11191, 11593, 11997, 12405, 12809, 13214, 13615, 14018, 14422, 14828, 15233, 15635, 16034];
const records = OFFSETS.map((ms, i) => ({ outcome: "printed", wallAt: 1_797_625_494_943 + ms, serial: `25X0531000${String(i).padStart(2, "0")}U` }));
const sample = (serial: string, cycleMs: number, wire: number) =>
  ({ serial, outcome: "printed", cycleMs, wireAMs: wire, wireBMs: wire } as unknown as BottleSample);

describe("run pace in the production report", () => {
  it("reports the rate the line actually ran at, not an average diluted by idle time", () => {
    const pace = runPace(records, 85_444);
    expect(pace.printed).toBe(33);
    expect(pace.medianIntervalMs).toBe(408);
    expect(pace.runningBpm).toBeGreaterThan(145);
    expect(pace.runningBpm).toBeLessThan(149);
    expect(pace.averageBpm).toBeCloseTo(23.2, 1);
  });
  it("names the longest gap and the code it ended on", () => {
    const pace = runPace(records, 85_444);
    expect(pace.longestGapMs).toBe(3257);
    expect(pace.longestGapSerial).toBe("25X053100017U");
  });
  it("gives no rate for a run with fewer than two prints", () => {
    expect(runPace(records.slice(0, 1), 10_000).runningBpm).toBeNaN();
  });
});

describe("printer cycle samples used for the throughput verdict", () => {
  it("ignores earlier runs and photocell-driven samples that carry no printer timing", () => {
    const earlier = [sample("OLD1", 650, 300), sample("OLD2", 620, 300)];
    const thisRun = records.map((r) => sample(r.serial, 410, 0));
    const picked = cycleSamplesForRun([...earlier, ...thisRun], records);
    expect(picked).toHaveLength(0);
    expect(computeHeadroom(picked, 147).verdict).toBe("no-data");
  });
  it("keeps this run's samples when they hold a real printer cycle time", () => {
    const run = [{ serial: "A" }, { serial: "B" }];
    const picked = cycleSamplesForRun([sample("OLD", 900, 400), sample("A", 100, 90), sample("B", 110, 95)], run);
    expect(picked.map((s) => s.serial)).toEqual(["A", "B"]);
  });
});
