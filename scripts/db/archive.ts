import { CID } from 'multiformats/cid'
import { encodeNode, encodeRawLeaf } from '../../src/indexer/index.ts'
import { serializeBitcoinTx } from '../../src/indexer/index.ts'
import { LARGE_WITNESS_LINK_BYTES } from '../../src/common/index.ts'
import {
  decodeArchiveCar,
  encodeArchiveCar,
  signedVersion,
  type ArchiveDecodeLimits,
  type ArchivedBlock,
  type ArchivedTx,
  type ArchivedVin,
  type ArchivedVout,
  type CarrierRecord,
} from '../../src/validator/index.ts'
import { discoverCarrierEnvelopes, canonicalEnvelopeAtInput } from '../../src/validator/envelope.ts'
import type { BitcoinHeaderEvidence, BitcoinTx, Block, Tx, VinEntry, VinPrevout, VoutEntry } from '../../src/common/index.ts'

export { decodeArchiveCar, encodeArchiveCar, signedVersion }
export type { ArchiveDecodeLimits, ArchivedBlock, ArchivedTx, ArchivedVin, ArchivedVout, CarrierRecord }

export function carrierRecords(tx: BitcoinTx): CarrierRecord[] {
  return discoverCarrierEnvelopes(tx)
    .filter(item => item.payload.length > 0)
    .map(item => ({
      vin: item.vin,
      payload: item.payload,
      opcodeByte: item.payload[0],
      canonicalFrame: canonicalEnvelopeAtInput(tx, item.vin) !== null,
    }))
}

type Row = Record<string, unknown>

interface ArchiveDatabase {
  run?(sql: string): unknown
  query(sql: string): { all(...params: (number | string)[]): unknown[] }
  prepare?(sql: string): {
    get(...params: (string | number)[]): unknown
    run(...params: (string | number | null)[]): { lastInsertRowid: number | bigint }
  }
}

interface WritableArchiveDatabase extends ArchiveDatabase {
  run(sql: string): unknown
  prepare(sql: string): {
    get(...params: (string | number)[]): unknown
    run(...params: (string | number | null)[]): { lastInsertRowid: number | bigint }
  }
}

const bytesToHexLocal = (bytes: Uint8Array): string => Buffer.from(bytes).toString('hex')

function numberField(value: unknown, label: string, max = Number.MAX_SAFE_INTEGER): number {
  if (typeof value !== 'string' || !/^(0|[1-9][0-9]*)$/.test(value)) throw new Error(`Invalid ${label}`)
  const n = BigInt(value)
  if (n > BigInt(max)) throw new Error(`Out of range ${label}`)
  return Number(n)
}

function hexField(value: unknown, label: string, size?: number): Uint8Array {
  if (typeof value !== 'string' || value.length % 2 !== 0 || !/^(?:[0-9a-f]{2})*$/.test(value) ||
      (size !== undefined && value.length !== size * 2))
    throw new Error(`Invalid ${label}`)
  return Uint8Array.from(Buffer.from(value, 'hex'))
}

function hexOptional(value: unknown, label: string, size?: number): Uint8Array | undefined {
  return value === null || value === undefined ? undefined : hexField(value, label, size)
}

function integerOptional(value: unknown, label: string, max = Number.MAX_SAFE_INTEGER): number | undefined {
  if (value === null || value === undefined) return undefined
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value) || value < 0 || value > max) throw new Error(`Invalid ${label}`)
    return value
  }
  return numberField(value, label, max)
}

function parseDagCid(value: unknown, label: string): CID {
  if (typeof value !== 'string') throw new Error(`Missing ${label}`)
  let parsed: CID
  try { parsed = CID.parse(value) } catch { throw new Error(`Invalid ${label}`) }
  if (parsed.toString() !== value || parsed.version !== 1 || parsed.code !== 0x71 ||
      parsed.multihash.code !== 0x12 || parsed.multihash.digest.length !== 32)
    throw new Error(`Invalid ${label}`)
  return parsed
}

function ordered<T extends Row>(rows: T[], field: string, label: string): T[] {
  const pairs = rows.map(row => ({ row, position: numberField(row[field], `${label}.${field}`) }))
  pairs.sort((a, b) => a.position - b.position)
  for (let i = 0; i < pairs.length; i++) {
    if (pairs[i]!.position !== i) throw new Error(`Missing or duplicate ${label} index ${i}`)
  }
  return pairs.map(pair => pair.row)
}

function rows(db: ArchiveDatabase, sql: string, ...args: (number | string)[]): Row[] {
  return db.query(sql).all(...args) as Row[]
}

/**
 * Reconstruct a canonical single-block archive solely from SQLite rows.
 * Restores canonical Block, Tx (including merkleProof), VinEntry, and VoutEntry.
 */
export function loadArchivedBlock(db: ArchiveDatabase, height: number): ArchivedBlock {
  if (!Number.isSafeInteger(height) || height < 0) throw new Error('Invalid height')
  const found = rows(db, `SELECT CAST(height AS TEXT) height, hash, CAST(time AS TEXT) time,
    CAST(block AS TEXT) block, CAST(tx AS TEXT) tx, CAST(dag_version AS TEXT) dag_version,
    parent_cid, dag_cid, CAST(dag_complete AS TEXT) dag_complete, header_json
    FROM blocks WHERE height = ?`, height)
  if (found.length !== 1) throw new Error(`Missing block ${height}`)
  const b = found[0]!
  if (b.dag_complete !== '1') throw new Error(`Incomplete block ${height}`)
  const expected = parseDagCid(b.dag_cid, 'dag_cid')
  const txRows = ordered(rows(db, `SELECT CAST(id AS TEXT) id, txid, CAST("index" AS TEXT) "index",
    CAST(fee AS TEXT) fee, version, CAST(locktime AS TEXT) locktime,
    CAST(dag_position AS TEXT) dag_position,
    raw_hex, wtxid_hex, size, weight,
    merkle_proof_json
    FROM txs WHERE height = ?`, height), 'dag_position', 'tx')
  const count = numberField(b.tx, 'block.tx')
  if (txRows.length !== count) throw new Error('Block transaction count mismatch')
  const txs: ArchivedTx[] = txRows.map(t => {
    const txId = numberField(t.id, 'tx.id')
    const vinRows = ordered(rows(db, `SELECT CAST(id AS TEXT) id, CAST(vin_index AS TEXT) vin_index,
      txid_prev, CAST(vout_prev AS TEXT) vout_prev, CAST(sequence AS TEXT) sequence,
      sig, value, prevout,
      CAST(witness_complete AS TEXT) witness_complete,
      source_height, source_generated
      FROM vins WHERE tx_id = ?`, txId), 'vin_index', 'vin')
    const vin: ArchivedVin[] = vinRows.map(v => {
      if (v.witness_complete !== '1') throw new Error('Incomplete witness archive')
      const items = ordered(rows(db, `SELECT CAST(item_index AS TEXT) item_index, data_hex
        FROM vin_witness_items WHERE vin_id = ?`, numberField(v.id, 'vin.id')), 'item_index', 'witness')
      const witness = items.map(item => hexField(item.data_hex, 'witness.data_hex'))
      const witnessEntries: (Uint8Array | CID)[] = witness.map(w =>
        w.length > LARGE_WITNESS_LINK_BYTES ? encodeRawLeaf(w).cid : w,
      )
      let prevout: VinPrevout | null = null
      const hasPrevoutValue = v.value !== null && v.value !== undefined
      const hasPrevoutScript = v.prevout !== null && v.prevout !== undefined
      if (hasPrevoutValue || hasPrevoutScript) {
        if (!hasPrevoutValue || !hasPrevoutScript) throw new Error('Missing vin.prevout fields')
        const value = integerOptional(v.value, 'vin.value')
        const script = hexOptional(v.prevout, 'vin.prevout')
        if (value === undefined || script === undefined) throw new Error('Missing vin.prevout fields')
        const prevHeight = integerOptional(v.source_height, 'vin.source_height')
        let generated: boolean | undefined
        if (v.source_generated !== null && v.source_generated !== undefined) {
          if (v.source_generated === 1 || v.source_generated === '1') generated = true
          else if (v.source_generated === 0 || v.source_generated === '0') generated = false
          else throw new Error('Invalid vin.source_generated')
        }
        prevout = {
          value,
          script,
          ...(prevHeight !== undefined ? { height: prevHeight } : {}),
          ...(generated !== undefined ? { generated } : {}),
        }
      }
      const node: VinEntry = {
        txid: hexField(v.txid_prev, 'vin.txid_prev', 32),
        vout: numberField(v.vout_prev, 'vin.vout_prev', 0xffffffff),
        sequence: numberField(v.sequence, 'vin.sequence', 0xffffffff),
        witness: witnessEntries,
        sig: hexField(v.sig, 'vin.sig'),
        prevout,
      }
      return { node, witness }
    })
    const voutRows = ordered(rows(db, `SELECT CAST(vout_index AS TEXT) vout_index, pubkey,
      CAST(value AS TEXT) value FROM vouts WHERE tx_id = ?`, txId), 'vout_index', 'vout')
    const vout: ArchivedVout[] = voutRows.map(v => {
      const node: VoutEntry = { pubkey: hexField(v.pubkey, 'vout.pubkey'), value: numberField(v.value, 'vout.value') }
      return { node }
    })

    const fee: number | null = (t.fee === null || t.fee === undefined) ? null : numberField(t.fee, 'tx.fee')

    const node: Tx = {
      index: numberField(t.index, 'tx.index', 0xffffffff),
      txid: hexField(t.txid, 'tx.txid', 32),
      fee,
      version: signedVersion(t.version, 'tx.version'),
      locktime: numberField(t.locktime, 'tx.locktime', 0xffffffff),
      vin: vin.map(v => v.node),
      vout: vout.map(o => o.node),
    }
    const wtxid = hexOptional(t.wtxid_hex, 'tx.wtxid_hex', 32)
    if (wtxid !== undefined) node.wtxid = wtxid
    const size = integerOptional(t.size, 'tx.size')
    if (size !== undefined) node.size = size
    const weight = integerOptional(t.weight, 'tx.weight')
    if (weight !== undefined) node.weight = weight
    if (t.merkle_proof_json !== null && t.merkle_proof_json !== undefined) {
      let arr: unknown
      try { arr = JSON.parse(String(t.merkle_proof_json)) } catch { throw new Error('Invalid merkle_proof_json') }
      if (!Array.isArray(arr)) throw new Error('Invalid merkle_proof_json')
      node.merkleProof = arr.map((h, i) => hexField(h, `merkleProof[${i}]`, 32))
    }
    const rawBytes = serializeBitcoinTx({
      version: node.version,
      locktime: node.locktime,
      vin: vin.map(v => ({ txid: v.node.txid, vout: v.node.vout, sig: v.node.sig, sequence: v.node.sequence, witness: v.witness })),
      vout: vout.map(o => ({ value: o.node.value, pubkey: o.node.pubkey })),
    })
    return { cid: encodeNode(node).cid, node, rawBytes, vin, vout }
  })
  const node: Block = {
    height: numberField(b.height, 'block.height'),
    hash: hexField(b.hash, 'block.hash', 32),
    parent: b.parent_cid === null ? null : parseDagCid(b.parent_cid, 'parent_cid'),
    block: numberField(b.block, 'block.block'),
    tx: count,
    time: numberField(b.time, 'block.time'),
    txs: txs.map(t => t.cid),
    v: numberField(b.dag_version, 'block.dag_version'),
  }
  if (b.header_json !== null && b.header_json !== undefined) {
    let h: Record<string, unknown>
    try { h = JSON.parse(String(b.header_json)) as Record<string, unknown> }
    catch { throw new Error('Invalid header_json') }
    const nonce = integerOptional(h.nonce, 'header.nonce')
    const version = signedVersion(h.version, 'header.version')
    const nTx = integerOptional(h.nTx, 'header.nTx')
    if (nonce === undefined || nTx === undefined)
      throw new Error('Incomplete header_json')
    node.header = {
      previous: hexField(h.previous, 'header.previous', 32),
      merkle: hexField(h.merkle, 'header.merkle', 32),
      bits: hexField(h.bits, 'header.bits', 4),
      nonce, version, nTx,
    }
  }
  const actual = encodeNode(node).cid
  if (!actual.equals(expected)) throw new Error(`Archive root CID mismatch at height ${height}: ${actual} != ${expected}`)
  return { cid: actual, node, ...(node.header !== undefined ? { header: node.header } : {}), txs }
}

/**
 * Persist decoded canonical DAG fields without interpreting or validating protocol consensus.
 * The caller is responsible for supplying a verified archival block.
 */
export function storeArchivedBlock(db: WritableArchiveDatabase, archive: ArchivedBlock): void {
  db.run('PRAGMA foreign_keys = ON')
  db.run('BEGIN IMMEDIATE')
  try {
    const height = archive.node.height
    const root = archive.cid.toString()
    const headerJson = archive.header ? JSON.stringify({
      previous: bytesToHexLocal(archive.header.previous),
      merkle: bytesToHexLocal(archive.header.merkle),
      bits: bytesToHexLocal(archive.header.bits),
      nonce: archive.header.nonce,
      version: archive.header.version,
      nTx: archive.header.nTx,
    }) : null
    const existing = db.prepare('SELECT dag_cid AS cid, dag_complete AS complete FROM blocks WHERE height = ?').get(height) as
      | { cid: string | null; complete: number | null }
      | null
    if (existing) {
      if (existing.cid !== root || existing.complete !== 1) throw new Error(`Conflicting archival block at height ${height}`)
      if (!loadArchivedBlock(db, height).cid.equals(archive.cid)) throw new Error(`Conflicting archival block at height ${height}`)
      db.run('COMMIT')
      return
    }
    if (archive.txs.length !== archive.node.tx) throw new Error('Archive transaction count mismatch')
    db.prepare(`INSERT INTO blocks (height, hash, time, block, tx, n_tx, dag_version, parent_cid, dag_cid, dag_complete, header_json)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?)`).run(
      height, bytesToHexLocal(archive.node.hash), archive.node.time, archive.node.block, archive.node.tx,
      archive.header?.nTx ?? archive.node.tx,
      archive.node.v, archive.node.parent?.toString() ?? null, root, headerJson,
    )
    const insertTx = db.prepare(`INSERT INTO txs (txid, height, "index", version, locktime, fee, dag_position, dag_valid,
      raw_hex, wtxid_hex, size, weight, merkle_proof_json)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    const insertVin = db.prepare(`INSERT INTO vins
      (tx_id, vin_index, txid_prev, vout_prev, sequence, value, prevout, sig, witness_complete,
        source_height, source_generated)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`)
    const insertWitness = db.prepare('INSERT INTO vin_witness_items (vin_id, item_index, data_hex) VALUES (?, ?, ?)')
    const insertCarrier = db.prepare('INSERT INTO carrier_envelopes (tx_id, vin_index, payload_hex, opcode_byte, canonical_frame) VALUES (?, ?, ?, ?, ?)')
    const insertVout = db.prepare('INSERT INTO vouts (tx_id, vout_index, pubkey, value) VALUES (?, ?, ?, ?)')
    for (const [position, tx] of archive.txs.entries()) {
      if (db.prepare('SELECT 1 FROM txs WHERE txid = ?').get(bytesToHexLocal(tx.node.txid))) {
        throw new Error(`Conflicting archival txid: ${bytesToHexLocal(tx.node.txid)}`)
      }
      const merkleProofJson = tx.node.merkleProof ? JSON.stringify(tx.node.merkleProof.map(bytesToHexLocal)) : null
      const txId = Number(insertTx.run(
        bytesToHexLocal(tx.node.txid), height, tx.node.index, tx.node.version, tx.node.locktime,
        tx.node.fee, position, 0,
        tx.rawBytes ? bytesToHexLocal(tx.rawBytes) : null,
        tx.node.wtxid ? bytesToHexLocal(tx.node.wtxid) : null,
        tx.node.size ?? null, tx.node.weight ?? null,
        merkleProofJson,
      ).lastInsertRowid)
      for (const [index, vin] of tx.vin.entries()) {
        const witness = vin.witness.map(bytesToHexLocal)
        const prev = vin.node.prevout
        const vinId = Number(insertVin.run(
          txId, index, bytesToHexLocal(vin.node.txid), vin.node.vout, vin.node.sequence,
          prev ? prev.value : null, prev ? bytesToHexLocal(prev.script) : null,
          bytesToHexLocal(vin.node.sig),
          prev?.height ?? null,
          prev?.generated !== undefined ? Number(prev.generated) : null,
        ).lastInsertRowid)
        for (const [itemIndex, dataHex] of witness.entries()) insertWitness.run(vinId, itemIndex, dataHex)
      }
      for (const carrier of carrierRecords({
        txid: bytesToHexLocal(tx.node.txid),
        vin: tx.vin.map(vin => ({ txinwitness: vin.witness.map(bytesToHexLocal) })),
        vout: [],
      })) {
        insertCarrier.run(txId, carrier.vin, bytesToHexLocal(carrier.payload), carrier.opcodeByte, Number(carrier.canonicalFrame))
      }
      for (const [index, vout] of tx.vout.entries()) {
        insertVout.run(txId, index, bytesToHexLocal(vout.node.pubkey), vout.node.value)
      }
    }
    db.run('COMMIT')
  } catch (error) {
    db.run('ROLLBACK')
    throw error
  }
}
