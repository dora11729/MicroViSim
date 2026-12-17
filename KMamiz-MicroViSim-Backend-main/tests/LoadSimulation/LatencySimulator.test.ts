import LatencySimulator from "../../src/MicroViSim-simulator/classes/LoadSimulation/LatencySimulator";
import SimulationRandom from "../../src/MicroViSim-simulator/classes/SimulationRandom";

function percentiles(latencyMs: number, jitterMs: number): { p50: number; p95: number } {
  SimulationRandom.getInstance().reset(42);
  const simulator = new LatencySimulator();
  const samples = Array.from({ length: 20000 }, () =>
    simulator.computeLatency("ep", "svc", [{ type: "jitter", latencyMs, jitterMs }], 0, 1, 1)
  ).sort((a, b) => a - b);
  return { p50: samples[10000], p95: samples[19000] };
}

describe("LatencySimulator", () => {
  it("samples latencyMs as p50 and latencyMs + jitterMs as p95", () => {
    const { p50, p95 } = percentiles(100, 50);
    expect(p50).toBeCloseTo(100, -1);
    expect(p95).toBeCloseTo(150, -1);
  });

  it("keeps p50 on latencyMs under a long tail", () => {
    const { p50, p95 } = percentiles(100, 300);
    expect(p50).toBeCloseTo(100, -1);
    expect(p95 / 400).toBeCloseTo(1, 1);
  });

  it("stays on latencyMs without jitter", () => {
    const { p50, p95 } = percentiles(100, 0);
    expect(p50).toBeCloseTo(100, 6);
    expect(p95).toBeCloseTo(100, 6);
  });
});
