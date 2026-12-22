import { MetricsExtractor } from "../../src/MicroViSim-simulator/classes/SimConfigConverter/MetricsExtractor";
import { ParameterDeriver } from "../../src/MicroViSim-simulator/classes/SimConfigConverter/ParameterDeriver";
import { ParameterDeriverOptions } from "../../src/MicroViSim-simulator/entities/TSimConfigConverter";
import { buildDriftCsv, buildEvenCsv } from "./csvFixtures";

const KEY = "auth-service::POST /login";

const HEADER = "timestamp,service,endpoint,rps,p50_ms,p95_ms,error_rate,replica_count";

const row = (minute: number, rps: number, replicas: number, endpoint = "GET /a", errorRate = 0) =>
  `${new Date(Date.UTC(2024, 0, 1) + minute * 60_000).toISOString()},svc,${endpoint},${rps},100,150,${errorRate},${replicas}`;

const derive = (rows: string[], options: ParameterDeriverOptions = {}) => {
  const metrics = new MetricsExtractor().extract([HEADER, ...rows].join("\n"));
  return new ParameterDeriver(options).derive(metrics).get("svc::GET /a")!;
};

const latencies = (p50: number, p95: number) =>
  derive([0, 1].map(i => row(i, 10, 1).replace(",100,150,", `,${p50},${p95},`)));

/** One-minute slots at 10 rps; null is an idle slot carrying the last p50 forward. */
const driftOf = (p50s: Array<number | null>) => {
  let last = 0;
  const { hasDrift, driftMode } = derive(p50s.map((p50, i) => {
    last = p50 ?? last;
    return row(i, p50 === null ? 0 : 10, 1).replace(",100,150,", `,${last},${last * 1.5},`);
  }));
  return { hasDrift, driftMode };
};

// 70 rps on 1 replica, then HPA adds a second one.
const oneScaleUp = [row(0, 60, 1), row(1, 65, 1), row(2, 70, 1), row(3, 80, 2)];
// Peaks at 30 rps on 2 replicas without ever scaling.
const noScale = [row(0, 10, 2), row(1, 30, 2), row(2, 20, 2)];

function deriveFor(csv: string) {
  const metrics = new MetricsExtractor().extract(csv);
  const derived = new ParameterDeriver().derive(metrics);
  return { observed: metrics.get(KEY)!, derived: derived.get(KEY)! };
}

describe("ParameterDeriver capacityPerReplica", () => {
  it("inverts a scale-up with target and tolerance", () => {
    const d = derive(oneScaleUp);
    expect(d.capacityPerReplica).toBe(90.91); // 70 / (1 × 0.7 × 1.1)
    expect(d.diagnostics.capacitySource).toBe("scale-up");
    expect(d.diagnostics.scaleUpCount).toBe(1);
  });

  it("averages several scale-ups", () => {
    const d = derive([...oneScaleUp, row(4, 154, 2), row(5, 200, 3)]);
    expect(d.capacityPerReplica).toBe(95.45); // mean(70 / 0.77, 154 / (2 × 0.77))
  });

  it("sums the service's endpoints", () => {
    const rows = oneScaleUp.flatMap(r => {
      const [ts, , , rps, , , , replicas] = r.split(",");
      const half = Number(rps) / 2;
      return ["GET /a", "GET /b"].map(ep => `${ts},svc,${ep},${half},100,150,0,${replicas}`);
    });
    expect(derive(rows).capacityPerReplica).toBe(90.91);
  });

  it("scales the lower bound by headroom when the service never scaled", () => {
    const d = derive(noScale);
    expect(d.capacityPerReplica).toBe(23.38); // ceil((30 / 2) / 0.77 × 1.2)
    expect(d.diagnostics.capacitySource).toBe("no-scale-bound");
  });

  it("keeps the observed peak below the scale-up threshold on replay", () => {
    const cap = derive(noScale).capacityPerReplica;
    const ratio = (30 / (cap * 2)) / 0.7;
    expect(ratio).toBeLessThanOrEqual(1.1);
  });

  it("honours custom HPA settings", () => {
    const d = derive(oneScaleUp, { hpaTargetUtilization: 0.5, hpaTolerance: 0 });
    expect(d.capacityPerReplica).toBe(140);
  });

  it("rejects an out-of-range target", () => {
    expect(() => new ParameterDeriver({ hpaTargetUtilization: 0 })).toThrow(/hpaTargetUtilization/);
    expect(() => new ParameterDeriver({ hpaTolerance: -0.1 })).toThrow(/hpaTolerance/);
  });
});

describe("ParameterDeriver errorRate", () => {
  it("floors the mean to two percentage decimals", () => {
    const d = derive([row(0, 10, 1, "GET /a", 0.01234), row(1, 10, 1, "GET /a", 0.01236)]);
    expect(d.errorRate).toBe(0.0123);
  });

  it("keeps an exact value despite float error", () => {
    expect(derive([row(0, 10, 1, "GET /a", 0.0023)]).errorRate).toBe(0.0023);
  });
});

describe("ParameterDeriver latencyMs / jitterMs", () => {
  it("takes p50 and the p95 − p50 spread", () => {
    expect(latencies(100, 150)).toMatchObject({ latencyMs: 100, jitterMs: 50 });
  });

  it("leaves a long tail uncapped", () => {
    expect(latencies(100, 400)).toMatchObject({ latencyMs: 100, jitterMs: 300 });
  });

  it("drops jitter when p95 does not exceed p50", () => {
    expect(latencies(100, 100)).toMatchObject({ latencyMs: 100, jitterMs: 0 });
  });

  it("keeps sub-millisecond values", () => {
    expect(latencies(0.25, 0.47)).toMatchObject({ latencyMs: 0.25, jitterMs: 0.22 });
  });
});

describe("ParameterDeriver drift detection", () => {
  it("ignores a slope that noise explains", () => {
    // +14.5 ms/hr clears the 2 ms/hr threshold, but t ≈ 0.3
    expect(driftOf([100, 112, 94, 106, 97, 111, 95, 104, 103, 108]).hasDrift).toBe(false);
  });

  it("detects a steady rise", () => {
    expect(driftOf([100, 103, 101, 105, 104, 108, 107, 111, 110, 114]).hasDrift).toBe(true);
  });
});

describe("ParameterDeriver driftMode", () => {
  it("recovers when p50 drops after a multi-slot idle stretch", () => {
    expect(driftOf([100, 120, 140, null, null, null, 130, 150]))
      .toEqual({ hasDrift: true, driftMode: "request-with-recovery" });
  });

  it("keeps time drift when p50 holds after a multi-slot idle stretch", () => {
    expect(driftOf([100, 120, 140, null, null, null, 150, 160]))
      .toEqual({ hasDrift: true, driftMode: "time" });
  });

  it("falls back to request when idle slots only sit at the ends", () => {
    expect(driftOf([null, null, 100, 120, 140, 160, 180, null]))
      .toEqual({ hasDrift: true, driftMode: "request" });
  });

  it("counts idle stretches, not idle slots", () => {
    // one long stretch persists, two short ones recover → 1/3 < 60%
    expect(driftOf([100, 110, null, null, null, 120, 130, null, 115, 140, null, 125, 150]))
      .toEqual({ hasDrift: true, driftMode: "request-with-recovery" });
  });
});

/**
 * Regression tests for the drift UNIT trap.
 *
 * MetricsExtractor regresses p50 over the slot INDEX, so its raw slope is ms per SLOT.
 * The drift floor is in ms/HOUR. If the raw per-slot slope were
 * thresholded directly, drift detection would silently depend on how fast the CSV was
 * sampled: a genuine 120 ms/hour drift is only a 2 ms/slot slope at 1-minute resolution,
 * landing right on the default 2.0 threshold instead of 60x above it.
 */
describe("drift detection is invariant to CSV sampling rate", () => {
  const MS_PER_HOUR = 120;
  // 12 hours so even 1-hour sampling clears MIN_SLOTS_FOR_STATS (13 slots), while the
  // finer rates get capped down to MAX_SLOTS — which is itself part of what's under test:
  // the normalised ms/hour slope must survive the cap.
  const SPAN_SECONDS = 12 * 3600;

  const cases = [
    { label: "1-minute sampling", intervalSec: 60 },
    { label: "5-minute sampling", intervalSec: 300 },
    { label: "1-hour sampling", intervalSec: 3600 },
  ];

  for (const { label, intervalSec } of cases) {
    it(`detects the same ${MS_PER_HOUR} ms/hour drift at ${label}`, () => {
      const csv = buildDriftCsv({ msPerHour: MS_PER_HOUR, intervalSec, spanSeconds: SPAN_SECONDS });
      const { derived } = deriveFor(csv);

      expect(derived.hasDrift).toBe(true);
      // The normalised slope is the sampling-rate-independent quantity.
      expect(derived.diagnostics.rawDriftSlopeMsPerHour).toBeCloseTo(MS_PER_HOUR, 0);
    });
  }

  it("reports the same ms/hour slope across all three sampling rates", () => {
    const slopes = cases.map(({ intervalSec }) => {
      const csv = buildDriftCsv({ msPerHour: MS_PER_HOUR, intervalSec, spanSeconds: SPAN_SECONDS });
      return deriveFor(csv).derived.diagnostics.rawDriftSlopeMsPerHour;
    });

    for (const s of slopes) expect(s).toBeCloseTo(slopes[0], 0);
  });

  it("keeps driftRatePerSlot in calibration units (scales with slot duration)", () => {
    const perMinute = deriveFor(
      buildDriftCsv({ msPerHour: MS_PER_HOUR, intervalSec: 60, spanSeconds: SPAN_SECONDS }));
    const perHour = deriveFor(
      buildDriftCsv({ msPerHour: MS_PER_HOUR, intervalSec: 3600, spanSeconds: SPAN_SECONDS }));

    // Same physical drift, but expressed per slot: 1-minute slots accumulate 1/60th as
    // much per slot as 1-hour slots. advanceDrift runs once per slot, so this is the
    // value the calibration simulation must use.
    const ratio = perHour.derived.driftRatePerSlot / perMinute.derived.driftRatePerSlot;
    expect(ratio).toBeCloseTo(
      perHour.observed.slotDurationSeconds / perMinute.observed.slotDurationSeconds, 0);
  });

  it("does not flag a flat series as drift at any sampling rate", () => {
    for (const { intervalSec } of cases) {
      const csv = buildDriftCsv({ msPerHour: 0, intervalSec, spanSeconds: SPAN_SECONDS });
      const { derived } = deriveFor(csv);
      expect(derived.hasDrift).toBe(false);
      expect(derived.driftRatePerSlot).toBe(0);
    }
  });

  it("does not flag improving latency as drift (gradualDrift cannot model it)", () => {
    const csv = buildDriftCsv({
      msPerHour: -120, intervalSec: 60, spanSeconds: SPAN_SECONDS, baseP50: 800,
    });
    const { derived } = deriveFor(csv);

    expect(derived.hasDrift).toBe(false);
    expect(derived.driftRatePerSlot).toBe(0);
    expect(derived.diagnostics.driftConfidence).toBe("none");
  });

  it("downgrades confidence to weak when the whole span is under an hour", () => {
    // Steep drift, but measured over 15 minutes — extrapolating it to an hourly rate
    // that the simulator replays for 24-168 hours is not strongly evidenced.
    const csv = buildDriftCsv({ msPerHour: 600, intervalSec: 60, spanSeconds: 15 * 60 });
    const { derived } = deriveFor(csv);

    expect(derived.hasDrift).toBe(true);
    expect(derived.diagnostics.driftConfidence).toBe("weak");
  });

  it("suppresses drift inference when there are too few slots", () => {
    const csv = buildEvenCsv(3, 60, i => ({ p50Ms: 100 + i * 50 }));
    const { derived } = deriveFor(csv);

    expect(derived.diagnostics.insufficientSlots).toBe(true);
    expect(derived.hasDrift).toBe(false);
    expect(derived.diagnostics.rawDriftSlopeMsPerHour).toBe(0);
  });
});
