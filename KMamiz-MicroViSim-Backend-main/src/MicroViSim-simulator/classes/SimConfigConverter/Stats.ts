/** Shared statistics for the Auto-Converter's pattern detection. */

export function pearsonCorrelation(x: number[], y: number[]): number {
    const n = Math.min(x.length, y.length);
    if (n < 2) return 0;

    const meanX = x.slice(0, n).reduce((s, v) => s + v, 0) / n;
    const meanY = y.slice(0, n).reduce((s, v) => s + v, 0) / n;

    let num = 0, denX = 0, denY = 0;
    for (let i = 0; i < n; i++) {
        const dx = x[i] - meanX;
        const dy = y[i] - meanY;
        num += dx * dy;
        denX += dx * dx;
        denY += dy * dy;
    }

    const den = Math.sqrt(denX * denY);
    return den === 0 ? 0 : num / den;
}

/**
 * Significance of a correlation: t = r·√df / √(1 − r²), with df = n − 2 for a plain
 * correlation and one fewer per controlled variable. t ≥ 2 is ≈95% confidence.
 */
export function correlationT(r: number, df: number): number {
    if (df <= 0) return 0;
    return 1 - r ** 2 <= 0 ? Math.sign(r) * Infinity : r * Math.sqrt(df) / Math.sqrt(1 - r ** 2);
}

/** Whether y rises with x beyond what noise explains (r > 0, t ≥ 2). */
export function risesWith(x: number[], y: number[]): boolean {
    const r = pearsonCorrelation(x, y);
    return r > 0 && correlationT(r, x.length - 2) >= 2;
}

/**
 * How many leading values are warm-up, by MSER: the cut that minimises the squared standard
 * error of the remaining mean. Dropping unstable values lowers the variance, dropping stable
 * ones only lowers n, so the data picks the cut and no threshold is needed.
 *
 * At most half is cut, because a short remainder can look steady by chance. A rising trend is
 * load or drift rather than warm-up, so the cut only stands if it is higher than what remains.
 */
export function warmupLength(values: number[], minRemaining: number): number {
    const maxCut = Math.min(Math.floor(values.length / 2), values.length - minRemaining);
    let cut = 0, lowest = Infinity;
    for (let d = 0; d <= maxCut; d++) {
        const rest = values.slice(d);
        const mean = rest.reduce((s, v) => s + v, 0) / rest.length;
        const squaredError = rest.reduce((s, v) => s + (v - mean) ** 2, 0) / rest.length ** 2;
        // Tolerance keeps float noise on constant data from winning.
        if (squaredError < lowest - 1e-12) {
            lowest = squaredError;
            cut = d;
        }
    }
    return cut > 0 && median(values.slice(0, cut)) > median(values.slice(cut)) ? cut : 0;
}

/** Slots whose RPS is between minRatio× and 2× the given one, so latency can be compared at like load. */
export function similarLoadSlots<T extends { rps: number }>(slots: T[], rps: number, minRatio = 0.5): T[] {
    return slots.filter(s => s.rps >= rps * minRatio && s.rps <= rps * 2);
}

export function median(values: number[]): number {
    if (values.length === 0) return 0;
    const sorted = [...values].sort((a, b) => a - b);
    const mid = Math.floor(sorted.length / 2);
    return sorted.length % 2 === 0 ? (sorted[mid - 1] + sorted[mid]) / 2 : sorted[mid];
}
