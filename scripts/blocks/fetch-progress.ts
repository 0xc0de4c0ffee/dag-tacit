/** A failed block must block all later commits; otherwise scanned_to skips it forever. */
export function nextFetchedBlock<T>(
  completed: ReadonlyMap<number, { result: T | null; error?: Error }>,
  height: number,
): { kind: 'waiting' } | { kind: 'failed'; error: Error } |
  { kind: 'ready'; result: T | null } {
  const entry = completed.get(height)
  if (!entry) return { kind: 'waiting' }
  if (entry.error) return { kind: 'failed', error: entry.error }
  return { kind: 'ready', result: entry.result }
}
