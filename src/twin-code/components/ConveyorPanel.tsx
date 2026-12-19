import { useEffect, useRef, useState } from "react";
import { Upload, Play, Square, RotateCcw, Zap, FileSpreadsheet, Trash2, Radio, Loader2, Activity, AlertTriangle, Factory, FlaskConical } from "lucide-react";
import { PreflightDialog } from "./PreflightDialog";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { Slider } from "@/components/ui/slider";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import { toast } from "@/hooks/use-toast";
import { ConveyorView } from "./ConveyorView";
import { CsvColumnPickerDialog } from "./CsvColumnPickerDialog";
import { LedgerResumeBanner } from "./LedgerResumeBanner";
import { FaultRecoveryBanner } from "./FaultRecoveryBanner";
import { TwinMessagePreview } from "./TwinMessagePreview";
import { conveyorSim, computeBpm, pitchFromBpm, ftPerMinFromBpm, DEFAULT_CONVEYOR_CONFIG } from "../conveyorSim";
import { catalog } from "../catalog";
import { useCatalog } from "../useCatalog";
import { profilerBus } from "../profilerBus";
import { useTwinPair } from "../twinPairStore";
import { twinDispatcher } from "../twinDispatcher";
import { faultGuard } from "../faultGuard";
import { usePrinterStorage } from "@/hooks/usePrinterStorage";
import { useProductionMode } from "../printGoMode";
import { interruptionLog } from "../interruptionLog";

interface BenchCsvResult {
  requested: number;
  attempted: number;
  passed: number;
  failed: number;
  bpm: number;
  minCycleMs: number;
  maxCycleMs: number;
  meanCycleMs: number;
}

export function ConveyorPanel() {
  const catalogState = useCatalog();
  const pair = useTwinPair();
  const { printers } = usePrinterStorage();
  const fileRef = useRef<HTMLInputElement | null>(null);
  const [csvText, setCsvText] = useState<string | null>(null);
  const [pickerOpen, setPickerOpen] = useState(false);
  // `running` mirrors the conveyor sim's actual state, polled cheaply so the
  // Start/Stop button can never get stuck out of sync with the engine (e.g.
  // if start was cancelled by a confirm dialog or stopped from elsewhere).
  const [running, setRunning] = useState(() => conveyorSim.isRunning());
  useEffect(() => {
    const id = window.setInterval(() => {
      const r = conveyorSim.isRunning();
      setRunning((prev) => (prev === r ? prev : r));
    }, 200);
    return () => window.clearInterval(id);
  }, []);
  const [liveMode, setLiveMode] = useState(false);
  const [benchAutoTrigger, setBenchAutoTrigger] = useState(false);
  // Production mode is shared with the Hub's LineControlsBar via printGoMode store.
  const [productionMode, setProductionMode] = useProductionMode();
  const [liveBusy, setLiveBusy] = useState(false);
  const [preflightOpen, setPreflightOpen] = useState(false);
  const [benchBusy, setBenchBusy] = useState(false);
  const [benchCount, setBenchCount] = useState(50);
  const [benchResult, setBenchResult] = useState<BenchCsvResult | null>(null);
  const benchAbortRef = useRef(false);

  // Mirror the conveyor config locally for the controls (simple & responsive).
  const [cfg, setCfg] = useState(DEFAULT_CONVEYOR_CONFIG);
  const bpm = computeBpm(cfg.ftPerMin, cfg.pitchMm);

  const updateCfg = (patch: Partial<typeof cfg>) => {
    const next = { ...cfg, ...patch };
    setCfg(next);
    conveyorSim.configure(patch);
  };

  /** Edit one of {ftPerMin, pitch, bpm} → recompute the other two. */
  const setSpeed = (mode: "ft" | "pitch" | "bpm", value: number) => {
    if (mode === "ft") {
      updateCfg({ ftPerMin: value });
    } else if (mode === "pitch") {
      updateCfg({ pitchMm: value });
    } else {
      // bpm change → keep current pitch, recompute ftPerMin
      const newFt = ftPerMinFromBpm(cfg.pitchMm, value);
      updateCfg({ ftPerMin: newFt });
    }
  };

  const pairBound = !!(pair.a && pair.b);

  // The conveyor sim's photocell IS the print trigger source for TEST mode —
  // we forceTrigger so printers don't sit waiting for a Print Go that never
  // arrives. In PRODUCTION mode we deliberately omit forceTrigger: the real
  // photocell wired to the printer's input fires each print, and the
  // software simply pre-loads ^MD frames into the firmware buffer.
  useEffect(() => {
    if (!liveMode) return;
    conveyorSim.setLiveDispatcher((serial) =>
      twinDispatcher.dispatch(serial, { forceTrigger: !productionMode, autoCode: !!pair.autoCodeMode })
    );
  }, [liveMode, productionMode, pair.autoCodeMode]);

  // ---- LIVE bonded dispatch wiring ----
  // Hard ceiling on bind() duration. Without this, any single sub-step that
  // hangs (^MB confirm, ^SM verify retry, ^LF field check, etc.) leaves the
  // Live switch stuck on "Going live…" until the operator navigates away
  // (which unmounts ConveyorPanel and forces unbind via the cleanup effect).
  // 25s is well past any normal bind (~3-6s in practice) but short enough
  // that the operator gets actionable feedback instead of an infinite spinner.
  const LIVE_BIND_TIMEOUT_MS = 25_000;

  const enableLive = async () => {
    if (!pairBound) {
      toast({ title: 'Bind a twin pair first', variant: 'destructive' });
      return;
    }
    setLiveBusy(true);
    console.info('[LiveToggle] enableLive: starting bind', {
      a: pair.a?.ip, b: pair.b?.ip, autoCode: !!pair.autoCodeMode,
    });
    const t0 = performance.now();
    // Pull per-side dispatch config from the store (set in TwinPairBindDialog).
    // Falls back to dispatcher defaults (field 2, A=BD, B=TD, current message)
    // for legacy bindings that pre-date the config UI.
    const bindPromise = twinDispatcher.bind(pair, printers, {
      messageNameA: pair.a?.messageName,
      messageNameB: pair.b?.messageName,
      fieldA: pair.a?.fieldIndex,
      fieldB: pair.b?.fieldIndex,
      subcommandA: pair.a?.subcommand,
      subcommandB: pair.b?.subcommand,
      // Auto-create the LID/SIDE message if it isn't on the printer yet.
      // Per-side flag on the binding (default true for v3+ entries).
      autoCreateA: pair.a?.autoCreate ?? true,
      autoCreateB: pair.b?.autoCreate ?? true,
      autoCodeMode: !!pair.autoCodeMode,
      autoCodeOpts: pair.autoCodeOpts,
    });
    const timeoutPromise = new Promise<{ ok: false; error: string; timedOut: true }>((resolve) =>
      setTimeout(
        () => resolve({ ok: false, error: `Bind timed out after ${(LIVE_BIND_TIMEOUT_MS / 1000).toFixed(0)}s — see console for the last step reached`, timedOut: true }),
        LIVE_BIND_TIMEOUT_MS,
      ),
    );
    const res = await Promise.race([bindPromise, timeoutPromise]);
    const elapsed = Math.round(performance.now() - t0);
    setLiveBusy(false);
    if (!res.ok) {
      console.warn('[LiveToggle] bind failed', { elapsedMs: elapsed, error: res.error, timedOut: 'timedOut' in res });
      // On timeout the dispatcher state is unknown — force-unbind so a retry
      // starts from a clean slate (matches what navigating to message preview
      // used to do incidentally via the unmount effect).
      if ('timedOut' in res) {
        try { await twinDispatcher.unbind(); } catch (_) { /* best effort */ }
      }
      toast({ title: 'Could not enter LIVE mode', description: res.error, variant: 'destructive' });
      return;
    }
    console.info('[LiveToggle] bind ok', { elapsedMs: elapsed, seededA: res.seededA, seededB: res.seededB });
    conveyorSim.setLiveDispatcher((serial) => twinDispatcher.dispatch(serial, { forceTrigger: !productionMode, autoCode: !!pair.autoCodeMode }));
    setLiveMode(true);
    const seedNote = res.seededA || res.seededB
      ? ` · Seeded ${[res.seededA && 'LID', res.seededB && 'SIDE'].filter(Boolean).join(' & ')}`
      : '';
    toast({
      title: 'LIVE bonded mode active',
      description:
        `A: ${pair.a?.messageName ?? '(current msg)'} f${pair.a?.fieldIndex ?? '2'} ^${pair.a?.subcommand ?? 'BD'} · ` +
        `B: ${pair.b?.messageName ?? '(current msg)'} f${pair.b?.fieldIndex ?? '2'} ^${pair.b?.subcommand ?? 'TD'}` +
        seedNote,
    });
  };

  const disableLive = async () => {
    setLiveBusy(true);
    conveyorSim.setLiveDispatcher(null);
    await twinDispatcher.unbind();
    setLiveBusy(false);
    setLiveMode(false);
    toast({ title: 'Reverted to synthetic mode' });
  };

  // Dry-run was merged into Pre-flight (PreflightDialog) so operators have
  // a single gate before starting a run, with raw timing stats inside.

  const runBenchCsvTest = async () => {
    if (!liveMode) {
      toast({ title: 'Enter LIVE mode first', variant: 'destructive' });
      return;
    }
    const remaining = catalog.getRemaining();
    if (remaining <= 0) {
      toast({ title: 'Load a CSV catalog first', description: 'Bench test consumes real 13-character catalog codes.', variant: 'destructive' });
      return;
    }

    const requested = Math.max(1, Math.min(benchCount | 0, remaining));
    const intervalMs = Math.max(1, 60_000 / Math.max(1, bpm));
    const sessionStart = performance.now();
    const cycles: number[] = [];
    let passed = 0;
    let failed = 0;
    benchAbortRef.current = false;
    setBenchBusy(true);
    setBenchResult(null);
    profilerBus.startSession(`Twin bench ${requested} @ ${bpm.toFixed(0)} bpm`);

    try {
      for (let i = 0; i < requested; i++) {
        if (benchAbortRef.current) break;
        const cycleStart = performance.now();
        const serial = catalog.dispense();
        if (!serial) break;

        const t0 = cycleStart - sessionStart;
        const res = await twinDispatcher.dispatch(serial, { forceTrigger: true });
        const cycleMs = res.cycleMs ?? performance.now() - cycleStart;
        const aMs = res.aMs ?? cycleMs;
        const bMs = res.bMs ?? cycleMs;
        const skewMs = res.skewMs ?? Math.abs(aMs - bMs);
        const t1 = t0;
        const t2a = t0;
        const t2b = t0;
        const t3a = t2a + aMs;
        const t3b = t2b + bMs;
        const t4 = t0 + cycleMs;

        if (res.ok) {
          passed++;
          cycles.push(cycleMs);
          const split = interruptionLog.recordSplitTrigger({ source: 'bench', serial, result: res });
          catalog.recordPrinted(serial, i, split ? { side: split.side as 'A' | 'B', triggerGapMs: split.triggerGapMs! } : null);
        } else {
          failed++;
          const ev = interruptionLog.recordFailure({ source: 'bench', serial, result: res, final: 'missed' });
          catalog.recordMissed(i, { serial, reason: res.reason, side: ev.side });
        }

        profilerBus.push({
          serial,
          outcome: res.ok ? 'printed' : 'missed',
          t0, t1, t2a, t2b, t3a, t3b, t4,
          ingressMs: 0,
          dispatchMs: 0,
          wireAMs: aMs,
          wireBMs: bMs,
          skewMs,
          cycleMs,
        });

        const elapsed = performance.now() - cycleStart;
        if (i < requested - 1 && elapsed < intervalMs) {
          await new Promise((resDelay) => setTimeout(resDelay, intervalMs - elapsed));
        }
      }
    } finally {
      const attempted = passed + failed;
      const sum = cycles.reduce((acc, value) => acc + value, 0);
      const result: BenchCsvResult = {
        requested,
        attempted,
        passed,
        failed,
        bpm,
        minCycleMs: cycles.length ? Math.min(...cycles) : 0,
        maxCycleMs: cycles.length ? Math.max(...cycles) : 0,
        meanCycleMs: cycles.length ? sum / cycles.length : 0,
      };
      setBenchResult(result);
      setBenchBusy(false);
      toast({
        title: `Bench CSV test ${failed === 0 ? 'complete' : 'finished with misses'}`,
        description: `${passed}/${attempted} printed @ ${bpm.toFixed(0)} bpm · cycle min ${result.minCycleMs.toFixed(1)}ms / max ${result.maxCycleMs.toFixed(1)}ms`,
        variant: failed === 0 ? undefined : 'destructive',
      });
    }
  };

  // Tear down on unmount
  useEffect(() => {
    return () => {
      if (twinDispatcher.isBound()) {
        conveyorSim.setLiveDispatcher(null);
        twinDispatcher.unbind().catch(() => {});
      }
    };
  }, []);

  const handleStart = () => {
    if (catalogState.total === 0 && !confirm("No catalog loaded — every bottle will be a miss-print. Start anyway?")) return;
    // Production + CSV: the real photocell paces the line. Feed catalog codes
    // into both printers instead of running synthetic bottles (which would
    // compete for the same 1-1 buffers).
    if (liveMode && productionMode && !pair.autoCodeMode) {
      twinDispatcher.startPhotocellMirror({ autoCode: false });
    } else {
      conveyorSim.start();
    }
    setRunning(true);
  };
  const handleStop = () => {
    if (twinDispatcher.isCsvFeedRunning()) twinDispatcher.stopPhotocellMirror();
    conveyorSim.stop();
    setRunning(false);
  };
  const handleReset = () => {
    benchAbortRef.current = true;
    setBenchBusy(false);
    setBenchResult(null);
    conveyorSim.reset();
    catalog.reset();
    setRunning(false);
  };

  const handleFile = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const text = await file.text();
    setCsvText(text);
    setPickerOpen(true);
    e.target.value = "";
  };

  const handleConfirmCsv = (serials: string[]) => {
    const { matchesPersisted } = catalog.load(serials);
    setPickerOpen(false);
    setCsvText(null);
    if (matchesPersisted) {
      toast({
        title: 'Same catalog detected',
        description: 'Use the resume banner to pick up where the previous run left off.',
      });
    }
  };

  return (
    <section
      className="flex flex-col gap-3"
      style={{ minHeight: "calc(100vh - 180px)" }}
    >
      <LedgerResumeBanner />
      <FaultRecoveryBanner />
      <div className="flex flex-wrap items-center gap-2">
        <h2 className="text-sm font-semibold">Conveyor visualizer</h2>
        <span className="text-[11px] text-muted-foreground">
          {liveMode
            ? benchAutoTrigger
              ? 'LIVE bench — simulated BPM force-trips the photo eye so printers can fire into a beaker'
              : 'LIVE — real photocell trips drive prints; counts will increment as bottles pass'
            : 'Synthetic preview — animates bottles at the configured BPM (no hardware)'}
        </span>

        {/* LIVE mode toggle */}
        <div
          className={`ml-2 flex items-center gap-2 rounded-md border px-2 py-1 text-[11px] ${
            liveMode
              ? 'border-emerald-500/60 bg-emerald-500/10 text-emerald-500'
              : 'border-border bg-muted/40 text-muted-foreground'
          }`}
          title={pairBound ? 'Toggle real bonded dispatch via 1-1 mode' : 'Bind a twin pair to enable LIVE mode'}
        >
          {liveBusy ? (
            <Loader2 className="h-3.5 w-3.5 animate-spin" />
          ) : (
            <span
              className={`inline-block h-2.5 w-2.5 rounded-full ${
                liveMode
                  ? 'bg-emerald-500 shadow-[0_0_6px_2px_hsl(142_76%_45%/0.7)] animate-pulse'
                  : 'bg-muted-foreground/40'
              }`}
              aria-hidden
            />
          )}
          <span className="font-mono uppercase tracking-wider">LIVE</span>
          <Switch
            checked={liveMode}
            disabled={liveBusy || !pairBound || running}
            onCheckedChange={(v) => (v ? enableLive() : disableLive())}
          />
        </div>

        {/* Print Go source: Auto (software ^PT, for testing) vs Production
            (wait for the real photocell wired to the printer's input). */}
        <div
          className={`flex items-stretch overflow-hidden rounded-md border text-[11px] font-mono uppercase tracking-wider ${
            productionMode
              ? 'border-amber-500/60 bg-amber-500/10'
              : 'border-sky-500/50 bg-sky-500/10'
          }`}
          title={
            productionMode
              ? 'PRODUCTION — software pre-loads ^MD; the physical photocell wired to the printer triggers each print.'
              : 'AUTO (TEST) — software fires Print Go (^PT) immediately after both sides ACK ^MD. Use for bench tests with no real photocell.'
          }
        >
          <button
            type="button"
            onClick={() => setProductionMode(false)}
            disabled={running || liveBusy}
            className={`flex items-center gap-1 px-2 py-1 transition-colors ${
              !productionMode
                ? 'bg-sky-500/30 text-sky-700 dark:text-sky-300'
                : 'text-muted-foreground hover:bg-muted/50'
            } disabled:cursor-not-allowed disabled:opacity-60`}
          >
            <FlaskConical className="h-3.5 w-3.5" />
            Auto Print Go
          </button>
          <button
            type="button"
            onClick={() => setProductionMode(true)}
            disabled={running || liveBusy}
            className={`flex items-center gap-1 border-l px-2 py-1 transition-colors ${
              productionMode
                ? 'bg-amber-500/30 text-amber-700 dark:text-amber-300 border-amber-500/40'
                : 'text-muted-foreground hover:bg-muted/50 border-border'
            } disabled:cursor-not-allowed disabled:opacity-60`}
          >
            <Factory className="h-3.5 w-3.5" />
            Production
          </button>
        </div>

        {/* 1:1 mode active indicator — visual confirmation that ^MB succeeded on both printers */}
        {liveMode && (
          <div
            className="flex items-center gap-1.5 rounded-md border border-emerald-500/50 bg-emerald-500/10 px-2 py-1 text-[11px] font-mono uppercase tracking-wider text-emerald-600 dark:text-emerald-400"
            title="Both printers are in 1-to-1 print mode (^MB active). Photocell trips emit R/T/C acks per print."
          >
            <span className="relative flex h-2 w-2">
              <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-emerald-500 opacity-75" />
              <span className="relative inline-flex h-2 w-2 rounded-full bg-emerald-500" />
            </span>
            1:1 Mode
          </div>
        )}

        {liveMode && (
          <div
            className={`flex items-center gap-2 rounded-md border px-2 py-1 text-[11px] ${
              benchAutoTrigger
                ? 'border-primary/50 bg-primary/10 text-primary'
                : 'border-border bg-muted/40 text-muted-foreground'
            }`}
            title="Bench mode runs the conveyor BPM model against real printers and force-trips the photo eye after both sides accept each serial."
          >
            <Zap className="h-3.5 w-3.5" />
            <span className="font-mono uppercase tracking-wider">Bench trigger</span>
            <Switch
              checked={benchAutoTrigger}
              disabled={running}
              onCheckedChange={setBenchAutoTrigger}
            />
          </div>
        )}

        <Button
          size="sm"
          variant="outline"
          onClick={() => setPreflightOpen(true)}
          disabled={running || liveBusy || benchBusy}
          title="Pre-flight test — fires ghost cycles and reports timings + ready/not-ready verdict"
        >
          <Activity className="mr-1 h-4 w-4" />
          Pre-flight
        </Button>

        <div className="flex items-center gap-1 rounded-md border border-border bg-muted/30 px-2 py-1 text-[11px]">
          <span className="text-muted-foreground">Bench prints</span>
          <Input
            type="number"
            min={1}
            max={500}
            value={benchCount}
            disabled={benchBusy}
            onChange={(e) => setBenchCount(Number(e.target.value))}
            className="h-6 w-16 px-1.5 text-xs"
          />
          {benchBusy ? (
            <Button size="sm" variant="secondary" className="h-6 px-2 text-[11px]" onClick={() => { benchAbortRef.current = true; }}>
              <Square className="mr-1 h-3 w-3" /> Stop
            </Button>
          ) : (
            <Button
              size="sm"
              variant="outline"
              className="h-6 px-2 text-[11px]"
              onClick={runBenchCsvTest}
              disabled={!liveMode || running || liveBusy || catalogState.total === 0}
              title="Consume real CSV codes and auto-send Print Go at the configured BPM"
            >
              <Play className="mr-1 h-3 w-3" /> Run
            </Button>
          )}
        </div>

        {benchResult && (
          <div
            className={`rounded-md border px-2 py-1 text-[11px] font-mono ${
              benchResult.failed === 0
                ? 'border-primary/40 bg-primary/10 text-primary'
                : 'border-destructive/40 bg-destructive/10 text-destructive'
            }`}
            title={`Requested ${benchResult.requested} prints at ${benchResult.bpm.toFixed(0)} bpm`}
          >
            {benchResult.passed}/{benchResult.attempted} · min {benchResult.minCycleMs.toFixed(1)}ms · max {benchResult.maxCycleMs.toFixed(1)}ms · avg {benchResult.meanCycleMs.toFixed(1)}ms
          </div>
        )}

        <div className="ml-auto flex flex-wrap items-center gap-2">
          <input
            ref={fileRef}
            type="file"
            accept=".csv,text/csv"
            className="hidden"
            onChange={handleFile}
          />
          <Button size="sm" variant="outline" onClick={() => fileRef.current?.click()}>
            <Upload className="mr-1 h-4 w-4" /> Load CSV catalog
          </Button>
          {!running ? (
            <Button
              size="sm"
              onClick={handleStart}
              disabled={liveMode && !benchAutoTrigger && !productionMode}
              title={
                liveMode && !benchAutoTrigger && !productionMode
                  ? 'Turn on Bench trigger (or switch to Production mode) to pace real printer dispatches.'
                  : productionMode
                    ? 'Start the run — printers wait for the real photocell signal to fire each print.'
                    : 'Start the on-screen bottle animation (synthetic photocell trips at the configured BPM)'
              }
            >
              <Play className="mr-1 h-4 w-4" /> {liveMode ? (productionMode ? 'Start production run' : 'Start bench run') : 'Start sim'}
            </Button>
          ) : (
            <Button
              size="sm"
              variant="secondary"
              onClick={handleStop}
              title="Stop the on-screen bottle animation"
            >
              <Square className="mr-1 h-4 w-4" /> Stop sim
            </Button>
          )}
          <Button
            size="sm"
            variant="outline"
            onClick={() => conveyorSim.manualFire()}
            disabled={!running}
            title="Manually fire the photocell once (sim only)"
          >
            <Zap className="mr-1 h-4 w-4" /> Fire photocell
          </Button>
          <Button
            size="sm"
            variant="outline"
            onClick={() => {
              faultGuard.trip({
                code: "jet-stop",
                side: "A",
                message: "Synthetic JET STOP — injected to test the recovery flow.",
                at: Date.now(),
                lastBottleIndex: null,
                recentReasons: ["test:injected"],
              });
              toast({ title: "Test fault injected", description: "Use the resume banner to recover." });
            }}
            title="Simulate a printer fault to test the recovery banner without hardware"
          >
            <AlertTriangle className="mr-1 h-4 w-4" /> Test fault
          </Button>
          <Button size="sm" variant="outline" onClick={handleReset}>
            <RotateCcw className="mr-1 h-4 w-4" /> Reset
          </Button>
        </div>
      </div>

      {/* Catalog + counters */}
      <div className="grid grid-cols-2 gap-2 md:grid-cols-4">
        <Counter
          icon={<FileSpreadsheet className="h-4 w-4 text-muted-foreground" />}
          label="Catalog total"
          value={catalogState.total}
        />
        <Counter
          label="Remaining"
          value={catalogState.total - catalogState.nextIndex}
          tone={catalogState.total - catalogState.nextIndex === 0 && catalogState.total > 0 ? "warn" : "default"}
        />
        <Counter
          label="Printed"
          value={catalogState.consumedCount - catalogState.missCount}
          tone="ok"
        />
        <Counter
          label="Miss-prints"
          value={catalogState.missCount}
          tone={catalogState.missCount > 0 ? "bad" : "default"}
          extra={
            catalogState.missCount > 0 ? (
              <Button
                size="sm"
                variant="ghost"
                className="h-6 px-2 text-[10px]"
                onClick={() => { catalog.reset(); }}
              >
                <Trash2 className="mr-1 h-3 w-3" /> reset
              </Button>
            ) : undefined
          }
        />
      </div>

      {/* Persistence status — keeps the operator aware that the ledger is
          surviving page refreshes / Electron restarts. */}
      {catalogState.fingerprint && (
        <div className="flex flex-wrap items-center gap-2 text-[11px] text-muted-foreground">
          <span className="font-mono">
            ledger fp <span className="text-foreground">{catalogState.fingerprint}</span>
          </span>
          <span>·</span>
          <span>
            {catalogState.lastSavedAt
              ? `auto-saved ${formatRelativeTime(catalogState.lastSavedAt)}`
              : 'awaiting first save…'}
          </span>
          <span>·</span>
          <span>persists across refresh / restart</span>
        </div>
      )}

      {/* Speed controls — all three editable, cross-recomputed */}
      <div className="grid grid-cols-1 gap-3 rounded-md border border-border bg-card p-3 md:grid-cols-3">
        <SpeedControl
          label="Line speed (ft/min)"
          value={cfg.ftPerMin}
          min={20} max={500} step={5}
          onChange={(v) => setSpeed("ft", v)}
          display={`${cfg.ftPerMin.toFixed(0)} ft/min`}
        />
        <SpeedControl
          label="Pitch (mm)"
          value={cfg.pitchMm}
          min={20} max={400} step={1}
          onChange={(v) => setSpeed("pitch", v)}
          display={`${cfg.pitchMm.toFixed(0)} mm`}
        />
        <SpeedControl
          label="Bottles per minute (computed)"
          value={bpm}
          min={5} max={1500} step={1}
          onChange={(v) => setSpeed("bpm", v)}
          display={`${bpm.toFixed(0)} bpm`}
        />
        <div className="space-y-1.5 md:col-span-1">
          <Label className="text-xs text-muted-foreground">Bottle Ø (mm)</Label>
          <Input
            type="number"
            value={cfg.bottleDiameterMm}
            min={10} max={200}
            onChange={(e) => updateCfg({ bottleDiameterMm: Number(e.target.value) })}
            className="h-8 text-xs"
          />
        </div>
        <SpeedControl
          label="Wire A mean (ms)"
          value={cfg.wireAMean}
          min={1} max={40} step={0.5}
          onChange={(v) => updateCfg({ wireAMean: v })}
          display={`${cfg.wireAMean.toFixed(1)} ms`}
        />
        <SpeedControl
          label="Wire B mean (ms)"
          value={cfg.wireBMean}
          min={1} max={40} step={0.5}
          onChange={(v) => updateCfg({ wireBMean: v })}
          display={`${cfg.wireBMean.toFixed(1)} ms`}
        />
      </div>

      {/* Visual cross-check of the configured LID/SIDE messages.
          Mirrors regular CodeSync's connect-time message preview so an
          operator can spot a wrong field/subcommand before going LIVE. */}
      <TwinMessagePreview />

      <ConveyorView />

      <CsvColumnPickerDialog
        open={pickerOpen}
        rawText={csvText}
        onCancel={() => { setPickerOpen(false); setCsvText(null); }}
        onConfirm={handleConfirmCsv}
      />
      <PreflightDialog open={preflightOpen} onOpenChange={setPreflightOpen} />
    </section>
  );
}

function formatRelativeTime(epochMs: number): string {
  const sec = Math.max(0, Math.round((Date.now() - epochMs) / 1000));
  if (sec < 5) return "just now";
  if (sec < 60) return `${sec}s ago`;
  const min = Math.round(sec / 60);
  if (min < 60) return `${min}m ago`;
  return `${(min / 60).toFixed(1)}h ago`;
}

function Counter({
  icon, label, value, tone = "default", extra,
}: {
  icon?: React.ReactNode;
  label: string;
  value: number;
  tone?: "default" | "ok" | "warn" | "bad";
  extra?: React.ReactNode;
}) {
  const toneClass =
    tone === "ok"   ? "text-primary" :
    tone === "warn" ? "text-yellow-500 dark:text-yellow-400" :
    tone === "bad"  ? "text-destructive" :
    "text-foreground";
  return (
    <div className="rounded-md border border-border bg-card p-2.5">
      <div className="flex items-center gap-1.5 text-[11px] text-muted-foreground">
        {icon}
        <span>{label}</span>
        {extra && <span className="ml-auto">{extra}</span>}
      </div>
      <div className={`mt-0.5 font-mono text-xl font-semibold ${toneClass}`}>
        {value.toLocaleString()}
      </div>
    </div>
  );
}

function SpeedControl({
  label, value, min, max, step, onChange, display,
}: {
  label: string; value: number; min: number; max: number; step: number;
  onChange: (v: number) => void; display: string;
}) {
  return (
    <div className="space-y-1.5">
      <div className="flex items-baseline justify-between">
        <Label className="text-xs text-muted-foreground">{label}</Label>
        <span className="font-mono text-xs text-foreground">{display}</span>
      </div>
      <Slider
        value={[value]}
        min={min} max={max} step={step}
        onValueChange={([v]) => onChange(v)}
      />
    </div>
  );
}
