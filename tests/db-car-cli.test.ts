import { expect, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { Database } from 'bun:sqlite'
import { encodeNode } from '../src/indexer/index.ts'
import { createCarEntry, assembleCarFile } from '../src/indexer/car.ts'
import { migrate } from '../scripts/db/migrate.ts'

const root = join(import.meta.dir, '..')
const run = (script: string, ...args: string[]) =>
  Bun.spawnSync([process.execPath, `scripts/db/${script}.ts`, ...args], { cwd: root })

test('CAR CLIs reject malformed flags before opening or creating databases', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dag-car-cli-'))
  try {
    const car = join(dir, 'block.car')
    writeFileSync(car, 'not a CAR')
    const invalid: [string, string[]][] = [
      ['car-import', [car, '--out-dir', '--from']],
      ['car-import', [car, '--out-dir', dir, '--out-dir', dir]],
      ['car-import', [car, '--out-dir', dir, '--typo']],
      ['car-import', [car, car, '--out-dir', dir]],
      ['car-export', ['--from', '10', '--to', '9', '--out-dir', dir]],
      ['car-export', ['--from', '1', '--from', '2', '--out-dir', dir]],
      ['car-export', ['--out-dir', '--from']],
      ['car-export', ['--unknown']],
    ]
    for (const [script, args] of invalid) {
      const result = run(script, ...args)
      expect(result.exitCode).not.toBe(0)
    }
    expect(existsSync(join(dir, 'dag-tacit.sqlite'))).toBe(false)
    expect(existsSync(join(dir, 'backup.sqlite'))).toBe(false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('existing unmigrated database refuses CAR import before migration without explicit consent', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dag-car-import-'))
  try {
    const block = encodeNode({
      height: 948242, hash: new Uint8Array(32), parent: null, block: 0, tx: 0,
      time: 42, txs: [], v: 1,
    })
    const car = join(dir, 'block.car')
    writeFileSync(car, assembleCarFile(block.cid, [block].map(entry => createCarEntry(entry.cid, entry.bytes))))
    const db = new Database(join(dir, 'dag-tacit.sqlite'))
    try {
      db.run('CREATE TABLE blocks (height INTEGER PRIMARY KEY, hash TEXT)')
      db.run("INSERT INTO blocks (height, hash) VALUES (948242, 'existing')")
    } finally { db.close() }
    const result = run('car-import', car, '--out-dir', dir)
    expect(result.exitCode).not.toBe(0)
    expect(result.stderr.toString()).toContain('--migrate')
    const unchanged = new Database(join(dir, 'dag-tacit.sqlite'))
    try {
      expect(unchanged.prepare('SELECT hash FROM blocks WHERE height = 948242').get()).toEqual({ hash: 'existing' })
      expect(unchanged.prepare("SELECT name FROM sqlite_master WHERE name = '__dag_migrations'").get()).toBeNull()
      expect(unchanged.prepare('PRAGMA table_info(blocks)').all()).toHaveLength(2)
    } finally { unchanged.close() }
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('existing migrated database imports a CAR with explicit --migrate consent', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dag-car-migrated-'))
  try {
    const block = encodeNode({
      height: 948242, hash: new Uint8Array(32), parent: null, block: 0, tx: 0,
      time: 42, txs: [], v: 1,
    })
    const car = join(dir, 'block.car')
    writeFileSync(car, assembleCarFile(block.cid, [block].map(entry => createCarEntry(entry.cid, entry.bytes))))
    const db = new Database(join(dir, 'dag-tacit.sqlite'))
    try {
      migrate(db)
      db.run("INSERT INTO blocks (height, hash, time, block, tx) VALUES (1, 'existing', 42, 0, 0)")
    } finally { db.close() }
    const result = run('car-import', car, '--out-dir', dir, '--migrate')
    expect(result.exitCode).toBe(0)
    const updated = new Database(join(dir, 'dag-tacit.sqlite'))
    try {
      expect(updated.prepare('SELECT count(*) AS n FROM blocks').get()).toEqual({ n: 2 })
      expect(updated.prepare('SELECT hash FROM blocks WHERE height = 1').get()).toEqual({ hash: 'existing' })
      expect(updated.prepare('SELECT dag_complete, dag_cid FROM blocks WHERE height = 948242').get())
        .toEqual({ dag_complete: 1, dag_cid: block.cid.toString() })
    } finally { updated.close() }
  } finally { rmSync(dir, { recursive: true, force: true }) }
})
