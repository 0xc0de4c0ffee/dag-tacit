declare module 'bun:test' {
  export function beforeAll(fn: () => void | Promise<void>): void
  export function afterAll(fn: () => void | Promise<void>): void
  export function describe(label: string, fn: () => void): void
  export function test(label: string, fn: () => void | Promise<void>): void
  export const expect: <T>(value: T) => {
    toBe(expected: unknown): void
    toBeNull(): void
    toBeGreaterThan(expected: number): void
    toBeGreaterThanOrEqual(expected: number): void
    toEqual(expected: unknown): void
    toHaveLength(expected: number): void
    not: {
      toBeNull(): void
      toBe(expected: unknown): void
    }
  }
}
