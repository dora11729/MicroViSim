/**
 * The loadDriven utilisation invariant.
 *
 * LatencySimulator.computeLoadDriven hardcodes `capacityPerHour = capacity * 3600`
 * because the REAL simulator's slot is an hour. Calibration runs at the CSV's own
 * resolution, and down-scales request counts to bound cost, so the adapter has to
 * pre-scale the per-slot capacity such that
 *
 *     requestCount / (slotCapacity * replicas * 3600) == rps / (capacityPerReplica * replicas)
 *
 * holds for ANY slot duration, with or without the request budget binding.
 */

import { TCMetricsPerTimeSlot } from "../../src/MicroViSim-simulator/entities/TLoadSimulation";
import LoadSimulationPropagator from "../../src/MicroViSim-simulator/classes/LoadSimulation/LoadSimulationPropagator";
import SimulatorUtils from "../../src/MicroViSim-simulator/classes/SimulatorUtils";
import { SimulatorRunnerAdapter } from "../../src/MicroViSim-simulator/classes/SimConfigConverter/SimulatorRunnerAdapter";
import { SimulatorRunParams } from "../../src/MicroViSim-simulator/classes/SimConfigConverter/ConverterService";

const SERVICE = "auth-service";
const ENDPOINT = "POST /login";
const UNIQUE_ENDPOINT = `${SERVICE}-${ENDPOINT}`;
const UNIQUE_SERVICE = SimulatorUtils.extractUniqueServiceNameFromEndpointName(UNIQUE_ENDPOINT);

/**
 * Captures the per-slot maps the adapter hands to the propagator, without running a
 * simulation. `simulatePropagation` is the adapter's only outbound call.
 */
function captureSlots(params: SimulatorRunParams): Map<string, TCMetricsPerTimeSlot> {
  const adapter = new SimulatorRunnerAdapter();
  let captured = new Map<string, TCMetricsPerTimeSlot>();

  jest.spyOn(LoadSimulationPropagator.prototype, "simulatePropagation").mockImplementation(((
    _metrics: unknown,
    _dep: unknown,
    slotMap: Map<string, TCMetricsPerTimeSlot>,
  ) => {
    captured = slotMap;
    return new Map();
  }) as any);

  adapter.runEndpoint(params);
  return captured;
}

function baseParams(overrides: Partial<SimulatorRunParams> = {}): SimulatorRunParams {
  return {
    service: SERVICE,
    endpoint: ENDPOINT,
    delays: [{ type: "loadDriven", latencyMs: 100, jitterMs: 10 }],
    capacityPerReplica: 50,
    slotRps: [10, 10, 10, 10, 10, 10],
    slotReplicaCount: [2, 2, 2, 2, 2, 2],
    slotDurationSeconds: 60,
    errorRate: 0,
    ...overrides,
  };
}

/** rho exactly as LatencySimulator.computeLoadDriven would compute it. */
function simulatedRho(slot: TCMetricsPerTimeSlot): number {
  const replicas = slot.getServiceReplicaCount(UNIQUE_SERVICE);
  const capacity = slot.getServiceCapacityPerReplica(UNIQUE_SERVICE) * replicas;
  const requestCount = slot.getEntryPointRequestCount(UNIQUE_ENDPOINT);
  return requestCount / (capacity * 3600);
}

describe("SimulatorRunnerAdapter preserves the true utilisation ratio", () => {
  afterEach(() => jest.restoreAllMocks());

  for (const slotDurationSeconds of [60, 300, 3600]) {
    it(`matches rps/(capacityPerReplica*replicas) at ${slotDurationSeconds}s slots`, () => {
      const rps = 10;
      const capacityPerReplica = 50;
      const replicas = 2;

      const slots = captureSlots(baseParams({
        slotDurationSeconds,
        capacityPerReplica,
        slotRps: new Array(6).fill(rps),
        slotReplicaCount: new Array(6).fill(replicas),
      }));

      const expected = rps / (capacityPerReplica * replicas);
      for (const slot of slots.values()) {
        expect(simulatedRho(slot)).toBeCloseTo(expected, 9);
      }
    });
  }

  it("stays exact when the per-run request budget caps the slot", () => {
    // 500 rps over 300s = 150 000 requests, far above the budget — the cap binds.
    const rps = 500;
    const capacityPerReplica = 800;
    const replicas = 3;

    const slots = captureSlots(baseParams({
      slotDurationSeconds: 300,
      capacityPerReplica,
      slotRps: new Array(6).fill(rps),
      slotReplicaCount: new Array(6).fill(replicas),
    }));

    const expected = rps / (capacityPerReplica * replicas);
    for (const slot of slots.values()) {
      expect(slot.getEntryPointRequestCount(UNIQUE_ENDPOINT)).toBeLessThan(rps * 300);
      expect(simulatedRho(slot)).toBeCloseTo(expected, 9);
    }
  });

  it("simulates at least one request when traffic was observed but rounds below 1", () => {
    // 0.004 rps over 60s = 0.24 requests. Rounding to 0 would report p50 = 0 against a
    // non-zero observation — a structural 100% MAPE contribution.
    const slots = captureSlots(baseParams({
      slotDurationSeconds: 60,
      slotRps: new Array(6).fill(0.004),
    }));

    for (const slot of slots.values()) {
      expect(slot.getEntryPointRequestCount(UNIQUE_ENDPOINT)).toBe(1);
      // rho stays true despite the floor, because scale is derived from the realised count.
      expect(simulatedRho(slot)).toBeCloseTo(0.004 / (50 * 2), 9);
    }
  });

  it("emits zero requests and never a zero capacity for a genuinely idle slot", () => {
    const slots = captureSlots(baseParams({
      slotRps: [10, 0, 10, 0, 10, 10],
    }));

    const idle = Array.from(slots.values())[1];
    expect(idle.getEntryPointRequestCount(UNIQUE_ENDPOINT)).toBe(0);
    // A literal 0 capacity would make capacityPerHour 0 and rho Infinity → clamped to
    // 0.95, i.e. fake saturation.
    expect(idle.getServiceCapacityPerReplica(UNIQUE_SERVICE)).toBeGreaterThan(0);
  });

  it("creates one slot per entry in slotRps, not a fixed 24", () => {
    const slots = captureSlots(baseParams({
      slotRps: new Array(15).fill(10),
      slotReplicaCount: new Array(15).fill(2),
    }));
    expect(slots.size).toBe(15);
  });

  it("uses each slot's own replica count", () => {
    const slots = captureSlots(baseParams({
      slotReplicaCount: [1, 2, 3, 4, 5, 6],
    }));
    const replicas = Array.from(slots.values()).map(s => s.getServiceReplicaCount(UNIQUE_SERVICE));
    expect(replicas).toEqual([1, 2, 3, 4, 5, 6]);
  });
});

describe("SimulatorRunnerAdapter loadDriven", () => {
  it("slows latency by 1 / (1 − utilisation) through the real propagator", () => {
    const { p50BySlot } = new SimulatorRunnerAdapter().runEndpoint(baseParams({
      delays: [{ type: "loadDriven", latencyMs: 10, jitterMs: 0 }],
      slotRps: [10, 50, 80, 80],
      slotReplicaCount: [2, 2, 2, 4], // utilisation 0.1, 0.5, 0.8, 0.4
    }));
    expect(p50BySlot.map(v => Math.round(v * 10) / 10)).toEqual([11.1, 20, 50, 16.7]);
  });
});

const jitterRun = (latencyMs: number, jitterMs: number, seed?: number) =>
  new SimulatorRunnerAdapter().runEndpoint({
    service: "svc",
    endpoint: "GET /a",
    delays: [{ type: "jitter", latencyMs, jitterMs }],
    capacityPerReplica: 1000,
    slotRps: Array(30).fill(50),
    slotReplicaCount: Array(30).fill(1),
    slotDurationSeconds: 60,
    errorRate: 0,
    seed,
  });

const median = (v: number[]) => [...v].sort((a, b) => a - b)[Math.floor(v.length / 2)];

describe("SimulatorRunnerAdapter p50BySlot", () => {
  it("holds the median under a long tail", () => {
    // p95/p50 ≈ 12.8; mean/√(1+CV²) read this as 0.39–0.45.
    expect(median(jitterRun(0.31, 3.66, 1).p50BySlot)).toBeCloseTo(0.31, 1);
  });

  it("replays a run for the same seed", () => {
    expect(jitterRun(2, 3, 7).p50BySlot).toEqual(jitterRun(2, 3, 7).p50BySlot);
  });

  it("reports the median, not the mean", () => {
    // p50 100, p95 400: the mean sits near 143, well outside the bounds below.
    const { p50BySlot } = new SimulatorRunnerAdapter().runEndpoint({
      service: "svc",
      endpoint: "GET /a",
      delays: [{ type: "jitter", latencyMs: 100, jitterMs: 300 }],
      capacityPerReplica: 1000,
      slotRps: Array(6).fill(10),
      slotReplicaCount: Array(6).fill(1),
      slotDurationSeconds: 60,
      errorRate: 0,
    });
    const avg = p50BySlot.reduce((s, v) => s + v, 0) / p50BySlot.length;
    expect(avg).toBeGreaterThan(90);
    expect(avg).toBeLessThan(110);
  });
});
