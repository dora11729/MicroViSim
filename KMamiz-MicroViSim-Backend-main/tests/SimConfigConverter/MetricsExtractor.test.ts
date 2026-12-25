import { MetricsExtractor } from "../../src/MicroViSim-simulator/classes/SimConfigConverter/MetricsExtractor";
import { buildCsv, buildEvenCsv, SampleSpec } from "./csvFixtures";

const KEY = "auth-service::POST /login";

describe("MetricsExtractor slot bucketing", () => {
  it("produces one slot per minute with no gaps for a contiguous 15-minute CSV", () => {
    const csv = buildEvenCsv(15, 60);
    const m = new MetricsExtractor().extract(csv).get(KEY)!;

    expect(m.slotStats).toHaveLength(15);
    expect(m.slotStats.every(s => !s.isGap)).toBe(true);
    expect(m.slotStats.map(s => s.slotIndex)).toEqual([...Array(15).keys()]);
  });

  it("marks a mid-test hole as gap slots with carried-forward latency and zero rps", () => {
    // Minutes 0-4 present, 5-7 missing, 8-11 present.
    const samples: SampleSpec[] = [];
    for (const i of [0, 1, 2, 3, 4, 8, 9, 10, 11]) {
      samples.push({ offsetSeconds: i * 60, rps: 10, p50Ms: 100, p95Ms: 150, errorRate: 0.01 });
    }
    const m = new MetricsExtractor().extract(buildCsv(samples)).get(KEY)!;

    expect(m.slotStats).toHaveLength(12);

    const gaps = m.slotStats.filter(s => s.isGap);
    expect(gaps.map(s => s.slotIndex)).toEqual([5, 6, 7]);

    for (const g of gaps) {
      expect(g.rps).toBe(0);
      expect(g.errorRate).toBe(0);
      // Carried forward from slot 4, not zeroed — a fake cliff to 0 would read as
      // enormous negative drift to the OLS regression.
      expect(g.p50Ms).toBe(100);
      expect(g.p95Ms).toBe(150);
    }
  });

  it("never puts a gap at the first or last slot (per-endpoint windowing)", () => {
    // Two endpoints, one of which only appears at the very end of the window.
    const early = buildEvenCsv(20, 60, () => ({}), "svc-a", "GET /a");
    const lateRows = [5, 6, 7, 8, 9, 10].map(i =>
      `${new Date(Date.UTC(2024, 0, 1) + (i + 60) * 60 * 1000).toISOString()},svc-b,GET /b,5,80,120,0,1,0.5`);
    const csv = [early, ...lateRows].join("\n");

    const metrics = new MetricsExtractor().extract(csv);
    const late = metrics.get("svc-b::GET /b")!;

    // Windowed to its own 6 samples, not padded out to cover svc-a's window.
    expect(late.slotStats).toHaveLength(6);
    expect(late.slotStats[0].isGap).toBe(false);
    expect(late.slotStats[late.slotStats.length - 1].isGap).toBe(false);
  });

  it("keeps meanErrorRate free of synthetic gap zeros", () => {
    // Every real sample has a 2% error rate; three slots are missing entirely.
    const samples: SampleSpec[] = [];
    for (const i of [0, 1, 2, 3, 4, 8, 9, 10, 11]) {
      samples.push({ offsetSeconds: i * 60, rps: 10, errorRate: 0.02 });
    }
    const m = new MetricsExtractor().extract(buildCsv(samples)).get(KEY)!;

    expect(m.slotStats.some(s => s.isGap)).toBe(true);
    // Would be 0.02 only if the synthetic zeros are excluded.
    expect(m.meanErrorRate).toBeCloseTo(0.02, 6);
  });

  it("keeps a separate low-load baseline for loadDriven", () => {
    // Low load (rps 2) at 50ms, high load (rps 40) at 500ms.
    const samples: SampleSpec[] = [];
    for (let i = 0; i < 10; i++) {
      const busy = i >= 5;
      samples.push({
        offsetSeconds: i * 60,
        rps: busy ? 40 : 2,
        p50Ms: busy ? 500 : 50,
        p95Ms: busy ? 700 : 70,
      });
    }
    const m = new MetricsExtractor().extract(buildCsv(samples)).get(KEY)!;

    expect(m).toMatchObject({ peakRps: 40, baselineP50Ms: 275, lowLoadP50Ms: 50, lowLoadP95Ms: 70 });
  });

  it("keeps gap slots out of the baseline", () => {
    const p50s = [6, 6, 9, 9, 9];
    const csv = buildCsv(p50s.map((p50Ms, i) => ({ offsetSeconds: (i < 2 ? i : i + 6) * 60, p50Ms })));
    expect(new MetricsExtractor().extract(csv).get(KEY)!.baselineP50Ms).toBe(9);
  });
});

describe("MetricsExtractor warm-up", () => {
  const extractP50s = (p50s: number[], errorRateOf: (i: number) => number = () => 0) =>
    new MetricsExtractor().extract(buildEvenCsv(p50s.length, 60, i =>
      ({ p50Ms: p50s[i], p95Ms: p50s[i] * 1.5, errorRate: errorRateOf(i) }))).get(KEY)!;
  const steady = [10, 11, 10, 9, 10, 11, 10, 9, 10, 10];

  it("leaves out a slow start", () => {
    const m = extractP50s([2000, 900, ...steady]);
    expect(m).toMatchObject({ warmupSlotCount: 2, baselineP50Ms: 10, baselineP95Ms: 15, observedSpanSeconds: 9 * 60 });
    expect(m.slotStats.map(s => s.slotIndex)).toEqual([...steady.keys()]);
  });

  it("keeps a steady test, a late surge and a rising trend whole", () => {
    expect(extractP50s(steady).warmupSlotCount).toBe(0);
    expect(extractP50s([...steady, 900, 900]).warmupSlotCount).toBe(0);
    expect(extractP50s([...Array(12).keys()].map(i => 10 + 5 * i)).warmupSlotCount).toBe(0);
  });

  it("keeps slots that are slow only because load is low", () => {
    // Quiet for 4 minutes, busy for 7, then quiet and just as slow again.
    const csv = buildEvenCsv(12, 60, i => (i < 4 || i === 11 ? { rps: 2, p50Ms: 9 } : { rps: 40, p50Ms: 6 }));
    expect(new MetricsExtractor().extract(csv).get(KEY)!.warmupSlotCount).toBe(0);
  });

  it("leaves out a start slower than the same load later on", () => {
    const csv = buildEvenCsv(12, 60, i => (i < 3 || i > 7 ? { rps: 2, p50Ms: i < 3 ? 90 : 9 } : { rps: 40, p50Ms: 6 }));
    expect(new MetricsExtractor().extract(csv).get(KEY)!.warmupSlotCount).toBe(3);
  });

  it("leaves out half at most, and never starves pattern detection", () => {
    const settling = [5000, 3000, 1500, 800, 400, 200, 100, 50, 20]; // 9 of 16 slots
    expect(extractP50s([...settling, ...Array(7).fill(10)]).warmupSlotCount).toBe(8);
    expect(extractP50s([2000, 900, 700, 10, 10, 10, 10]).warmupSlotCount).toBe(1); // 6 slots must remain
  });

  it("still counts warm-up errors", () => {
    expect(extractP50s([2000, 900, ...steady], i => (i < 2 ? 0.6 : 0)).meanErrorRate).toBeCloseTo(0.1, 6);
  });
});

describe("MetricsExtractor slot grid selection", () => {
  it("uses the native 1-minute sampling interval for a 15-minute CSV", () => {
    const csv = buildEvenCsv(15, 60);
    const metrics = new MetricsExtractor().extract(csv);
    const m = metrics.get(KEY)!;

    expect(m.slotDurationSeconds).toBe(60);
    expect(m.nativeIntervalSeconds).toBe(60);
    // 14 minutes of span at 60s per slot → 15 slots, NOT 24.
    expect(m.slotStats).toHaveLength(15);
  });

  it("coarsens a 15-second interval up to the 1-minute floor when slots remain", () => {
    // 2 hours at 15s = 481 samples; coarsening to 60s still leaves ~120 slots.
    const csv = buildEvenCsv(481, 15);
    const m = new MetricsExtractor().extract(csv).get(KEY)!;

    expect(m.nativeIntervalSeconds).toBe(15);
    expect(m.slotDurationSeconds).toBeGreaterThanOrEqual(60);
    expect(m.slotGridReason).toMatch(/1-minute floor|capped/);
  });

  it("keeps a sub-minute interval when coarsening would drop below MIN_SLOTS_FOR_STATS", () => {
    // 10 samples 5s apart = 45s span. Coarsening to 60s would leave 1 slot.
    const csv = buildEvenCsv(10, 5);
    const m = new MetricsExtractor().extract(csv).get(KEY)!;

    expect(m.nativeIntervalSeconds).toBe(5);
    expect(m.slotDurationSeconds).toBe(5);
    expect(m.slotStats.length).toBeGreaterThanOrEqual(MetricsExtractor.MIN_SLOTS_FOR_STATS);
    expect(m.slotGridReason).toMatch(/below the 1-minute floor/);
  });

  it("caps the slot count for a multi-day export instead of producing thousands", () => {
    // 3 days at 5-minute sampling = 865 samples. Naively that's 865 slots.
    const csv = buildEvenCsv(865, 300);
    const m = new MetricsExtractor().extract(csv).get(KEY)!;

    expect(m.slotStats.length).toBeLessThanOrEqual(MetricsExtractor.MAX_SLOTS);
    expect(m.slotGridReason).toMatch(/capped/);
    // Slot duration must stay a whole multiple of the native interval so each slot
    // holds the same number of source rows.
    expect(m.slotDurationSeconds % m.nativeIntervalSeconds).toBe(0);
  });

  it("honours an explicit slot duration override", () => {
    const csv = buildEvenCsv(60, 60);
    const m = new MetricsExtractor().extract(csv, 300).get(KEY)!;

    expect(m.slotDurationSeconds).toBe(300);
    expect(m.slotGridReason).toMatch(/explicit/);
  });

  it("derives the interval from the median gap, not one outlier gap", () => {
    // Mostly 60s spacing with a single 10-minute hole partway through.
    const offsets = [0, 60, 120, 180, 240, 840, 900, 960, 1020, 1080];
    const csv = [
      "timestamp,service,endpoint,rps,p50_ms,p95_ms,error_rate,replica_count,cpu_util",
      ...offsets.map(o =>
        `${new Date(Date.UTC(2024, 0, 1) + o * 1000).toISOString()},auth-service,POST /login,10,100,150,0,2,0.5`),
    ].join("\n");

    const m = new MetricsExtractor().extract(csv).get(KEY)!;
    expect(m.nativeIntervalSeconds).toBe(60);
  });
});
