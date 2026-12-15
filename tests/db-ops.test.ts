import { describe, expect, test } from 'bun:test'
import { Database } from 'bun:sqlite'
import { sha256 } from '@noble/hashes/sha2'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { processBlock } from '../src/indexer/index.ts'
import { buildBlockCarFile } from '../src/indexer/car.ts'
import { decodeArchiveCar } from '../scripts/db/archive.ts'
import { storeArchivedBlock } from '../scripts/db/archive.ts'
import { loadArchivedBlock } from '../scripts/db/archive.ts'
import { migrate } from '../scripts/db/migrate.ts'
import { reconcileIndexedArtifacts } from '../scripts/db/reconcile-core.ts'
import type { BitcoinBlock } from '../src/common/index.ts'

describe('SQLite import output-role classification', () => {
  test('new SQLite imports classify 0x3D variable-trade notes at vout 0 and 2 only', () => {
    const dir = mkdtempSync(join(tmpdir(), 'dag-atomic-roles-'))
    try {
      const payload = new Uint8Array(99 + 41 * 2 + 2)
      payload[0] = 0x3d
      payload[33] = 1
      payload[98] = 2
      const script = `20${'11'.repeat(32)}ac006305544143495401014c${payload.length.toString(16).padStart(2, '0')}${Buffer.from(payload).toString('hex')}68`
      const raw = {
        height: 948242, hash: 'ab'.repeat(32), time: 1778117538,
        tx_count: 2, tacit_count: 1,
        txs: [{
          tx_index: 1, txid: 'cd'.repeat(32), version: 2, locktime: 0, fee: 0,
          vin: [{ txid: 'ef'.repeat(32), vout: 0, sequence: 0xffffffff,
            prevout: { value: 0.0001, scriptPubKey: { hex: '5120' + '11'.repeat(32) } },
            txinwitness: ['11'.repeat(64), script, `c0${'22'.repeat(32)}`] }],
          vout: Array.from({ length: 4 }, (_, n) => ({ n, value: 0, scriptPubKey: { hex: '' } })),
        }],
      }
      writeFileSync(join(dir, 'index.json'), JSON.stringify({ blocks: [
        { height: raw.height, hash: raw.hash, time: raw.time, tacit_block: 0, tacit_count: 1, file: 'block.json' },
      ] }))
      writeFileSync(join(dir, 'block.json'), JSON.stringify(raw))
      const dbDir = join(dir, 'db')
      const result = Bun.spawnSync([process.execPath, 'scripts/db/import.ts', '--out-dir', dbDir, '--blocks-dir', dir],
        { cwd: join(import.meta.dir, '..') })
      expect(result.exitCode).toBe(0)
      const db = new Database(join(dbDir, 'dag-tacit.sqlite'), { readonly: true })
      try {
        const roles = db.query('SELECT vout_index, is_tacit FROM vouts ORDER BY vout_index').all()
        expect(roles).toEqual([
          { vout_index: 0, is_tacit: 1 }, { vout_index: 1, is_tacit: 0 },
          { vout_index: 2, is_tacit: 1 }, { vout_index: 3, is_tacit: 0 },
        ])
        const outputs = db.query('SELECT vout_index, commitment_c, encrypted_amount FROM vouts ORDER BY vout_index').all()
        expect(outputs).toEqual([
          { vout_index: 0, commitment_c: '00'.repeat(33), encrypted_amount: '00'.repeat(8) },
          { vout_index: 1, commitment_c: null, encrypted_amount: null },
          { vout_index: 2, commitment_c: '00'.repeat(33), encrypted_amount: '00'.repeat(8) },
          { vout_index: 3, commitment_c: null, encrypted_amount: null },
        ])
      } finally {
        db.close()
      }

      payload[33] = 2
      raw.txs[0].vin[0].txinwitness[1] =
        `20${'11'.repeat(32)}ac006305544143495401014c${payload.length.toString(16).padStart(2, '0')}${Buffer.from(payload).toString('hex')}68`
      writeFileSync(join(dir, 'block.json'), JSON.stringify(raw))
      const invalidDir = join(dir, 'invalid-db')
      const invalid = Bun.spawnSync([process.execPath, 'scripts/db/import.ts', '--out-dir', invalidDir, '--blocks-dir', dir],
        { cwd: join(import.meta.dir, '..') })
      expect(invalid.exitCode).toBe(0)
      const invalidDb = new Database(join(invalidDir, 'dag-tacit.sqlite'), { readonly: true })
      try {
        expect(invalidDb.query('SELECT is_tacit FROM vouts ORDER BY vout_index').all())
          .toEqual(Array.from({ length: 4 }, () => ({ is_tacit: 0 })))
      } finally {
        invalidDb.close()
      }

      payload[33] = 1
      raw.txs[0].vin[0].txinwitness[1] =
        `20${'11'.repeat(32)}ac00630554414349540101004c${payload.length.toString(16).padStart(2, '0')}${Buffer.from(payload).toString('hex')}68`
      writeFileSync(join(dir, 'block.json'), JSON.stringify(raw))
      const noncanonicalDir = join(dir, 'noncanonical-db')
      const noncanonical = Bun.spawnSync([process.execPath, 'scripts/db/import.ts', '--out-dir', noncanonicalDir, '--blocks-dir', dir],
        { cwd: join(import.meta.dir, '..') })
      expect(noncanonical.exitCode).toBe(0)
      const noncanonicalDb = new Database(join(noncanonicalDir, 'dag-tacit.sqlite'), { readonly: true })
      try {
        expect(noncanonicalDb.query('SELECT is_tacit FROM vouts ORDER BY vout_index').all())
          .toEqual(Array.from({ length: 4 }, () => ({ is_tacit: 0 })))
      } finally { noncanonicalDb.close() }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('new DB import marks LP_UNBOND vout 1 only, without guessing asset_id from farm_id', () => {
    const dir = mkdtempSync(join(tmpdir(), 'dag-lp-unbond-'))
    try {
      const payload = new Uint8Array(217)
      payload[0] = 0x36
      payload.fill(0x11, 1, 33)
      const script = `20${'22'.repeat(32)}ac006305544143495401014c${payload.length.toString(16)}${Buffer.from(payload).toString('hex')}68`
      const raw = {
        height: 948242, hash: 'ab'.repeat(32), time: 1778117538, tx_count: 2, tacit_count: 1,
        txs: [{ tx_index: 1, txid: 'cd'.repeat(32), version: 2, locktime: 0, fee: 0,
          vin: [{ txid: 'ef'.repeat(32), vout: 0, sequence: 0xffffffff,
            prevout: { value: 0.0001, scriptPubKey: { hex: '5120' + '11'.repeat(32) } },
            txinwitness: ['11'.repeat(64), script, `c0${'33'.repeat(32)}`] }],
          vout: [
            { n: 0, value: 0, scriptPubKey: { hex: `6a20${Buffer.from(sha256(payload)).toString('hex')}` } },
            { n: 1, value: 0, scriptPubKey: { hex: '51' } },
          ],
        }],
      }
      writeFileSync(join(dir, 'index.json'), JSON.stringify({ blocks: [
        { height: raw.height, hash: raw.hash, time: raw.time, tacit_block: 0, tacit_count: 1, file: 'block.json' },
      ] }))
      writeFileSync(join(dir, 'block.json'), JSON.stringify(raw))
      const dbDir = join(dir, 'db')
      const result = Bun.spawnSync([process.execPath, 'scripts/db/import.ts', '--out-dir', dbDir, '--blocks-dir', dir],
        { cwd: join(import.meta.dir, '..') })
      expect(result.exitCode).toBe(0)
      const db = new Database(join(dbDir, 'dag-tacit.sqlite'), { readonly: true })
      try {
        expect(db.query('SELECT vout_index, is_tacit, asset_id FROM vouts ORDER BY vout_index').all())
          .toEqual([
            { vout_index: 0, is_tacit: 0, asset_id: null },
            { vout_index: 1, is_tacit: 1, asset_id: null },
          ])
        expect(db.query('SELECT asset_id FROM txs').all()).toEqual([{ asset_id: null }])
      } finally { db.close() }
    } finally { rmSync(dir, { recursive: true, force: true }) }
  })
})

describe('SQLite SQL & JSON exports', () => {
  test('SQL and JSON exports retain complete archival witness and carrier records', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dag-tacit-export-'))
    const db = new Database(join(dir, 'dag-tacit.sqlite'))
    try {
      migrate(db)
      const block = JSON.parse(readFileSync(join(import.meta.dir, 'fixtures/block-948242.json'), 'utf8')) as BitcoinBlock
      const processed = processBlock(block, 0, null)!
      const archive = await decodeArchiveCar(buildBlockCarFile(processed))
      storeArchivedBlock(db, archive)
      const run = (...args: string[]) => Bun.spawnSync([process.execPath, 'scripts/db/export.ts', ...args, '--out-dir', dir], { cwd: join(import.meta.dir, '..') })
      expect(run('--sql').exitCode).toBe(0)
      expect(run('--json').exitCode).toBe(0)
      const sql = readFileSync(join(dir, 'dag-tacit-export.sql'), 'utf8')
      expect(sql).toContain('DELETE FROM "vin_witness_items";')
      expect(sql).toContain('INSERT INTO "vin_witness_items"')
      expect(sql).toContain('DELETE FROM "carrier_envelopes";')
      const json = JSON.parse(readFileSync(join(dir, 'dag-tacit-export.json'), 'utf8'))
      expect(json.vin_witness_items.length).toBeGreaterThan(0)
      expect(json.carrier_envelopes.length).toBeGreaterThan(0)
      const restored = new Database(':memory:')
      try {
        migrate(restored)
        restored.exec(sql)
        expect(loadArchivedBlock(restored, block.height).cid.equals(processed.blockCid)).toBe(true)
        expect(restored.query('SELECT count(*) AS n FROM carrier_envelopes').get()).toEqual({ n: json.carrier_envelopes.length })
      } finally {
        restored.close()
      }
    } finally {
      db.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('SQLite artifact reconciliation', () => {
  test('reconciles complete ordered archive and reports missing, orphaned and changed data without writes', () => {
    const dir = mkdtempSync(join(tmpdir(), 'dag-reconcile-'))
    const dbPath = join(dir, 'archive.sqlite')
    const indexPath = join(dir, 'index.json')
    const artifactPath = join(dir, 'block.json')
    const txid = 'ab'.repeat(32)
    const raw = {
      height: 948242, hash: 'cd'.repeat(32), tacit_count: 1,
      txs: [{ txid, tx_index: 2, version: 2, locktime: 0,
        vin: [{ txid: 'ef'.repeat(32), vout: 1, sequence: 42, txinwitness: ['00', 'aa'] }],
        vout: [{ value: 0.00000001, scriptPubKey: { hex: '51' } }],
      }],
    }
    const index = { blocks: [{ height: raw.height, hash: raw.hash, tacit_count: 1, file: 'block.json' }] }
    try {
      writeFileSync(artifactPath, JSON.stringify(raw))
      writeFileSync(indexPath, JSON.stringify(index))
      const db = new Database(dbPath)
      db.run('CREATE TABLE blocks (height INTEGER, hash TEXT, tx INTEGER)')
      db.run('CREATE TABLE txs (id INTEGER, height INTEGER, txid TEXT, "index" INTEGER, dag_position INTEGER, version INTEGER, locktime INTEGER)')
      db.run('CREATE TABLE vins (id INTEGER, tx_id INTEGER, vin_index INTEGER, txid_prev TEXT, vout_prev INTEGER, sequence INTEGER, witness_complete INTEGER)')
      db.run('CREATE TABLE vin_witness_items (vin_id INTEGER, item_index INTEGER, data_hex TEXT)')
      db.run('CREATE TABLE vouts (tx_id INTEGER, vout_index INTEGER, pubkey TEXT, value INTEGER)')
      db.run('INSERT INTO blocks VALUES (?, ?, ?)', [raw.height, raw.hash, 1])
      db.run('INSERT INTO txs VALUES (?, ?, ?, ?, ?, ?, ?)', [1, raw.height, txid, 2, 0, 2, 0])
      db.run('INSERT INTO vins VALUES (?, ?, ?, ?, ?, ?, ?)', [1, 1, 0, raw.txs[0].vin[0].txid, 1, 42, 1])
      db.run('INSERT INTO vin_witness_items VALUES (1, 0, "00"), (1, 1, "aa")')
      db.run('INSERT INTO vouts VALUES (1, 0, "51", 1)')
      db.close()
      const before = readFileSync(dbPath)
      expect(reconcileIndexedArtifacts(dbPath, dir)).toEqual({ blocks: 1, txs: 1, issues: [] })
      expect(readFileSync(dbPath)).toEqual(before)
      const cli = Bun.spawnSync([process.execPath, 'scripts/db/reconcile.ts', '--db', dbPath, '--blocks-dir', dir],
        { cwd: join(import.meta.dir, '..') })
      expect(cli.exitCode).toBe(0)
      expect(JSON.parse(new TextDecoder().decode(cli.stdout)).issues).toEqual([])
      expect(readFileSync(dbPath)).toEqual(before)

      raw.txs[0].vin[0].txinwitness.reverse()
      writeFileSync(artifactPath, JSON.stringify(raw))
      expect(reconcileIndexedArtifacts(dbPath, dir).issues).toContain(`DB witness mismatch ${txid}:0`)
      raw.txs[0].vin[0].txinwitness.reverse()
      writeFileSync(artifactPath, JSON.stringify(raw))
      const edit = new Database(dbPath)
      edit.run('INSERT INTO blocks VALUES (948243, ?, 0)', ['aa'.repeat(32)])
      edit.run('INSERT INTO txs VALUES (2, 948242, ?, 3, 1, 2, 0)', ['bb'.repeat(32)])
      edit.close()
      const issues = reconcileIndexedArtifacts(dbPath, dir).issues
      expect(issues).toContain('Orphan DB block #948243')
      expect(issues).toContain(`Orphan DB tx ${'bb'.repeat(32)} at #948242`)
      index.blocks[0].file = 'missing.json'
      writeFileSync(indexPath, JSON.stringify(index))
      expect(reconcileIndexedArtifacts(dbPath, dir).issues.some(x => x.includes('Missing or unsafe indexed artifact'))).toBe(true)
      index.blocks[0].file = '../outside.json'
      writeFileSync(indexPath, JSON.stringify(index))
      expect(reconcileIndexedArtifacts(dbPath, dir).issues.some(x => x.includes('unsafe indexed artifact'))).toBe(true)
      index.blocks[0].file = 'block.json'
      index.blocks.push({ ...index.blocks[0] })
      writeFileSync(indexPath, JSON.stringify(index))
      expect(reconcileIndexedArtifacts(dbPath, dir).issues).toContain(`Duplicate or invalid indexed height ${raw.height}`)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('incomplete database without ordered witness table reports a gap and never mutates', () => {
    const dir = mkdtempSync(join(tmpdir(), 'dag-reconcile-incomplete-'))
    const path = join(dir, 'incomplete.sqlite')
    try {
      writeFileSync(join(dir, 'index.json'), '{"blocks":[]}')
      const db = new Database(path)
      db.run('CREATE TABLE blocks (height INTEGER)')
      db.close()
      const before = readFileSync(path)
      expect(reconcileIndexedArtifacts(path, dir).issues).toContain('Missing archival DB table vin_witness_items')
      expect(readFileSync(path)).toEqual(before)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('SQLite additive migrations', () => {
  const baseline = readFileSync(resolve(import.meta.dir, '../drizzle/0000_init.sql'), 'utf8')

  function fixture() {
    const dir = mkdtempSync(join(tmpdir(), 'dag-migrate-test-'))
    const migrations = join(dir, 'drizzle')
    mkdirSync(join(migrations, 'meta'), { recursive: true })
    writeFileSync(join(migrations, '0000_init.sql'), baseline)
    writeFileSync(join(migrations, '0001_additive.sql'), 'ALTER TABLE blocks ADD COLUMN archival_note TEXT;--> statement-breakpoint\nCREATE TABLE audit_events (id INTEGER PRIMARY KEY, note TEXT);')
    const journal = JSON.stringify({ entries: [{ tag: '0000_init' }, { tag: '0001_additive' }] })
    writeFileSync(join(migrations, 'meta', '_journal.json'), journal)
    const db = new Database(join(dir, 'test.sqlite'))
    return { dir, migrations, journal, db, close() { db.close(); rmSync(dir, { recursive: true, force: true }) } }
  }

  test('fresh DB applies once, tracks history per database, and preserves journal', () => {
    const f = fixture()
    try {
      migrate(f.db, f.migrations)
      migrate(f.db, f.migrations)
      expect(f.db.prepare('SELECT count(*) AS n FROM __dag_migrations').get()).toEqual({ n: 2 })
      expect(f.db.prepare("SELECT name FROM sqlite_master WHERE name='audit_events'").get()).toBeTruthy()
      expect(readFileSync(join(f.migrations, 'meta', '_journal.json'), 'utf8')).toBe(f.journal)
      const second = new Database(':memory:')
      try {
        migrate(second, f.migrations)
        expect(second.prepare('SELECT count(*) AS n FROM __dag_migrations').get()).toEqual({ n: 2 })
      } finally { second.close() }
    } finally { f.close() }
  })

  test('verified populated matching baseline is adopted without losing rows', () => {
    const f = fixture()
    try {
      for (const sql of baseline.split('--> statement-breakpoint')) if (sql.trim()) f.db.run(sql.trim())
      f.db.run("INSERT INTO blocks (height, hash, time, block, tx) VALUES (1, 'abc', 2, 3, 0)")
      migrate(f.db, f.migrations)
      expect(f.db.prepare('SELECT hash FROM blocks WHERE height=1').get()).toEqual({ hash: 'abc' })
      expect(f.db.prepare('PRAGMA integrity_check').get()).toEqual({ integrity_check: 'ok' })
      expect(f.db.prepare('SELECT count(*) AS n FROM __dag_migrations').get()).toEqual({ n: 2 })
    } finally { f.close() }
  })

  test('partial unknown schema and failed additive SQL leave DB unchanged', () => {
    const f = fixture()
    try {
      f.db.run('CREATE TABLE blocks (height INTEGER PRIMARY KEY, hash TEXT)')
      expect(() => migrate(f.db, f.migrations)).toThrow('manual review')
      expect(f.db.prepare("SELECT name FROM sqlite_master WHERE name='__dag_migrations'").get()).toBeNull()
      f.db.run('DROP TABLE blocks')
      writeFileSync(join(f.migrations, '0001_additive.sql'), 'ALTER TABLE blocks ADD COLUMN archival_note TEXT;--> statement-breakpoint\nINVALID SQL')
      expect(() => migrate(f.db, f.migrations)).toThrow()
      expect(f.db.prepare("SELECT name FROM sqlite_master WHERE name='blocks'").get()).toBeNull()
      expect(f.db.prepare("SELECT name FROM sqlite_master WHERE name='__dag_migrations'").get()).toBeNull()
    } finally { f.close() }
  })

  test('changed applied migration is rejected without modifying rows', () => {
    const f = fixture()
    try {
      migrate(f.db, f.migrations)
      f.db.run("INSERT INTO blocks (height, hash, time, block, tx) VALUES (1, 'abc', 2, 3, 0)")
      writeFileSync(join(f.migrations, '0001_additive.sql'), 'SELECT 1;')
      expect(() => migrate(f.db, f.migrations)).toThrow('modified applied migration')
      expect(f.db.prepare('SELECT hash FROM blocks WHERE height=1').get()).toEqual({ hash: 'abc' })
    } finally { f.close() }
  })

  test('--force refuses to touch an isolated database', () => {
    const f = fixture()
    try {
      const result = Bun.spawnSync([process.execPath, resolve(import.meta.dir, '../scripts/db/migrate.ts'), '--force', '--out-dir', f.dir])
      expect(result.exitCode).not.toBe(0)
      expect(f.db.prepare("SELECT name FROM sqlite_master WHERE name='__dag_migrations'").get()).toBeNull()
    } finally { f.close() }
  })

  test('repository schema migration creates ordered archival tables on an isolated DB', () => {
    const db = new Database(':memory:')
    try {
      migrate(db)
      const blockColumns = db.prepare('PRAGMA table_info(blocks)').all() as { name: string }[]
      expect(blockColumns.some(column => column.name === 'dag_complete')).toBe(true)
      const assetColumns = db.prepare('PRAGMA table_info(assets)').all() as { name: string; type: string }[]
      expect(assetColumns.find(column => column.name === 'cap_amount')?.type.toLowerCase()).toBe('text')
      expect(assetColumns.find(column => column.name === 'mint_limit')?.type.toLowerCase()).toBe('text')
      const vinColumns = db.prepare('PRAGMA table_info(vins)').all() as { name: string }[]
      expect(vinColumns.some(column => column.name === 'witness_complete')).toBe(true)
      expect(vinColumns.some(column => ['witness_0', 'witness_1', 'witness_2'].includes(column.name))).toBe(false)
      expect(vinColumns.some(column => column.name === 'source_value' || column.name === 'source_script')).toBe(false)
      db.run("INSERT INTO blocks (height, hash, time, block, tx) VALUES (1, 'aa', 2, 0, 0)")
      const itemTable = db.prepare("SELECT name FROM sqlite_master WHERE name='vin_witness_items'").get()
      expect(itemTable).toBeTruthy()
      expect(db.prepare("SELECT name FROM sqlite_master WHERE name='carrier_envelopes'").get()).toBeTruthy()
      expect(db.prepare('PRAGMA integrity_check').get()).toEqual({ integrity_check: 'ok' })
    } finally { db.close() }
  })

  test('distributed journal files are tracked and migrate a fresh database', () => {
    const root = resolve(import.meta.dir, '..')
    const source = join(root, 'drizzle')
    const journal = JSON.parse(readFileSync(join(source, 'meta/_journal.json'), 'utf8')) as { entries: { tag: string }[] }
    const distributed = new Set(Bun.spawnSync(['git', 'ls-files', 'drizzle'], { cwd: root }).stdout.toString().trim().split('\n'))
    const dir = mkdtempSync(join(tmpdir(), 'dag-distributed-migrations-'))
    const fresh = new Database(':memory:')
    const second = new Database(':memory:')
    try {
      mkdirSync(join(dir, 'meta'))
      expect(distributed.has('drizzle/meta/_journal.json')).toBe(true)
      for (const { tag } of journal.entries) {
        expect(distributed.has(`drizzle/${tag}.sql`)).toBe(true)
        writeFileSync(join(dir, `${tag}.sql`), readFileSync(join(source, `${tag}.sql`)))
      }
      writeFileSync(join(dir, 'meta/_journal.json'), JSON.stringify(journal))
      for (const db of [fresh, second]) {
        migrate(db, dir)
        expect(db.query("SELECT name FROM pragma_table_info('blocks') WHERE name='header_json'").get()).toBeTruthy()
        expect(db.query("SELECT name FROM sqlite_master WHERE name='vin_witness_items'").get()).toBeTruthy()
        expect(db.query("SELECT name FROM sqlite_master WHERE name='carrier_envelopes'").get()).toBeTruthy()
      }
      fresh.run("INSERT INTO blocks (height, hash, time, block, tx) VALUES (1, 'abc', 2, 0, 0)")
      expect(fresh.query('SELECT hash, header_json FROM blocks WHERE height=1').get()).toEqual({ hash: 'abc', header_json: null })
    } finally { fresh.close(); second.close(); rmSync(dir, { recursive: true, force: true }) }
  })
})
