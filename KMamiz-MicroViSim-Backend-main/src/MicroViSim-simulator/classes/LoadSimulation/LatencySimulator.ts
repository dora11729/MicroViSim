import { TSimulationEndpointDelay } from "../../entities/TSimConfigLoadSimulation";
import SimulationRandom from "../SimulationRandom";

export default class LatencySimulator {
    private random = SimulationRandom.getInstance();

    // AR(1) 狀態：記錄每個 endpoint 的上一個 epsilon
    private epsilonState = new Map<string, number>();

    // key: serviceName
    private spikeActiveState = new Map<string, boolean>();
    private spikeRemainingSlots = new Map<string, number>();


    /**
     * latencyMs is the median (p50) and latencyMs + jitterMs the p95, matching how the
     * Converter derives them from measured percentiles. 1.645 is the standard normal's p95 z.
     */
    private toLogNormalParams(median: number, jitter: number): { mu: number; sigma: number } {
        return { mu: Math.log(median), sigma: Math.log(1 + jitter / median) / 1.645 };
    }

    /**
     * Use AR(1) process to smooth the random noise (epsilon) for more realistic latency simulation.
     */
    private applyAR1(endpointName: string, epsilon: number, phi = 0.7): number {
        const prev = this.epsilonState.get(endpointName) ?? 0;
        const next = phi * prev + epsilon * Math.sqrt(1 - phi ** 2);
        this.epsilonState.set(endpointName, next);
        return next;
    }


    /**
     * 主入口：根據 delay 設定和當前 requestCount 計算這次請求的 latency
     */
    computeLatency(
        endpointName: string,
        serviceName: string,
        delays: TSimulationEndpointDelay[],
        maxLatencyMs: number,
        requestCount: number,
        capacity: number
    ): number {
        let total = 0;

        for (const delay of delays) {
            switch (delay.type) {
                case "jitter":
                    total += this.sampleLogNormal(endpointName, delay.latencyMs, delay.jitterMs);
                    break;
                case "gradualDrift":
                    total += this.computeGradualDrift(endpointName, delay);
                    break;
                case "loadDriven":
                    total += this.computeLoadDriven(endpointName, delay, requestCount, capacity);
                    break;
                case "spike":
                    total += this.computeSpike(endpointName, serviceName, delay, total);
                    break;
            }
        }

        return maxLatencyMs > 0 ? Math.min(total, maxLatencyMs) : total;
    }

    private sampleLogNormal(
        endpointName: string,
        median: number,
        jitter: number,
        isSmoothed: boolean = true
    ): number {
        if (median <= 0) return 0;
        const { mu, sigma } = this.toLogNormalParams(median, Math.max(jitter, 0));
        // 取樣一個標準常態 epsilon，再套 AR(1)
        const rawEpsilon = (Math.sqrt(-2 * Math.log(this.random.next())) *
            Math.cos(2 * Math.PI * this.random.next()));

        if (!isSmoothed) {
            return Math.max(0, Math.exp(mu + sigma * rawEpsilon));
        }
        const smoothedEpsilon = this.applyAR1(endpointName, rawEpsilon);
        return Math.max(0, Math.exp(mu + sigma * smoothedEpsilon));
    }

    advanceSpike(serviceName: string, spikeProbability: number, spikeDuration: number): void {
        if (!this.spikeActiveState.has(serviceName)) {
            this.spikeActiveState.set(serviceName, false);
            this.spikeRemainingSlots.set(serviceName, 0);
        }
        
        const remaining = this.spikeRemainingSlots.get(serviceName) ?? 0;

        if (remaining > 0) {
            // keep spike
            this.spikeActiveState.set(serviceName, true);
            this.spikeRemainingSlots.set(serviceName, remaining - 1);
        } else if (!this.spikeActiveState.get(serviceName) && this.random.next() < spikeProbability) {
            // trigger new spike
            this.spikeActiveState.set(serviceName, true);
            this.spikeRemainingSlots.set(serviceName, spikeDuration - 1);
        } else {
            // no spike
            this.spikeActiveState.set(serviceName, false);
        }
    }

    private computeSpike(
        endpointName: string,
        serviceName: string,
        delay: TSimulationEndpointDelay,
        baseLatency: number = 0
    ): number {
        if (delay.type !== "spike") return 0;
        const { latencyMs, jitterMs, spikeMagnitude } = delay;

        const isActive = this.spikeActiveState.get(serviceName) ?? false;
        const effectiveBase = latencyMs > 0 ? latencyMs : baseLatency;

        if (isActive) {
            return this.sampleLogNormal(endpointName, effectiveBase * spikeMagnitude, jitterMs, false);
        }
        return this.sampleLogNormal(endpointName, latencyMs, jitterMs);
    }

    private driftAccumulator = new Map<string, number>();

    resetDrift(): void {
        this.driftAccumulator.clear();
    }

    advanceDrift(
        endpointName: string, 
        driftRate: number,
        requestCount: number,
        driftMode: string,  // "time" | "request" | "request-with-recovery"
        recoveryRate: number,
    ): void {
        const prev = this.driftAccumulator.get(endpointName) ?? 0;
        
        if (driftMode === "time") {
            // 不管流量，每 slot 固定累積
            this.driftAccumulator.set(endpointName, prev + driftRate);
        } else if (driftMode === "request" && requestCount > 0) {
            // 有流量累積，無流量凍結
            this.driftAccumulator.set(endpointName, prev + driftRate);
        } else {
            // 有流量累積，無流量緩慢回退
            if (requestCount > 0) {
                this.driftAccumulator.set(endpointName, prev + driftRate);
            } else {
                this.driftAccumulator.set(
                    endpointName,
                    Math.max(0, prev - recoveryRate)
                );
            }
        }
    }

    private computeGradualDrift(
        endpointName: string,
        delay: TSimulationEndpointDelay,
    ): number {
        if (delay.type !== "gradualDrift") return 0;
        const { latencyMs, jitterMs } = delay;

        const accumulated = this.driftAccumulator.get(endpointName) ?? 0;

        const driftedLatency = latencyMs + accumulated;

        return this.sampleLogNormal(endpointName, driftedLatency, jitterMs);
    }

    private computeLoadDriven(
        endpointName: string,
        delay: TSimulationEndpointDelay,
        requestCount: number,
        capacity: number,
    ): number {
        const { latencyMs, jitterMs } = delay;

        const capacityPerHour = capacity * 3600;
        const rho = Math.min(requestCount / capacityPerHour, 0.95);

        const loadFactor = 1 / (1 - rho);

        const driftedLatency = latencyMs * loadFactor;
        return this.sampleLogNormal(endpointName, driftedLatency, jitterMs);
    }
}