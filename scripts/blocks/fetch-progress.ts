import { existsSync, lstatSync, readdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'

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

/** Capture indexes are sparse. Replay gaps after the last confirmed Tacit block. */
export async function replayHeight(
  blocks: readonly { height: number; hash: string }[],
  start: number,
  mismatchedTip: number,
  depth: number,
  canonicalHash: (height: number) => Promise<string>,
): Promise<number> {
  if (!Number.isSafeInteger(depth) || depth < 1) throw new Error('Invalid REORG_DEPTH')
  const candidates = blocks.filter(b => b.height < mismatchedTip && b.height >= start)
    .sort((a, b) => b.height - a.height)
  const matches = async (i: number): Promise<boolean> => {
    const block = candidates[i]!
    return block.hash.toLowerCase() === await canonicalHash(block.height)
  }
  let lo = 0
  while (lo < candidates.length && lo < depth) {
    if (await matches(lo)) return candidates[lo]!.height + 1
    lo++
  }
  // Older blocks on the captured chain share a common prefix with the active chain.
  let hi = candidates.length
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2)
    if (await matches(mid)) hi = mid
    else lo = mid + 1
  }
  return lo === candidates.length ? start : candidates[lo]!.height + 1
}

/** Aggregate endpoints are heights, so a replacement chain can reuse an orphan's filename. */
export function invalidateCarOutputs(root: string, cutoff: number): void {
  const clear = (dir: string, dated: boolean): void => {
    if (!existsSync(dir) || !lstatSync(dir).isDirectory()) return
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const file = join(dir, entry.name)
      if (dated && entry.isDirectory() && /^\d{4}-\d{2}-\d{2}$/.test(entry.name)) {
        clear(file, false)
      } else if (entry.isFile()) {
        const match = /^dag-tacit-\d+-(?:\d+-\d+-)?(\d+)\.car$/.exec(entry.name)
        if (match && Number(match[1]) >= cutoff) rmSync(file)
      }
    }
  }
  for (const sub of ['range', 'daily']) {
    const dir = join(root, sub)
    if (!existsSync(dir) || !lstatSync(dir).isDirectory()) continue
    clear(dir, sub === 'daily')
    rmSync(join(dir, 'index.json'), { force: true })
  }
  rmSync(join(root, 'index.json'), { force: true })
}
