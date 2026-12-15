import { describe, expect, test } from 'bun:test'
import { Database } from 'bun:sqlite'
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { CarReader } from '@ipld/car'
import { encodeNode, encodeRawLeaf } from '../src/indexer/index.ts'
import { createCarEntry, assembleCarFile } from '../src/indexer/car.ts'
import { decodeArchiveCar } from '../scripts/db/archive.ts'
import { encodeArchiveCar } from '../src/validator/index.ts'
import { loadArchivedBlock } from '../scripts/db/archive.ts'
import { storeArchivedBlock } from '../scripts/db/archive.ts'
import { migrate } from '../scripts/db/migrate.ts'
import { processBlock } from '../src/indexer/index.ts'
import { buildBlockCarFile } from '../src/indexer/car.ts'
import { assertCanonicalCar, selectSnapshot } from '../scripts/db/car-export.ts'
import type { BitcoinBlock, EncodedNode } from '../src/common/index.ts'

describe('decodeArchiveCar verification & bounds', () => {
  function fixture(): { car: Uint8Array; entries: EncodedNode[] } {
    const entries: EncodedNode[] = []
    const add = (value: unknown) => { const entry = encodeNode(value); entries.push(entry); return entry.cid }
    const tx = add({
      index: 9, txid: new Uint8Array(32).fill(6), fee: 1, version: 2, locktime: 3,
      vin: [{ txid: new Uint8Array(32), vout: 2, sequence: 7, witness: [new Uint8Array([0, 1, 255])], sig: new Uint8Array([3]), prevout: { value: 12, script: new Uint8Array([4]) } }],
      vout: [{ pubkey: new Uint8Array([5]), value: 11 }],
    })
    const root = add({ height: 948242, hash: new Uint8Array(32).fill(7), parent: null, block: 0, tx: 1, time: 42, txs: [tx], v: 1 })
    return { entries, car: assembleCarFile(root, entries.map(e => createCarEntry(e.cid, e.bytes))) }
  }

  test('decodes ordered archival fields and CIDs without SQLite', async () => {
    const { car, entries } = fixture()
    const block = await decodeArchiveCar(car)
    expect(block.cid.equals(entries.at(-1)!.cid)).toBe(true)
    expect(block.txs[0]!.node.index).toBe(9)
    expect(block.txs[0]!.node.fee).toBe(1)
    expect(block.txs[0]!.vin[0]!.node.prevout?.value).toBe(12)
    expect(block.txs[0]!.vin[0]!.witness[0]).toEqual(new Uint8Array([0, 1, 255]))
    expect(block.txs[0]!.vout[0]!.node.value).toBe(11)
  })

  test('rejects missing reachable links', async () => {
    const { entries } = fixture()
    const car = assembleCarFile(entries.at(-1)!.cid, entries.slice(1).map(e => createCarEntry(e.cid, e.bytes)))
    await expect(decodeArchiveCar(car)).rejects.toThrow('Missing link')
  })

  test('rejects a CID-valid DAG-CBOR entry outside the block root closure', async () => {
    const { entries } = fixture()
    const extra = encodeNode({ unrelated: true })
    const car = assembleCarFile(entries.at(-1)!.cid, [...entries, extra].map(e => createCarEntry(e.cid, e.bytes)))
    await expect(decodeArchiveCar(car)).rejects.toThrow('Unreachable CAR entry')
  })

  test('rejects modified bytes under original CID', async () => {
    const { entries } = fixture()
    const tampered = entries.map(e => ({ ...e }))
    tampered[0] = { ...tampered[0]!, bytes: encodeNode(new Uint8Array([9])).bytes }
    const car = assembleCarFile(entries.at(-1)!.cid, tampered.map(e => createCarEntry(e.cid, e.bytes)))
    await expect(decodeArchiveCar(car)).rejects.toThrow('Invalid CID digest')
  })

  test('bounds untrusted CAR bytes and entries without changing valid archive decoding', async () => {
    const { car, entries } = fixture()
    await expect(decodeArchiveCar(car, { maxBytes: car.length - 1 })).rejects.toThrow('byte limit')
    await expect(decodeArchiveCar(car, { maxEntries: entries.length - 1 })).rejects.toThrow('entry limit')
    await expect(decodeArchiveCar(car, { maxEntries: 0 })).rejects.toThrow('Invalid CAR decode limits')
    expect((await decodeArchiveCar(car, { maxBytes: car.length, maxEntries: entries.length })).cid.equals(entries.at(-1)!.cid)).toBe(true)
  })

  test('bounds repeated CID array occurrences rather than unique CAR entries', async () => {
    const { entries } = fixture()
    const tx = entries[0]!.cid
    const root = encodeNode({ height: 948242, hash: new Uint8Array(32).fill(7), parent: null, block: 0, tx: 200, time: 42, txs: Array(200).fill(tx), v: 1 })
    const car = assembleCarFile(root.cid, [entries[0]!, root].map(e => createCarEntry(e.cid, e.bytes)))
    await expect(decodeArchiveCar(car, { maxLinks: 199 })).rejects.toThrow('CAR link limit exceeded')
    expect((await decodeArchiveCar(car, { maxLinks: 201 })).txs).toHaveLength(200)
    await expect(decodeArchiveCar(car, { maxLinks: 0 })).rejects.toThrow('Invalid CAR decode limits')
  })
})

describe('encodeArchiveCar', () => {
  test('re-encoding an archival block preserves root, parent, nullable fee/prevout and empty witness', async () => {
    const tx = encodeNode({
      index: 17, txid: new Uint8Array(32).fill(1), fee: null, version: 2, locktime: 0,
      vin: [{ txid: new Uint8Array(32), vout: 0, sequence: 0, witness: [new Uint8Array()], sig: new Uint8Array(), prevout: null }],
      vout: [{ pubkey: new Uint8Array([0x51]), value: 0 }],
    })
    const parent = encodeNode({ priorArchive: true }).cid
    const root = encodeNode({ height: 10, hash: new Uint8Array(32), parent, block: 1, tx: 1, time: 5, txs: [tx.cid], v: 1 })
    const nodes = [root, tx]
    const car = assembleCarFile(root.cid, nodes.map(node => createCarEntry(node.cid, node.bytes)))
    const decoded = await decodeArchiveCar(car)
    const exported = await decodeArchiveCar(encodeArchiveCar(decoded))
    expect(exported.cid.equals(root.cid)).toBe(true)
    expect(exported.node.parent?.equals(parent)).toBe(true)
    expect(exported.txs[0].node.fee).toBeNull()
    expect(exported.txs[0].vin[0].node.prevout).toBeNull()
    expect(exported.txs[0].vin[0].witness[0]).toEqual(new Uint8Array())
    decoded.txs[0].node.vin[0].witness[0] = new Uint8Array([1])
    expect(() => encodeArchiveCar(decoded)).toThrow('CID mismatch')
  })
})

describe('loadArchivedBlock', () => {
  const h = (byte: number): string => byte.toString(16).padStart(2, '0').repeat(32)

  function fixture(): Database {
    const db = new Database(':memory:')
    migrate(db)
    const witness = ['', '01', 'deadbeef']
    const vin = { txid: Uint8Array.from(Buffer.from(h(3), 'hex')), vout: 0, sequence: 0xffffffff, sig: new Uint8Array(), prevout: null, witness: witness.map(x => Uint8Array.from(Buffer.from(x, 'hex'))) }
    const vout = { pubkey: new Uint8Array(), value: 12 }
    const tx = { index: 7, txid: Uint8Array.from(Buffer.from(h(2), 'hex')), fee: 0, version: 2, locktime: 0, vin: [vin], vout: [vout] }
    const block = { height: 948242, hash: Uint8Array.from(Buffer.from(h(1), 'hex')), time: 100, block: 0, tx: 1, v: 1, parent: null, txs: [encodeNode(tx).cid] }
    db.query('INSERT INTO blocks (height, hash, time, block, tx, dag_version, parent_cid, dag_cid, dag_complete) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)').run(948242, h(1), 100, 0, 1, 1, null, encodeNode(block).cid.toString(), 1)
    db.query('INSERT INTO txs (id, height, txid, "index", version, locktime, fee, dag_position, dag_valid) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)').run(1, 948242, h(2), 7, 2, 0, 0, 0, 0)
    db.query('INSERT INTO vins (id, tx_id, vin_index, txid_prev, vout_prev, sequence, sig, witness_complete) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(1, 1, 0, h(3), 0, 0xffffffff, '', 1)
    for (const [i, item] of witness.entries()) db.query('INSERT INTO vin_witness_items VALUES (?, ?, ?)').run(1, i, item)
    db.query('INSERT INTO vouts (tx_id, vout_index, pubkey, value) VALUES (?, ?, ?, ?)').run(1, 0, '', 12)
    return db
  }

  test('reconstructs canonical links, nullable prevout, and empty bytes', async () => {
    const db = fixture()
    try {
      const archive = loadArchivedBlock(db, 948242)
      expect(archive.txs[0]!.node.index).toBe(7)
      expect(archive.txs[0]!.vin[0]!.node.prevout).toBeNull()
      expect(archive.txs[0]!.vin[0]!.witness.map(x => x.length)).toEqual([0, 1, 4])
      expect((await decodeArchiveCar(encodeArchiveCar(archive))).cid.equals(archive.cid)).toBe(true)
    } finally { db.close() }
  })

  for (const [label, sql] of [
    ['incomplete block', 'UPDATE blocks SET dag_complete = NULL'],
    ['incomplete witness', 'UPDATE vins SET witness_complete = 0'],
    ['missing witness', 'DELETE FROM vin_witness_items WHERE item_index = 1'],
    ['extra witness', "INSERT INTO vin_witness_items VALUES (1, 3, '01')"],
    ['missing input', 'DELETE FROM vins'],
    ['missing output', 'DELETE FROM vouts'],
    ['wrong root', `UPDATE blocks SET dag_cid = NULL`],
    ['changed content', 'UPDATE vouts SET value = 13'],
    ['unsafe integer', 'UPDATE vouts SET value = 9223372036854775807'],
    ['negative amount', 'UPDATE vouts SET value = -1'],
    ['invalid signature hex', "UPDATE vins SET sig = 'xx'"],
    ['invalid prevout generated flag', "UPDATE vins SET value = 1, prevout = '51', source_generated = 2"],
    ['invalid hex', "UPDATE vouts SET pubkey = 'xx'"],
    ['missing position', 'UPDATE txs SET dag_position = 1'],
  ] as const) {
    test(`rejects ${label}`, () => {
      const db = fixture()
      try {
        db.exec(sql)
        expect(() => loadArchivedBlock(db, 948242)).toThrow()
      } finally { db.close() }
    })
  }
})

describe('storeArchivedBlock & roundtrip integrity', () => {
  async function fixture(height = 948242, txByte = 6, witnessBytes = [0, 1, 2, 3], evidence = false): ReturnType<typeof decodeArchiveCar> {
    const entries: ReturnType<typeof encodeNode>[] = []
    const add = (value: unknown) => {
      const entry = encodeNode(value)
      entries.push(entry)
      return entry.cid
    }
    const witness = witnessBytes.map(byte => new Uint8Array(byte === 0 ? [] : [byte]))
    const tx = add({
      index: 9, txid: new Uint8Array(32).fill(txByte), fee: evidence ? null : 0,
      version: evidence ? -2147483648 : 2, locktime: 0,
      vin: [{
        txid: new Uint8Array(32), vout: 0, sequence: 0, witness, sig: new Uint8Array(),
        prevout: evidence ? { value: 5, script: Uint8Array.of(0x51), height: 1, generated: false } : null,
      }],
      vout: [{ pubkey: new Uint8Array(), value: 0 }],
      ...(evidence ? {
        wtxid: new Uint8Array(32).fill(9), size: 10, weight: 40,
        merkleProof: [new Uint8Array(32).fill(0xaa)],
      } : {}),
    })
    const root = add({
      height, hash: new Uint8Array(32).fill(7), parent: null, block: 0, tx: 1, time: 42, txs: [tx], v: 1,
      ...(evidence ? { header: { previous: new Uint8Array(32).fill(4), merkle: new Uint8Array(32).fill(5), bits: Uint8Array.of(0x20, 0x7f, 0xff, 0xff), nonce: 1, version: -1, nTx: 1 } } : {}),
    })
    return decodeArchiveCar(assembleCarFile(root, entries.map(entry => createCarEntry(entry.cid, entry.bytes))))
  }

  test('roundtrips source-evidence CARs (including header & merkleProof) through SQLite without losing fields', async () => {
    const db = new Database(':memory:')
    try {
      migrate(db)
      const archive = await fixture(948242, 6, [0], true)
      storeArchivedBlock(db, archive)
      const loaded = loadArchivedBlock(db, 948242)
      expect(loaded.cid.equals(archive.cid)).toBe(true)
      expect(loaded.header).toEqual(archive.header)
      expect(loaded.txs[0].node.fee).toBeNull()
      expect(loaded.txs[0].rawBytes).toEqual(archive.txs[0].rawBytes)
      expect(loaded.txs[0].node.size).toBe(10)
      expect(loaded.txs[0].node.merkleProof).toEqual(archive.txs[0].node.merkleProof)
      expect('carriers' in loaded.txs[0].node).toBe(false)
      expect(loaded.txs[0].vin[0].node.prevout).toEqual(archive.txs[0].vin[0].node.prevout)
      expect((await decodeArchiveCar(encodeArchiveCar(loaded))).cid.equals(archive.cid)).toBe(true)
    } finally {
      db.close()
    }
  })

  test('stores ordered archival fields, empty bytes, and all witness items; identical root is idempotent', async () => {
    const db = new Database(':memory:')
    try {
      migrate(db)
      const archive = await fixture()
      storeArchivedBlock(db, archive)
      storeArchivedBlock(db, archive)
      expect(db.prepare('PRAGMA foreign_keys').get()).toEqual({ foreign_keys: 1 })
      expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([])
      expect(db.prepare('SELECT dag_cid, dag_complete, parent_cid FROM blocks').get()).toEqual({
        dag_cid: archive.cid.toString(), dag_complete: 1, parent_cid: null,
      })
      expect(db.prepare('SELECT dag_position, dag_valid, "index", asset_id FROM txs').all()).toEqual([
        { dag_position: 0, dag_valid: 0, index: 9, asset_id: null },
      ])
      expect(db.prepare('SELECT sig, value, prevout, source_height, source_generated, witness_complete FROM vins').get()).toEqual({
        sig: '', value: null, prevout: null, source_height: null, source_generated: null, witness_complete: 1,
      })
      expect(db.prepare('SELECT item_index, data_hex FROM vin_witness_items ORDER BY item_index').all()).toEqual([
        { item_index: 0, data_hex: '' }, { item_index: 1, data_hex: '01' },
        { item_index: 2, data_hex: '02' }, { item_index: 3, data_hex: '03' },
      ])
      expect(db.prepare('SELECT pubkey, value, asset_id FROM vouts').get()).toEqual({ pubkey: '', value: 0, asset_id: null })
      expect(db.prepare('SELECT count(*) AS n FROM txs').get()).toEqual({ n: 1 })
    } finally {
      db.close()
    }
  })

  test('rejects conflicting roots and txids and rolls back partial writes', async () => {
    const db = new Database(':memory:')
    try {
      migrate(db)
      const first = await fixture()
      storeArchivedBlock(db, first)
      const otherRoot = await fixture(948242, 7)
      expect(() => storeArchivedBlock(db, otherRoot)).toThrow('Conflicting archival block')
      const duplicateTxid = await fixture(948243)
      expect(() => storeArchivedBlock(db, duplicateTxid)).toThrow('Conflicting archival txid')
      expect(db.prepare('SELECT height FROM blocks').all()).toEqual([{ height: 948242 }])
      expect(db.prepare('SELECT count(*) AS n FROM vin_witness_items').get()).toEqual({ n: 4 })
    } finally {
      db.close()
    }
  })

  test('rejects same-root retry when archived witness rows are missing or changed without rewriting them', async () => {
    for (const damage of ['delete', 'change'] as const) {
      const db = new Database(':memory:')
      try {
        migrate(db)
        const archive = await fixture()
        storeArchivedBlock(db, archive)
        if (damage === 'delete') db.run('DELETE FROM vin_witness_items WHERE item_index = 3')
        else db.run("UPDATE vin_witness_items SET data_hex = 'ff' WHERE item_index = 3")
        const before = db.prepare('SELECT item_index, data_hex FROM vin_witness_items ORDER BY item_index').all()
        expect(() => storeArchivedBlock(db, archive)).toThrow()
        expect(db.prepare('SELECT item_index, data_hex FROM vin_witness_items ORDER BY item_index').all()).toEqual(before)
        expect(db.prepare('SELECT count(*) AS n FROM blocks').get()).toEqual({ n: 1 })
      } finally {
        db.close()
      }
    }
  })
})

describe('CLI CAR ↔ SQLite roundtrip & snapshot checks', () => {
  test('CLI CAR→SQLite→CAR is CID-identical without source JSON; conflicts roll back', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dag-tacit-archive-'))
    try {
      const nodes: ReturnType<typeof encodeNode>[] = []
      const add = (value: unknown) => { const node = encodeNode(value); nodes.push(node); return node.cid }
      const witness = [new Uint8Array([1]), new Uint8Array(), new Uint8Array([3]), new Uint8Array([4, 5])]
      const tx = add({
        index: 7, txid: new Uint8Array(32).fill(3), fee: 12, version: 2, locktime: 0,
        vin: [{ txid: new Uint8Array(32).fill(2), vout: 1, sequence: 42, witness, sig: new Uint8Array(), prevout: { value: 123, script: new Uint8Array([0x51]) } }],
        vout: [{ pubkey: new Uint8Array([0x51]), value: 111 }],
      })
      const parent = encodeNode({ prior: true }).cid
      const rootFields = { height: 42, hash: new Uint8Array(32).fill(4), parent, block: 9, tx: 1, time: 1_760_000_000, txs: [tx], v: 1 }
      const root = add(rootFields)
      const car = assembleCarFile(root, nodes.map(node => createCarEntry(node.cid, node.bytes)))
      const path = join(dir, 'source.car')
      writeFileSync(path, car)
      const importer = join(import.meta.dir, '../scripts/db/car-import.ts')
      const exporter = join(import.meta.dir, '../scripts/db/car-export.ts')
      const run = (...args: string[]) => Bun.spawnSync([process.execPath, ...args], { cwd: join(import.meta.dir, '..') })
      const first = run(importer, path, '--out-dir', dir)
      expect(first.exitCode).toBe(0)
      expect(run(importer, path, '--out-dir', dir).exitCode).toBe(0)
      const db = new Database(join(dir, 'dag-tacit.sqlite'))
      expect(db.query('SELECT count(*) AS n FROM vin_witness_items').get()).toEqual({ n: 4 })
      db.close()
      const result = run(exporter, '--from', '42', '--to', '42', '--out-dir', dir)
      expect(result.exitCode).toBe(0)
      const carPath = join(dir, 'car/blocks', new Date(rootFields.time * 1000).toISOString().slice(0, 10), `dag-tacit-${root}-42.car`)
      const exported = await decodeArchiveCar(readFileSync(carPath))
      expect(exported.cid.equals(root)).toBe(true)
      expect(exported.node.parent?.equals(parent)).toBe(true)
      expect(exported.txs[0].node.fee).toBe(12)
      expect(exported.txs[0].vin[0].witness).toEqual(witness)
      const conflicting = encodeNode({ ...rootFields, hash: new Uint8Array(32).fill(6) })
      const conflictPath = join(dir, 'conflict.car')
      writeFileSync(conflictPath, assembleCarFile(conflicting.cid, [
        createCarEntry(conflicting.cid, conflicting.bytes),
        ...nodes.slice(0, -1).map(node => createCarEntry(node.cid, node.bytes)),
      ]))
      expect(run(importer, conflictPath, '--out-dir', dir).exitCode).not.toBe(0)
      const unchanged = await decodeArchiveCar(readFileSync(carPath))
      expect(unchanged.cid.equals(root)).toBe(true)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('real genesis JSON fixture → CAR → SQLite → CAR retains its published root', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dag-tacit-fixture-'))
    try {
      const block = JSON.parse(readFileSync(join(import.meta.dir, 'fixtures/block-948242.json'), 'utf8')) as BitcoinBlock
      const processed = processBlock(block, 0, null)
      expect(processed).not.toBeNull()
      const expected = processed!.blockCid
      const car = buildBlockCarFile(processed!)
      const carPath = join(dir, 'genesis.car')
      writeFileSync(carPath, car)
      const run = (...args: string[]) => Bun.spawnSync([process.execPath, ...args], { cwd: join(import.meta.dir, '..') })
      expect(run('scripts/db/car-import.ts', carPath, '--out-dir', dir).exitCode).toBe(0)
      expect(run('scripts/db/car-export.ts', '--from', '948242', '--to', '948242', '--out-dir', dir).exitCode).toBe(0)
      const day = new Date(block.time * 1000).toISOString().slice(0, 10)
      const rebuilt = await decodeArchiveCar(readFileSync(join(dir, 'car/blocks', day, `dag-tacit-${expected}-948242.car`)))
      expect(rebuilt.cid.equals(expected)).toBe(true)
      expect(rebuilt.txs.length).toBe(processed!.tacitTxCount)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('existing CAR must match canonical bytes even when its root is unchanged', async () => {
    const root = encodeNode({ root: true })
    const child = encodeNode({ child: true })
    const rootEntry = createCarEntry(root.cid, root.bytes)
    const childEntry = createCarEntry(child.cid, child.bytes)
    const canonical = assembleCarFile(root.cid, [rootEntry, childEntry])
    const reordered = assembleCarFile(root.cid, [childEntry, rootEntry])
    const extra = assembleCarFile(root.cid, [rootEntry, childEntry, childEntry])

    for (const altered of [reordered, extra]) {
      expect((await CarReader.fromBytes(altered)).getRoots()).resolves.toEqual([root.cid])
      expect(() => assertCanonicalCar(altered, canonical, 'existing.car')).toThrow('Existing CAR differs from canonical DB export')
    }
    expect(() => assertCanonicalCar(canonical, canonical, 'existing.car')).not.toThrow()
  })

  test('range and loaded rows share one snapshot despite a concurrent writer', () => {
    const dir = mkdtempSync(join(tmpdir(), 'car-export-snapshot-'))
    const path = join(dir, 'fixture.sqlite')
    const writer = new Database(path)
    let reader: Database | undefined
    try {
      writer.exec('PRAGMA journal_mode=WAL; CREATE TABLE blocks (height INTEGER PRIMARY KEY, value TEXT); INSERT INTO blocks VALUES (1, "old"), (2, "old")')
      reader = new Database(path, { readonly: true })
      const rows = selectSnapshot(reader, 1, 3, (height) => {
        if (height === 1) writer.exec('UPDATE blocks SET value = "new" WHERE height = 2; INSERT INTO blocks VALUES (3, "new")')
        return reader!.query('SELECT value FROM blocks WHERE height = ?').get(height) as { value: string }
      })
      expect(rows).toEqual([{ value: 'old' }, { value: 'old' }])
      expect((writer.query('SELECT count(*) AS total FROM blocks').get() as { total: number }).total).toBe(3)
    } finally {
      reader?.close()
      writer.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
