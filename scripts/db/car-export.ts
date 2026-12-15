#!/usr/bin/env bun
import { existsSync, readFileSync, mkdirSync, writeFileSync } from 'node:fs'
import { resolve, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Database } from 'bun:sqlite'
import { loadArchivedBlock } from './archive.ts'
import { encodeArchiveCar } from '../../src/validator/index.ts'
import { utcDay } from '../utils.ts'

/** Existing exports must match the DB's canonical serialization, including entry order. */
export function assertCanonicalCar(existing: Uint8Array, canonical: Uint8Array, path: string): void {
  if (existing.length !== canonical.length || !existing.every((byte, index) => byte === canonical[index])) {
    throw new Error(`Existing CAR differs from canonical DB export: ${path}`)
  }
}

/** Materialize the entire export against one SQLite read snapshot before writing files. */
export function selectSnapshot<T>(
  db: Database,
  from: number | undefined,
  to: number | undefined,
  load: (height: number) => T,
): T[] {
  db.exec('BEGIN')
  try {
    const selected = db.query('SELECT height FROM blocks WHERE height >= ? AND height <= ? ORDER BY height')
      .all(from ?? 0, to ?? Number.MAX_SAFE_INTEGER) as { height: number }[]
    const result = selected.map(({ height }) => load(height))
    db.exec('COMMIT')
    return result
  } catch (error) {
    db.exec('ROLLBACK')
    throw error
  }
}

if (import.meta.main) {
const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const args = process.argv.slice(2)
if (args.includes('--help') || args.includes('-h')) {
  console.log('Usage: bun run db:car-export [--from <height>] [--to <height>] [--out-dir <directory>]\nExports only complete CID-verified archival DB rows to single-Block-root CARs. No raw JSON needed.')
  process.exit(0)
}
if (args.includes('--force')) throw new Error('--force is not supported: existing archival CARs are never overwritten')
for (const arg of args) {
  if (arg.startsWith('-') && !['--from', '--to', '--out-dir'].includes(arg)) throw new Error(`Unknown option: ${arg}`)
}
const allowedValues = new Set<number>()
for (const [index, arg] of args.entries()) {
  if (!['--from', '--to', '--out-dir'].includes(arg)) continue
  if (args[index + 1] && !args[index + 1].startsWith('-')) allowedValues.add(index + 1)
}
if (args.some((arg, index) => !arg.startsWith('-') && !allowedValues.has(index))) {
  throw new Error('Unexpected positional argument')
}
function flag(name: string): string | undefined {
  const i = args.indexOf(name)
  if (i < 0) return undefined
  if (args.lastIndexOf(name) !== i) throw new Error(`Duplicate ${name}`)
  if (!args[i + 1] || args[i + 1].startsWith('-')) throw new Error(`${name} requires a value`)
  return args[i + 1]
}
function height(name: string): number | undefined {
  const value = flag(name)
  if (value === undefined) return undefined
  if (!/^(0|[1-9]\d*)$/.test(value) || !Number.isSafeInteger(Number(value))) throw new Error(`Invalid ${name}`)
  return Number(value)
}
const from = height('--from')
const to = height('--to')
if (from !== undefined && to !== undefined && from > to) throw new Error('--from must not exceed --to')
const outDir = resolve(flag('--out-dir') ?? resolve(root, 'out/sqlite'))
const dbPath = resolve(outDir, 'dag-tacit.sqlite')
if (!existsSync(dbPath)) throw new Error(`Database not found: ${dbPath}`)
const db = new Database(dbPath, { readonly: true })
try {
  const selected = selectSnapshot(db, from, to, (blockHeight) => {
    const archived = loadArchivedBlock(db, blockHeight)
    return { blockHeight, bytes: encodeArchiveCar(archived), day: utcDay(archived.node.time), cid: archived.cid }
  })
  let count = 0
  for (const { blockHeight, bytes, day, cid } of selected) {
    const path = resolve(outDir, 'car/blocks', day, `dag-tacit-${cid}-${blockHeight}.car`)
    if (existsSync(path)) {
      assertCanonicalCar(readFileSync(path), bytes, path)
      continue
    }
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, bytes, { flag: 'wx' })
    count++
  }
  console.log(`Exported ${count} archival Block CARs from SQLite`)
} finally {
  db.close()
}
}
