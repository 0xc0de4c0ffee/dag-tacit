#!/usr/bin/env bun
import { readFileSync, existsSync, mkdirSync } from 'fs'
import { resolve, dirname } from 'path'
import { fileURLToPath } from 'url'
import { createHash } from 'crypto'
import { Database } from 'bun:sqlite'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const MIGRATIONS_DIR = resolve(ROOT, 'drizzle')
const JOURNAL = resolve(MIGRATIONS_DIR, 'meta', '_journal.json')

function statements(sql: string): string[] {
  return sql.split('--> statement-breakpoint').map(s => s.trim()).filter(Boolean)
}

function objects(db: Database): Map<string, string> {
  const rows = db.prepare("SELECT name, type, sql FROM sqlite_master WHERE type IN ('table','index') AND name NOT LIKE 'sqlite_%' AND name != '__dag_migrations' AND sql IS NOT NULL").all() as { name: string; type: string; sql: string }[]
  return new Map(rows.map(row => [`${row.type}:${row.name}`, row.sql.replace(/\s+/g, ' ').replace(/\s*([(),])\s*/g, '$1').replace(/[`"\[\]]/g, '').toLowerCase()]))
}

function matchesBaseline(db: Database, sql: string): boolean {
  const expected = new Database(':memory:')
  try {
    for (const statement of statements(sql)) expected.run(statement)
    const actual = objects(db)
    const baseline = objects(expected)
    return actual.size === baseline.size && [...baseline].every(([key, value]) => actual.get(key) === value)
  } finally {
    expected.close()
  }
}

export function migrate(db: Database, dir = MIGRATIONS_DIR): void {
  const journal = JSON.parse(readFileSync(resolve(dir, 'meta', '_journal.json'), 'utf8')) as { entries: { tag: string }[] }
  if (!Array.isArray(journal.entries) || !journal.entries.length) throw new Error('Migration journal has no entries')
  const migrations = journal.entries.map(({ tag }) => {
    if (!/^[\w-]+$/.test(tag)) throw new Error(`Invalid migration tag: ${tag}`)
    const sql = readFileSync(resolve(dir, `${tag}.sql`), 'utf8')
    return { tag, sql, hash: createHash('sha256').update(sql).digest('hex') }
  })
  if (new Set(migrations.map(m => m.tag)).size !== migrations.length) throw new Error('Duplicate migration tags')

  db.run('BEGIN IMMEDIATE')
  try {
    const hasHistory = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='__dag_migrations'").get()
    const existing = objects(db)
    if (!hasHistory && existing.size) {
      if (!matchesBaseline(db, migrations[0]!.sql)) {
        throw new Error('Existing database does not match baseline migration; manual review required (no changes made)')
      }
    }
    db.run('CREATE TABLE IF NOT EXISTS __dag_migrations (tag TEXT PRIMARY KEY NOT NULL, hash TEXT NOT NULL, applied_at INTEGER NOT NULL)')
    if (!hasHistory && existing.size) {
      db.prepare('INSERT INTO __dag_migrations (tag, hash, applied_at) VALUES (?, ?, ?)').run(migrations[0]!.tag, migrations[0]!.hash, Date.now())
      console.log(`  ✓ ${migrations[0]!.tag} (verified existing schema)`)
    }
    const applied = db.prepare('SELECT tag, hash FROM __dag_migrations').all() as { tag: string; hash: string }[]
    for (const row of applied) {
      const migration = migrations.find(m => m.tag === row.tag)
      if (!migration || migration.hash !== row.hash) throw new Error(`Unknown or modified applied migration: ${row.tag}`)
    }
    for (const migration of migrations) {
      if (applied.some(row => row.tag === migration.tag)) continue
      for (const statement of statements(migration.sql)) db.run(statement)
      db.prepare('INSERT INTO __dag_migrations (tag, hash, applied_at) VALUES (?, ?, ?)').run(migration.tag, migration.hash, Date.now())
      console.log(`  ✓ ${migration.tag}`)
    }
    db.run('COMMIT')
  } catch (error) {
    db.run('ROLLBACK')
    throw error
  }
}

if (import.meta.main) {
  const args = process.argv.slice(2)
  if (args.includes('--force')) throw new Error('--force is not supported: migrations never drop or reset existing data')
  const index = args.indexOf('--out-dir')
  if (index >= 0 && !args[index + 1]) throw new Error('--out-dir requires a path')
  const outDir = index >= 0 ? resolve(args[index + 1]!) : resolve(ROOT, 'out', 'sqlite')
  if (!existsSync(JOURNAL)) throw new Error('Migration journal missing; generate migrations separately before migrating')
  mkdirSync(outDir, { recursive: true })
  const db = new Database(resolve(outDir, 'dag-tacit.sqlite'))
  try {
    db.run('PRAGMA foreign_keys = ON')
    migrate(db)
  } finally {
    db.close()
  }
}
