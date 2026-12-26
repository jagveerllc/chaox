export declare function markerApplies(marker: string, python: string): boolean;
export declare function requiredNames(requires: string[], python: string): string[];
export declare function pyodideLockFor(lock: object): { info: { python: string }; packages: Record<string, unknown> };
