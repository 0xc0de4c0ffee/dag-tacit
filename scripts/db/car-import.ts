#!/usr/bin/env bun
import { readFileSync, existsSync, mkdirSync } from 'node:fs'
import { resolve, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Database } from 'bun:sqlite'
import { decodeArchiveCar } from './archive.ts'
import { storeArchivedBlock } from './archive.ts'
import { migrate } from './migrate.ts'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const args = process.argv.slice(2)
const outIndex = args.indexOf('--out-dir')
if (args.includes('--help') || args.includes('-h')) {
  console.log('Usage: bun run db:car-import <block.car> [--out-dir <directory>] [--migrate]\nImports one CID-verified Block-root CAR into the archival SQLite schema. Existing unmigrated databases require --migrate consent. CID verification does not establish Tacit protocol acceptance.')
  process.exit(0)
}
if (args.includes('--force')) throw new Error('--force is not supported: conflicting archival records are never overwritten')
if (args.some(arg => arg.startsWith('-') && arg !== '--out-dir' && arg !== '--migrate')) throw new Error('Unknown option')
if (args.filter(arg => arg === '--out-dir').length > 1) throw new Error('Duplicate --out-dir')
if (args.filter(arg => arg === '--migrate').length > 1) throw new Error('Duplicate --migrate')
if (outIndex >= 0 && (!args[outIndex + 1] || args[outIndex + 1].startsWith('-'))) throw new Error('--out-dir requires a directory')
const positional = args.filter((arg, index) => !arg.startsWith('-') && index !== outIndex + 1)
if (positional.length !== 1) throw new Error('Expected exactly one Block-root CAR file')
const path = positional[0]
if (!path || !existsSync(path)) throw new Error('Provide an existing single-Block-root CAR file')
const outDir = outIndex >= 0 ? resolve(args[outIndex + 1]!) : resolve(root, 'out/sqlite')

// Verify the complete reachable CAR before touching any database.
const archived = await decodeArchiveCar(readFileSync(path))
mkdirSync(outDir, { recursive: true })
const dbPath = resolve(outDir, 'dag-tacit.sqlite')
const existingDb = existsSync(dbPath)
const db = new Database(dbPath)
try {
  db.run('PRAGMA foreign_keys = ON')
  if (existingDb && !args.includes('--migrate')) {
    const history = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = '__dag_migrations'").get()
    if (!history) throw new Error('Existing unmigrated database: pass --migrate to consent to schema changes')
    const journal = JSON.parse(readFileSync(resolve(root, 'drizzle/meta/_journal.json'), 'utf8')) as { entries: { tag: string }[] }
    if (!Array.isArray(journal.entries) || !journal.entries.length ||
      journal.entries.some(entry => typeof entry.tag !== 'string' || !/^[\w-]+$/.test(entry.tag))) {
      throw new Error('Invalid migration journal')
    }
    const applied = new Set((db.prepare('SELECT tag FROM __dag_migrations').all() as { tag: string }[]).map(row => row.tag))
    if (journal.entries.some(entry => !applied.has(entry.tag))) {
      throw new Error('Existing database has pending migrations: pass --migrate to consent to schema changes')
    }
  }
  migrate(db)
  storeArchivedBlock(db, archived)
  console.log(`Archived block #${archived.node.height}: ${archived.cid} (${archived.txs.length} transactions)`)
} finally {
  db.close()
}
