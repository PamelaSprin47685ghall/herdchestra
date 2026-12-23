export declare function activate(pi: unknown): unknown;
export declare function fresh(): unknown;
export declare function score(p: number, truth: boolean): { entropy: number; surprise: number; brier: number };
export declare function evaluatePhi(source: string, sample: unknown): boolean | number | string | null;
