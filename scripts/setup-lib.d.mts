// Types for setup-lib.mjs, so the tests type-check.
export declare const MIN_NODE: [number, number];
export declare function nodeOk(version: string): boolean;
export declare function nameProblem(name: string): string | null;
export declare function tomlName(toml: string): string | null;
export declare function withName(toml: string, name: string): string;
export declare function hasGeminiSecret(json: string): boolean;
export declare function deployedUrl(ndjson: string): string | null;
export declare function checkGeminiKey(key: string, fetchFn?: typeof fetch, base?: string): Promise<"ok" | "bad" | "offline">;
export declare function isPocketAi(url: string, fetchFn?: typeof fetch): Promise<boolean>;
