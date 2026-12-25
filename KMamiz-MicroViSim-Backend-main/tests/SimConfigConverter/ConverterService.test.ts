import { MetricsExtractor } from "../../src/MicroViSim-simulator/classes/SimConfigConverter/MetricsExtractor";
import { ParameterDeriver } from "../../src/MicroViSim-simulator/classes/SimConfigConverter/ParameterDeriver";
import {
  ConverterService,
  ISimulatorRunner,
  SimulatorRunParams,
  SimulatorRunResult,
} from "../../src/MicroViSim-simulator/classes/SimConfigConverter/ConverterService";
import { SimulatorRunnerAdapter } from "../../src/MicroViSim-simulator/classes/SimConfigConverter/SimulatorRunnerAdapter";
import { buildCsv, buildDriftCsv, buildEvenCsv, CSV_HEADER, SampleSpec } from "./csvFixtures";

const KEY = "auth-service::POST /login";

/**
 * Deterministic stand-in — these tests are about units, not fit quality. loadDriven and
 * gradualDrift fit perfectly and jitter stays flat, so calibration keeps what was selected.
 */
class TrendRunner implements ISimulatorRunner {
  constructor(private readonly observedP50: number[]) {}

  runEndpoint(params: SimulatorRunParams): SimulatorRunResult {
    const n = params.slotRps.length;
    const mk = (f: (i: number) => number) => Array.from({ length: n }, (_, i) => f(i));
    const followsTrend = params.delays.some(d => d.type === "loadDriven" || d.type === "gradualDrift");
    return {
      p50BySlot: mk(i => (followsTrend ? this.observedP50[i] : 100)),
      errorRateBySlot: mk(() => 0),
      rpsBySlot: mk(i => params.slotRps[i] ?? 0),
      simulatedRequestCountBySlot: mk(() => 100),
      simulatedErrorCountBySlot: mk(() => 0),
    };
  }
}

/** A simulator that reproduces the observed p50 exactly wherever traffic exists. */
class PerfectRunner implements ISimulatorRunner {
  constructor(private readonly observedP50: number[], private readonly observedErr: number[]) {}

  runEndpoint(params: SimulatorRunParams): SimulatorRunResult {
    const n = params.slotRps.length;
    const p50BySlot: number[] = [];
    const errorRateBySlot: number[] = [];
    const rpsBySlot: number[] = [];
    const simulatedRequestCountBySlot: number[] = [];
    const simulatedErrorCountBySlot: number[] = [];

    for (let i = 0; i < n; i++) {
      const rps = params.slotRps[i] ?? 0;
      const requests = rps > 0 ? Math.max(1, Math.round(rps * params.slotDurationSeconds)) : 0;
      // No traffic → the propagator emits no stats and p50 is 0, exactly like the real one.
      p50BySlot.push(requests > 0 ? this.observedP50[i] : 0);
      errorRateBySlot.push(requests > 0 ? this.observedErr[i] : 0);
      rpsBySlot.push(rps);
      simulatedRequestCountBySlot.push(requests);
      simulatedErrorCountBySlot.push(Math.round(requests * (this.observedErr[i] ?? 0)));
    }

    return {
      p50BySlot, errorRateBySlot, rpsBySlot,
      simulatedRequestCountBySlot, simulatedErrorCountBySlot,
    };
  }
}

function convert(csv: string) {
  const metrics = new MetricsExtractor().extract(csv);
  const derived = new ParameterDeriver().derive(metrics);
  const runner = new TrendRunner(metrics.get(KEY)!.slotStats.map(s => s.p50Ms));
  const result = new ConverterService(runner, { mapeSamplesPerCandidate: 1 }).convert(metrics, derived);
  return {
    observed: metrics.get(KEY)!,
    derived: derived.get(KEY)!,
    config: result.convertedEndpoints.get(KEY)!,
  };
}

/** Duty cycle implied by a (probability, duration) pair under advanceSpike's process. */
function dutyCycleOf(p: number, d: number): number {
  const pd = p * d;
  return pd / (1 + pd);
}

function pipeline(csv: string, runnerFor: (p50: number[], err: number[]) => ISimulatorRunner) {
  const metrics = new MetricsExtractor().extract(csv);
  const derived = new ParameterDeriver().derive(metrics);
  const observed = metrics.get(KEY)!;

  const runner = runnerFor(
    observed.slotStats.map(s => s.p50Ms),
    observed.slotStats.map(s => s.errorRate),
  );
  const result = new ConverterService(runner, { mapeSamplesPerCandidate: 1 })
    .convert(metrics, derived);

  return { observed, config: result.convertedEndpoints.get(KEY)! };
}

type Slot = { rps?: number; p50Ms?: number; p95Ms?: number };

/** 8 one-minute slots at rps 20, p50 100 and p95 1.5× p50 unless overridden. */
function spikeOf(overrides: Record<number, Slot>) {
  const csv = buildCsv(Array.from({ length: 8 }, (_, i) => ({
    offsetSeconds: i * 60, rps: 20, p50Ms: 100, p95Ms: 1.5 * (overrides[i]?.p50Ms ?? 100),
    errorRate: 0, replicaCount: 1, ...overrides[i],
  })));
  return convert(csv).config.delays.find(d => d.type === "spike");
}

/** 20 one-minute slots; RPS climbs with time but wobbles so the two are not collinear. */
const T = Array.from({ length: 20 }, (_, i) => i);
const WOBBLE = [0, 8, -8];
const NOISE = [2, -1, -2, 1, 0];
const rampRps = T.map(t => 20 + 2 * t + WOBBLE[t % 3]);

/** What the pattern alone suggests, before calibration checks the fit. */
function loadVsDrift(rps: number[], p50Of: (rps: number, t: number) => number) {
  const p50 = T.map(t => p50Of(rps[t], t) + NOISE[t % 5]);
  const metrics = new MetricsExtractor().extract(buildCsv(T.map(t => ({
    offsetSeconds: t * 60, rps: rps[t], p50Ms: p50[t], p95Ms: p50[t] * 1.5, errorRate: 0,
  }))));
  const derived = new ParameterDeriver().derive(metrics).get(KEY)!;
  const selection = (new ConverterService(new TrendRunner(p50)) as any).selectDelayTypes(metrics.get(KEY)!, derived);
  return { derived, selection };
}

/** Twelve minutes on one replica of capacity 50, through the real simulator. */
function calibrated(utilOf: (t: number) => number, p50Of: (util: number, t: number) => number) {
  const metrics = new MetricsExtractor().extract(buildEvenCsv(12, 60, t => {
    const util = utilOf(t), p50 = p50Of(util, t);
    return { rps: 50 * util, p50Ms: p50, p95Ms: p50 * 1.2, replicaCount: 1, cpuUtil: util };
  }));
  return new ConverterService(new SimulatorRunnerAdapter())
    .convert(metrics, new ParameterDeriver().derive(metrics)).convertedEndpoints.get(KEY)!;
}

/**
 * Emit-time unit conversion: per-calibration-slot → per-hour.
 *
 * Calibration runs at the CSV's own resolution, but the emitted YAML is replayed by a
 * simulator whose slot is hardcoded to one hour, so driftRate/recoveryRate/spikeDuration/
 * spikeProbability all have to be translated on the way out.
 */
describe("emitted drift units", () => {
  it("scales driftRate from ms/slot to ms/hour", () => {
    const csv = buildDriftCsv({ msPerHour: 120, intervalSec: 60, spanSeconds: 12 * 3600 });
    const { observed, derived, config } = convert(csv);

    const drift = config.delays.find(d => d.type === "gradualDrift");
    expect(drift?.type).toBe("gradualDrift");
    if (drift?.type !== "gradualDrift") throw new Error("expected gradualDrift");

    const slotsPerHour = 3600 / observed.slotDurationSeconds;
    expect(drift.driftRate).toBeCloseTo(derived.driftRatePerSlot * slotsPerHour, 1);
    // And it should land on the physical rate the fixture encodes.
    expect(drift.driftRate).toBeCloseTo(120, 0);
  });

  it("emits the same per-hour driftRate regardless of sampling rate", () => {
    const rates = [60, 300, 3600].map(intervalSec => {
      const csv = buildDriftCsv({ msPerHour: 120, intervalSec, spanSeconds: 12 * 3600 });
      const drift = convert(csv).config.delays.find(d => d.type === "gradualDrift");
      if (drift?.type !== "gradualDrift") throw new Error("expected gradualDrift");
      return drift.driftRate;
    });

    for (const r of rates) expect(r).toBeCloseTo(rates[0], 0);
  });

  it("is an identity conversion when the CSV is already hourly", () => {
    const csv = buildDriftCsv({ msPerHour: 120, intervalSec: 3600, spanSeconds: 12 * 3600 });
    const { observed, derived, config } = convert(csv);

    expect(observed.slotDurationSeconds).toBe(3600);
    const drift = config.delays.find(d => d.type === "gradualDrift");
    if (drift?.type !== "gradualDrift") throw new Error("expected gradualDrift");
    expect(drift.driftRate).toBeCloseTo(derived.driftRatePerSlot, 2);
  });
});

describe("emitted spike units", () => {
  /** ~20% of minutes spiking, in runs of 2. */
  function spikyCsv(): string {
    const samples: SampleSpec[] = [];
    for (let i = 0; i < 60; i++) {
      const spiking = i % 10 === 0 || i % 10 === 1;
      samples.push({
        offsetSeconds: i * 60,
        rps: 10,
        p50Ms: spiking ? 400 : 100,
        p95Ms: spiking ? 520 : 130,
        errorRate: 0,
      });
    }
    return buildCsv(samples);
  }

  it("floors spikeDuration at one hour and preserves the duty cycle", () => {
    const { config } = convert(spikyCsv());

    const spike = config.delays.find(d => d.type === "spike");
    expect(spike?.type).toBe("spike");
    if (spike?.type !== "spike") throw new Error("expected spike");

    // A 2-minute spike cannot be represented below one hour.
    expect(spike.spikeDuration).toBe(1);
    expect(spike.spikeProbability).toBeGreaterThanOrEqual(0.01);
    expect(spike.spikeProbability).toBeLessThanOrEqual(1);

    // The catastrophic alternative (1-(1-p)^60) would push this to ~1.0, turning a
    // 20%-of-the-time spike into an always-on one.
    expect(spike.spikeProbability).toBeLessThan(0.5);
  });

  it("keeps the emitted duty cycle close to the calibrated one", () => {
    const { config } = convert(spikyCsv());
    const spike = config.delays.find(d => d.type === "spike");
    if (spike?.type !== "spike") throw new Error("expected spike");

    const emitted = dutyCycleOf(spike.spikeProbability, spike.spikeDuration);
    // Observed: 2 spiking minutes out of every 10 → 20%.
    expect(emitted).toBeGreaterThan(0.1);
    expect(emitted).toBeLessThan(0.32);
  });

  it("explains the conversion in selectionReasons", () => {
    const { config } = convert(spikyCsv());
    expect(config.selectionReasons.spike).toMatch(/duty cycle/);
  });
});

describe("slotModel reporting", () => {
  it("records slot duration, count and span", () => {
    const csv = buildDriftCsv({ msPerHour: 120, intervalSec: 60, spanSeconds: 30 * 60 });
    const { config } = convert(csv);

    expect(config.slotModel.slotDurationSeconds).toBe(60);
    expect(config.slotModel.slotCount).toBe(31);
    expect(config.slotModel.observedSpanSeconds).toBe(30 * 60);
  });

  it("warns when drift is extrapolated from a sub-hour window", () => {
    const csv = buildDriftCsv({ msPerHour: 600, intervalSec: 60, spanSeconds: 15 * 60 });
    const { config } = convert(csv);

    expect(config.slotModel.notes.some(n => /drift measured over only/.test(n))).toBe(true);
    expect(config.slotModel.notes.some(n => /maxLatencyMs/.test(n))).toBe(true);
  });
});

/**
 * Minimum-data behaviour, and the degeneracies that the fixed-24-slot bucketing used to
 * cause for any sub-24h CSV.
 */
describe("minimum-data guards", () => {
  it("degrades a 2-slot endpoint to a plain jitter delay with an explanation instead of throwing", () => {
    const config = convert(buildEvenCsv(2, 60)).config;

    expect(config.selectedTypes).toEqual(["jitter"]);
    expect(config.selectionReasons.jitter).toMatch(/time slot/);
    expect(config.slotModel.notes.some(n => /pattern detection/.test(n))).toBe(true);
  });

  it("still derives latency, jitter, errorRate and capacity from the few samples", () => {
    const csv = buildCsv([
      { offsetSeconds: 0, rps: 20, p50Ms: 80, p95Ms: 120, errorRate: 0.05, replicaCount: 4 },
      { offsetSeconds: 60, rps: 20, p50Ms: 80, p95Ms: 120, errorRate: 0.05, replicaCount: 4 },
    ]);
    const config = convert(csv).config;

    expect(config.errorRatePercentage).toBeCloseTo(5, 3);
    expect(config.capacityPerReplica).toBe(10); // 20 rps / (4 replicas × 0.5)
    const jitter = config.delays.find(d => d.type === "jitter");
    expect(jitter?.latencyMs).toBeGreaterThan(0);
  });

  it("throws when the CSV has no parseable data rows", () => {
    const csv = [CSV_HEADER, "not,a,valid,row,at,all,really,nope,never"].join("\n");
    expect(() => new MetricsExtractor().extract(csv)).toThrow(/no parseable data rows/);
  });

  it("throws when required columns are missing", () => {
    const csv = ["timestamp,service,endpoint", "2024-01-01T00:00:00Z,a,b"].join("\n");
    expect(() => new MetricsExtractor().extract(csv)).toThrow(/missing required columns/);
  });

  it("throws when only cpu_util is missing", () => {
    const csv = buildEvenCsv(2, 60).replace(",cpu_util", "").replace(/,0\.5$/gm, "");
    expect(() => new MetricsExtractor().extract(csv)).toThrow(/missing required columns: cpu_util/);
  });

  it("names a service that has no CPU sample", () => {
    const [, ...blank] = buildEvenCsv(2, 60, () => ({ cpuUtil: "" }), "cart").split("\n");
    const csv = [buildEvenCsv(2, 60), ...blank].join("\n");
    expect(() => new MetricsExtractor().extract(csv)).toThrow(/cpu_util for: cart$/);
  });
});

describe("a short CSV no longer degenerates the whole pipeline", () => {
  /** 15 minutes with a genuine load↔latency correlation — the motivating case. */
  function correlatedCsv(): string {
    const samples: SampleSpec[] = [];
    for (let i = 0; i < 15; i++) {
      const rps = 5 + i * 3;                 // ramping load
      const p50 = 50 + rps * 4;              // latency tracks load
      samples.push({
        offsetSeconds: i * 60,
        rps,
        p50Ms: p50,
        p95Ms: p50 * 1.3,
        errorRate: 0.02,
        replicaCount: 2,
      });
    }
    return buildCsv(samples);
  }

  it("produces one slot per observed minute rather than 1 real + 23 synthetic", () => {
    const m = new MetricsExtractor().extract(correlatedCsv()).get(KEY)!;
    expect(m.slotStats).toHaveLength(15);
    expect(m.slotStats.every(s => !s.isGap)).toBe(true);
  });

  it("can now select loadDriven, which was unreachable before", () => {
    const config = convert(correlatedCsv()).config;
    expect(config.selectedTypes).toContain("loadDriven");
    expect(config.selectionReasons.loadDriven).toMatch(/Pearson/);
  });

  it("reports a real median error rate instead of a synthetic 0", () => {
    const m = new MetricsExtractor().extract(correlatedCsv()).get(KEY)!;
    expect(m.meanErrorRate).toBeCloseTo(0.02, 6);
    expect(convert(correlatedCsv()).config.errorRatePercentage).toBeCloseTo(2, 3);
  });

  it("compares every observed slot when scoring", () => {
    const config = convert(correlatedCsv()).config;
    expect(config.mape.comparedSlotCount).toBe(15);
  });
});

/**
 * MAPE comparability mask.
 *
 * Before the mask existed, gap slots compared a carried-forward observation against the
 * simulator's structural 0 and charged 100% each, which pinned the latency MAPE near
 * 95.8% for any sub-24h CSV no matter what the candidate parameters were.
 */
describe("ConverterService MAPE masking", () => {
  it("scores a perfectly-matching candidate near zero even when the CSV has gaps", () => {
    // Minutes 0-4 and 8-11 present; 5-7 missing.
    const samples: SampleSpec[] = [];
    for (const i of [0, 1, 2, 3, 4, 8, 9, 10, 11]) {
      samples.push({ offsetSeconds: i * 60, rps: 10, p50Ms: 100, p95Ms: 140, errorRate: 0.01 });
    }
    const { observed, config } = pipeline(buildCsv(samples), (p50, err) => new PerfectRunner(p50, err));

    expect(observed.slotStats.filter(s => s.isGap)).toHaveLength(3);
    // The three gap slots must not each contribute a 100% error.
    expect(config.mape.latency).toBeLessThan(1);
    expect(config.mape.comparedSlotCount).toBe(9);
  });

  it("reports comparedSlotCount matching the number of real, simulated slots", () => {
    const samples: SampleSpec[] = [];
    for (let i = 0; i < 10; i++) {
      // Slots 3 and 7 are genuinely idle (present in the CSV, but zero traffic).
      const idle = i === 3 || i === 7;
      samples.push({ offsetSeconds: i * 60, rps: idle ? 0 : 10, p50Ms: 100, p95Ms: 140 });
    }
    const { config } = pipeline(buildCsv(samples), (p50, err) => new PerfectRunner(p50, err));

    // Idle slots have no simulated requests, so they are not comparable.
    expect(config.mape.comparedSlotCount).toBe(8);
  });

  it("keeps weighted consistent with its components", () => {
    const samples: SampleSpec[] = [];
    for (let i = 0; i < 10; i++) {
      samples.push({ offsetSeconds: i * 60, rps: 10, p50Ms: 100, p95Ms: 140, errorRate: 0.01 });
    }
    const { config } = pipeline(buildCsv(samples), (p50, err) => new PerfectRunner(p50, err));

    const expected =
      0.5 * config.mape.latency + 0.3 * config.mape.errorRate + 0.2 * config.mape.rps;
    expect(config.mape.weighted).toBeCloseTo(expected, 6);
  });

  it("excludes slots where every simulated request errored (no 200 latency sample)", () => {
    const samples: SampleSpec[] = [];
    for (let i = 0; i < 10; i++) {
      samples.push({ offsetSeconds: i * 60, rps: 10, p50Ms: 100, p95Ms: 140 });
    }

    // A runner that yields no successful-latency sample for slots 2 and 5.
    class PartialRunner implements ISimulatorRunner {
      runEndpoint(params: SimulatorRunParams): SimulatorRunResult {
        const n = params.slotRps.length;
        const mk = (f: (i: number) => number) => Array.from({ length: n }, (_, i) => f(i));
        return {
          p50BySlot: mk(i => (i === 2 || i === 5 ? 0 : 100)),
          errorRateBySlot: mk(() => 0),
          rpsBySlot: mk(i => params.slotRps[i]),
          simulatedRequestCountBySlot: mk(() => 600),
          simulatedErrorCountBySlot: mk(() => 0),
        };
      }
    }

    const metrics = new MetricsExtractor().extract(buildCsv(samples));
    const derived = new ParameterDeriver().derive(metrics);
    const result = new ConverterService(new PartialRunner(), { mapeSamplesPerCandidate: 1 })
      .convert(metrics, derived);
    const config = result.convertedEndpoints.get(KEY)!;

    expect(config.mape.comparedSlotCount).toBe(8);
    expect(config.mape.latency).toBeLessThan(1);
  });
});

describe("ConverterService spike", () => {
  it("measures magnitude against the usual p50", () => {
    expect(spikeOf({ 3: { p50Ms: 400 }, 4: { p50Ms: 400 } })?.spikeMagnitude).toBe(3); // 400 / 100 − 1
    expect(spikeOf({ 3: { p50Ms: 200 }, 4: { p50Ms: 200 } })?.spikeMagnitude).toBe(1);
  });

  it("ignores a p50 surge below 2×", () => {
    expect(spikeOf({ 3: { p50Ms: 190 } })).toBeUndefined();
  });

  it("ignores a tail that widens while p50 holds", () => {
    expect(spikeOf({ 3: { p95Ms: 10000 } })).toBeUndefined();
  });

  it("ignores a p50 surge the tail does not follow", () => {
    expect(spikeOf({ 3: { p50Ms: 210, p95Ms: 290 } })).toBeUndefined(); // p95 only 1.9×
  });

  it("finds a spike lasting almost half the test", () => {
    const slow: Slot = { p50Ms: 300 };
    expect(spikeOf({ 3: slow, 4: slow, 5: slow })?.spikeMagnitude).toBe(2);
  });

  it("ignores slow warm-up at low load", () => {
    const idle: Slot = { rps: 2, p50Ms: 400 };
    expect(spikeOf({ 0: idle, 1: idle })).toBeUndefined();
  });

  it("ignores latency explained by a load step", () => {
    const busy: Slot = { rps: 40, p50Ms: 300, p95Ms: 450 };
    expect(spikeOf({ 5: busy, 6: busy, 7: busy })).toBeUndefined();
  });

  it("finds a spike on top of load-driven latency", () => {
    const busy: Slot = { rps: 40, p50Ms: 300, p95Ms: 450 };
    const spike = spikeOf({ 3: busy, 4: busy, 5: { rps: 40, p50Ms: 600 }, 6: busy, 7: busy });
    expect(spike?.spikeMagnitude).toBe(1);
  });
});

describe("ConverterService loadDriven", () => {
  it("needs a significant correlation, not just a large r", () => {
    // r = 0.70 over 6 slots: t = 1.98 < 2
    const rps = [10, 30, 20, 40, 15, 35];
    const p50 = [106, 114, 102, 118, 104, 106];
    const { config } = convert(buildCsv(rps.map((r, i) => ({
      offsetSeconds: i * 60, rps: r, p50Ms: p50[i], p95Ms: p50[i] * 1.5, errorRate: 0,
    }))));
    expect(config.selectedTypes).toEqual(["jitter"]);
  });
});

describe("ConverterService load vs drift", () => {
  it("keeps only loadDriven when p50 follows RPS", () => {
    const { selection } = loadVsDrift(rampRps, rps => 100 + 2 * rps);
    expect(selection.selectedTypes).toEqual(["loadDriven"]);
    expect(selection.selectionReasons.loadDriven).toMatch(/gradualDrift dropped/);
  });

  it("keeps only gradualDrift when p50 follows time", () => {
    const { selection } = loadVsDrift(rampRps, (_, t) => 100 + 3 * t);
    expect(selection.selectedTypes).toEqual(["gradualDrift"]);
    expect(selection.selectionReasons.gradualDrift).toMatch(/loadDriven dropped/);
  });

  it("keeps both and takes the drift rate with RPS removed", () => {
    const { derived, selection } = loadVsDrift(rampRps, (rps, t) => 100 + 2 * rps + 3 * t);
    expect(selection.selectedTypes).toEqual(["loadDriven", "gradualDrift"]);
    expect(derived.driftRatePerSlot).toBeCloseTo(7, 0); // raw slope includes the load rise
    expect(selection.driftRatePerSlot).toBeCloseTo(3, 0);
  });

  it("keeps loadDriven when RPS and time are collinear", () => {
    const { selection } = loadVsDrift(T.map(t => 20 + 2 * t), rps => 100 + 2 * rps);
    expect(selection.selectedTypes).toEqual(["loadDriven"]);
    expect(selection.selectionReasons.loadDriven).toMatch(/cannot be separated/);
  });

  it("skips the resolution when only load fires", () => {
    // Falling RPS keeps the p50 slope negative, so no drift candidate.
    const fallingRps = T.map(t => 60 - t + WOBBLE[t % 3]);
    const { selection } = loadVsDrift(fallingRps, rps => 100 + 2 * rps);
    expect(selection.selectedTypes).toEqual(["loadDriven"]);
    expect(selection.selectionReasons.loadDriven).not.toMatch(/partial/);
  });
});

describe("ConverterService calibration", () => {
  const ramp = (t: number) => 0.1 + 0.065 * t; // utilisation 0.10 → 0.82

  it("keeps loadDriven when latency follows its formula", () => {
    const config = calibrated(ramp, util => 100 / (1 - util));
    expect(config.selectedTypes).toEqual(["loadDriven"]);
  });

  it("drops loadDriven when latency rises far less than its formula", () => {
    const config = calibrated(ramp, util => 100 + 30 * util);
    expect(config.selectedTypes).toEqual(["jitter"]);
    expect(config.selectionReasons.jitter).toMatch(/jitter [\d.]+, .*loadDriven [\d.]+/);
  });

  it("keeps a drift the data clearly shows", () => {
    expect(calibrated(() => 0.2, (_, t) => 100 + 20 * t).selectedTypes).toEqual(["gradualDrift"]);
  });

  it("drops a drift too small to improve the fit", () => {
    expect(calibrated(() => 0.2, (_, t) => 100 + 0.1 * t).selectedTypes).toEqual(["jitter"]);
  });

  it("reports the warm-up it left out", () => {
    const { slotModel } = calibrated(() => 0.2, (_, t) => (t < 2 ? 3000 : 100));
    expect(slotModel.notes).toContainEqual("first 2 of 12 slots left out of latency as warm-up.");
  });
});
