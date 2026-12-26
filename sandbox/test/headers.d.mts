export declare function playerCsp(host: string | undefined): string;
export declare const FAIL_CLOSED_CSP: string;
export declare function isNameable(host: string | undefined): boolean;
export declare function requestHost(headers: Record<string, string | string[] | undefined>): string | undefined;
export declare function playerHeaders(path: string, host: string | undefined): Record<string, string>;
export declare function isImmutable(path: string): boolean;
export declare function nginxPath(rawPath: string): string | null;
