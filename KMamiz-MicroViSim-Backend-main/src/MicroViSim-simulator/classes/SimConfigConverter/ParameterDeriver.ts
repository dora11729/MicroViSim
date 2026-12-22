/**
 * Layer 2 of the Auto-Converter pipeline.
 *
 * Takes the observed metrics produced by MetricsExtractor and directly
 * derives MicroViSim YAML parameters using closed-form formulas.
 * No simulation runs are needed at this stage — all derivations are
 * deterministic and based on statistical summaries of real load-test data.
 *
 * Output feeds into:
 *   - Layer 3 (ConverterService) for MAPE-guided fine-tuning
 *   - Direct YAML patch when fine-tuning is skipped
 *
 * Derivation logic per parameter:
 *   latencyMs          ← baselineP50Ms (median p50 during low-load, non-gap slots)
 *   jitterMs           ← baselineP95Ms − baselineP50Ms
 *   errorRate          ← meanErrorRate, floored to 2 decimals of a percent
 *   capacityPerReplica ← inverted from the real HPA's scale-ups (see deriveCapacityPerReplica)
 *   driftRatePerSlot   ← driftSlopeMsPerSlot            (ms per CALIBRATION slot)
 *   driftMode          ← inferred from drift pattern (monotonic vs sawtooth)
 *
 * UNITS: everything this layer emits that is time-dependent is in CALIBRATION slot
 * units, because the calibration simulation runs at the CSV's own resolution and
 * LatencySimulator.advanceDrift is called once per slot. ConverterService converts to
 * the target simulator's per-hour units at emit time.
 */

import {
  EndpointObservedMetrics,
  TimeSlotStats,
  DerivedEndpointParams,
  DerivationDiagnostics,
  ParameterDeriverOptions,
  slotsPerHourFor,
} from "../../entities/TSimConfigConverter";
import { MetricsExtractor } from "./MetricsExtractor";
import { correlationT, pearsonCorrelation } from "./Stats";

export class ParameterDeriver {
  // Assumed estimate, not derived from data: a never-scaled service's capacity is only
  // bounded from below. Revisit once more measurements are available.
  private static readonly NO_SCALE_HEADROOM = 1.2;

  /** Drift below this is too small to be worth simulating; t ≥ 2 separately rules out noise. */
  private static readonly MIN_DRIFT_MS_PER_HOUR = 2.0;

  private readonly hpaTargetUtilization: number;
  private readonly hpaTolerance: number;

  constructor(options: ParameterDeriverOptions = {}) {
    this.hpaTargetUtilization = options.hpaTargetUtilization ?? 0.7;
    this.hpaTolerance         = options.hpaTolerance ?? 0.1;

    if (!(this.hpaTargetUtilization > 0 && this.hpaTargetUtilization <= 1)) {
      throw new Error(`hpaTargetUtilization must be in (0, 1], got ${this.hpaTargetUtilization}.`);
    }
    if (!(this.hpaTolerance >= 0)) {
      throw new Error(`hpaTolerance must be >= 0, got ${this.hpaTolerance}.`);
    }  }

  /**
   * Main entry point.
   * @param metricsMap - Output of MetricsExtractor.extract()
   * @returns Map keyed by "service::endpoint", same key format as MetricsExtractor
   */
  derive(
    metricsMap: Map<string, EndpointObservedMetrics>
  ): Map<string, DerivedEndpointParams> {
    const result = new Map<string, DerivedEndpointParams>();

    for (const [key, metrics] of metricsMap.entries()) {
      result.set(key, this.deriveOne(metrics));
    }

    return result;
  }

  // ─── Per-endpoint derivation ───────────────────────────────────────────────

  private deriveOne(m: EndpointObservedMetrics): DerivedEndpointParams {
    const { latencyMs, jitterMs } = this.deriveLatencyAndJitter(m);
    const errorRate  = this.deriveErrorRate(m);
    const capacity   = this.deriveCapacityPerReplica(m);

    const {
      hasDrift,
      driftRatePerSlot,
      driftMode,
      diagnostics,
    } = this.deriveDrift(m);

    return {
      service:  m.service,
      endpoint: m.endpoint,
      latencyMs,
      jitterMs,
      errorRate,
      capacityPerReplica: capacity.value,
      hasDrift,
      driftRatePerSlot,
      driftMode,
      diagnostics: {
        ...diagnostics,
        capacitySource: capacity.source,
        scaleUpCount: m.serviceScaleUps.length,
      },
    };
  }

  // ─── Individual parameter derivations ─────────────────────────────────────

  /**
   * latencyMs ← baseline p50, jitterMs ← baseline p95 − p50 (the paper's Table 8).
   * Low-load slots keep queueing delay (loadDriven's job) out of the baseline.
   * Two decimals, not whole ms: sub-millisecond services (sidecar-measured p50 ≈ 0.25ms)
   * would otherwise be lifted to 1ms and lose their jitter entirely.
   */
  private deriveLatencyAndJitter(m: EndpointObservedMetrics): { latencyMs: number; jitterMs: number } {
    const round2 = (v: number) => Math.round(v * 100) / 100;
    return {
      latencyMs: Math.max(0.01, round2(m.baselineP50Ms)),
      jitterMs: Math.max(0, round2(m.baselineP95Ms - m.baselineP50Ms)),
    };
  }

  /**
   * errorRate ← mean error rate across non-gap slots, floored so that the emitted
   * errorRatePercentage has two decimals (0.012359 → 1.23%). Returned as a 0–1 fraction.
   */
  private deriveErrorRate(m: EndpointObservedMetrics): number {
    // Epsilon absorbs float error, e.g. 0.0123 * 10000 = 122.99999999999999.
    return Math.floor(m.meanErrorRate * 10000 + 1e-9) / 10000;
  }

  /**
   * capacityPerReplica ← inverted from the real HPA.
   *
   * HPA scales up once utilisation / target exceeds 1 + tolerance, where
   * utilisation = RPS / (capacityPerReplica × replicas). So:
   *   - each scale-up: capacity ≈ RPS_scale / (replicas_before × target × (1 + tolerance)),
   *     averaged over all scale-ups;
   *   - no scale-up: utilisation never exceeded the threshold, so
   *     capacity ≥ max(RPS / replicas) / (target × (1 + tolerance)). That is only a lower
   *     bound; the estimate is bound × NO_SCALE_HEADROOM.
   *
   * Unit: requests/second per replica — duration-independent.
   */
  private deriveCapacityPerReplica(m: EndpointObservedMetrics): {
    value: number;
    source: "scale-up" | "no-scale-bound";
  } {
    const threshold = this.hpaTargetUtilization * (1 + this.hpaTolerance);

    if (m.serviceScaleUps.length > 0) {
      const estimates = m.serviceScaleUps.map(e => e.rps / (e.replicasBefore * threshold));
      const mean = estimates.reduce((s, v) => s + v, 0) / estimates.length;
      return { value: Math.max(0.01, Math.round(mean * 100) / 100), source: "scale-up" };
    }

    const estimate = m.serviceMaxRpsPerReplica / threshold * ParameterDeriver.NO_SCALE_HEADROOM;
    // Round up so the estimate never falls below the bound.
    return { value: Math.max(0.01, Math.ceil(estimate * 100 - 1e-9) / 100), source: "no-scale-bound" };
  }

  /**
   * Drift derivation.
   *
   * ── UNITS (the subtle part) ────────────────────────────────────────────────
   * MetricsExtractor regresses p50 over the slot INDEX, so `driftSlopeMsPerSlot` is
   * ms per calibration slot, whose wall-clock length depends on the CSV's sampling
   * rate. `MIN_DRIFT_MS_PER_HOUR` is in ms/HOUR. Comparing the raw
   * per-slot slope against it would make drift detection depend on sampling rate: a
   * genuine 120 ms/hour drift is only a 2 ms/slot slope at 1-minute resolution, landing
   * right on the default 2.0 threshold instead of 60× above it.
   *
   * So: normalise to ms/hour FIRST, threshold on that, and keep the per-slot rate for
   * the calibration simulation (advanceDrift runs once per slot).
   *
   * gradualDrift can only model latency getting WORSE over time (driftRate is clamped
   * >= 0 by the schema and only ever added to latencyMs — see
   * LatencySimulator.computeGradualDrift). A negative slope means latency is improving,
   * which this delay type cannot represent; treating it as "drift" would select
   * gradualDrift with driftRate forced to 0 — a no-op entry that misleadingly reports
   * "drift detected" for nothing.
   *
   * driftMode inference:
   *   - No idle stretch with traffic on both sides → "request" (connection pool /
   *     thread starvation is the more common root cause; time vs request is
   *     indistinguishable from the data alone).
   *   - Zero-traffic gaps with p50 still rising across them → "time" (e.g. memory leak).
   *   - Zero-traffic gaps with p50 falling back → "request-with-recovery".
   */
  private deriveDrift(m: EndpointObservedMetrics): {
    hasDrift: boolean;
    driftRatePerSlot: number;
    driftMode: "time" | "request" | "request-with-recovery";
    diagnostics: Omit<DerivationDiagnostics, "capacitySource" | "scaleUpCount">;
  } {
    const slotsPerHour = slotsPerHourFor(m.slotDurationSeconds);
    const rpsValues = m.slotStats.filter(s => !s.isGap).map(s => s.rps);
    const rpsCV = this.coefficientOfVariation(rpsValues);

    const baseDiagnostics = {
      rpsCoeffOfVariation: rpsCV,
    };

    // Too few slots to fit a trend to.
    if (m.slotStats.length < MetricsExtractor.MIN_SLOTS_FOR_STATS) {
      return {
        hasDrift: false,
        driftRatePerSlot: 0,
        driftMode: "request",
        diagnostics: {
          ...baseDiagnostics,
          rawDriftSlopeMsPerHour: 0,
          driftSlopeT: 0,
          isDriftPersistent: null,
          driftConfidence: "none",
          insufficientSlots: true,
        },
      };
    }

    // The ONLY value that gets thresholded, and the only one in diagnostics.
    const slopeMsPerHour = m.driftSlopeMsPerSlot * slotsPerHour;
    // The threshold says the trend is worth simulating; t ≥ 2 says it is not noise.
    // Gap slots carry p50 forward, so counting them would inflate n and t.
    const observedIdx = m.slotStats.flatMap((s, i) => (s.isGap ? [] : [i]));
    const driftSlopeT = correlationT(
      pearsonCorrelation(observedIdx, observedIdx.map(i => m.slotStats[i].p50Ms)),
      observedIdx.length - 2,
    );
    const isPositiveDrift = slopeMsPerHour > ParameterDeriver.MIN_DRIFT_MS_PER_HOUR && driftSlopeT >= 2;

    // Gap detection walks the FULL array: adjacency is the whole point.
    const isDriftPersistent = this.checkDriftPersistence(m.slotStats);

    let driftConfidence: "none" | "weak" | "strong";
    if (!isPositiveDrift) {
      driftConfidence = "none";
    } else if (m.observedSpanSeconds < 3600) {
      // A trend fitted entirely inside one hour is not evidence of an hourly trend,
      // however steep it looks — the emitted per-hour rate is pure extrapolation.
      driftConfidence = "weak";
    } else if (slopeMsPerHour < ParameterDeriver.MIN_DRIFT_MS_PER_HOUR * 3) {
      driftConfidence = "weak";
    } else {
      driftConfidence = "strong";
    }

    let driftMode: "time" | "request" | "request-with-recovery" = "request";
    if (isPositiveDrift && isDriftPersistent !== null) {
      driftMode = isDriftPersistent ? "time" : "request-with-recovery";
    }

    // Calibration unit: ms per slot, applied once per slot by advanceDrift.
    const driftRatePerSlot = isPositiveDrift
      ? Math.max(0, Math.round(m.driftSlopeMsPerSlot * 10000) / 10000)
      : 0;

    return {
      hasDrift: isPositiveDrift,
      driftRatePerSlot,
      driftMode,
      diagnostics: {
        ...baseDiagnostics,
        rawDriftSlopeMsPerHour: slopeMsPerHour,
        driftSlopeT,
        isDriftPersistent,
        driftConfidence,
        insufficientSlots: false,
      },
    };
  }

  // ─── Drift pattern analysis ────────────────────────────────────────────────

  /**
   * True when p50 does not recover across most idle stretches, i.e. latency keeps
   * growing without traffic (time-driven drift).
   *
   * Consecutive zero-RPS slots form one stretch: gap slots carry the previous p50
   * forward, so comparing inside a stretch would always look persistent. Each stretch
   * compares the last busy slot before it with the first busy slot after it; stretches
   * at either end of the window have no such pair and are skipped. null when no
   * stretch is comparable, since the data cannot tell time from request drift.
   */
  private checkDriftPersistence(slotStats: TimeSlotStats[]): boolean | null {
    let persisting = 0;
    let comparable = 0;
    let lastBusyP50: number | null = null;
    let inIdle = false;

    for (const s of slotStats) {
      if (s.rps < 0.01) {
        inIdle = true;
        continue;
      }
      if (inIdle && lastBusyP50 !== null) {
        comparable++;
        if (s.p50Ms >= lastBusyP50 * 0.95) persisting++; // 5% tolerance
      }
      inIdle = false;
      lastBusyP50 = s.p50Ms;
    }

    return comparable > 0 ? persisting / comparable >= 0.6 : null;
  }

  // ─── Math helpers ──────────────────────────────────────────────────────────

  private coefficientOfVariation(values: number[]): number {
    if (values.length === 0) return 0;
    const mean = values.reduce((s, v) => s + v, 0) / values.length;
    if (mean === 0) return 0;
    const variance = values.reduce((s, v) => s + (v - mean) ** 2, 0) / values.length;
    return Math.sqrt(variance) / mean;
  }
}
