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
