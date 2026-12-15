declare module 'bun:test' {
  export function describe(label: string, fn: () => void): void
  export function test(label: string, fn: () => void | Promise<void>): void
  export namespace test {
    export function skipIf(condition: boolean): (label: string, fn: () => void | Promise<void>) => void
  }
  interface Matchers {
    toBe(expected: unknown): void
    toBeNull(): void
    toBeDefined(): void
    toBeUndefined(): void
    toBeTruthy(): void
    toBeInstanceOf(constructor: unknown): void
    toBeGreaterThan(n: number): void
    toBeGreaterThanOrEqual(n: number): void
    toBeLessThan(n: number): void
    toBeLessThanOrEqual(n: number): void
    toBeCloseTo(expected: number, digits?: number): void
    toEqual(expected: unknown): void
    toContain(expected: unknown): void
    toMatch(expected: string | RegExp): void
    toMatchObject(expected: unknown): void
    toEndWith(expected: string): void
    toHaveLength(n: number): void
    toThrow(expected?: string | RegExp | ErrorConstructor): void
    readonly not: Matchers
    readonly resolves: Matchers
    readonly rejects: Matchers
  }
  export const expect: <T>(value: T) => Matchers
}

declare module 'bun:sqlite' {
  export interface Statement {
    run(...params: unknown[]): { lastInsertRowid: number | bigint; changes: number }
    get(...params: unknown[]): unknown
    all(...params: unknown[]): unknown[]
  }
  export class Database {
    constructor(path?: string, options?: { readonly?: boolean; create?: boolean })
    run(sql: string, ...params: unknown[]): { lastInsertRowid: number | bigint; changes: number }
    prepare(sql: string): Statement
    query(sql: string): Statement
    exec(sql: string): void
    close(): void
  }
}

declare const Bun: {
  file(path: string): { arrayBuffer(): Promise<ArrayBuffer>; size: number; text(): Promise<string> }
  spawnSync(
    cmd: string[],
    options?: { cwd?: string; env?: Record<string, string | undefined>; stdio?: 'pipe' | 'inherit' | 'ignore' },
  ): { exitCode: number; stdout: Buffer; stderr: Buffer }
}

interface ImportMeta {
  readonly dir: string
  readonly main: boolean
}
