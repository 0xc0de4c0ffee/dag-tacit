import { Database } from 'bun:sqlite'
import { existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { btcToSatoshis } from '../../src/indexer/index.ts'
import type { BitcoinTx } from '../../src/common/index.ts'

export interface ReconcileResult {
  blocks: number
  txs: number
  issues: string[]
}

interface ArtifactIndex {
  blocks: { height: number; hash: string; file: string; tacit_count: number }[]
}
interface ArtifactBlock {
  height: number
  hash: string
  tacit_count: number
  txs: BitcoinTx[]
}
interface BlockRow { height: number; hash: string; tx: number }
interface TxRow { id: number; height: number; txid: string; index: number; dag_position: number | null; version: number | null; locktime: number | null }
interface VinRow { id: number; tx_id: number; vin_index: number; txid_prev: string | null; vout_prev: number | null; sequence: number | null; witness_complete: number | null }
interface WitnessRow { vin_id: number; item_index: number; data_hex: string }
interface VoutRow { tx_id: number; vout_index: number; pubkey: string | null; value: number }

/** Read-only archive comparison; neither DB flags nor source bytes establish Tacit acceptance. */
export function reconcileIndexedArtifacts(dbPath: string, blocksDir: string): ReconcileResult {
  if (!existsSync(dbPath)) throw new Error(`Missing database: ${dbPath}`)
  const indexPath = resolve(blocksDir, 'index.json')
  if (!existsSync(indexPath)) throw new Error(`Missing artifact index: ${indexPath}`)
  const index = JSON.parse(readFileSync(indexPath, 'utf8')) as ArtifactIndex
  if (!Array.isArray(index.blocks)) throw new Error('Invalid artifact index')
  const db = new Database(dbPath, { readonly: true, create: false })
  const issues: string[] = []
  let compared = 0
  try {
    // One SQLite read snapshot; no migrations, updates or inferred spent-state checks.
    db.run('BEGIN')
    const tables = new Set((db.query("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[]).map(row => row.name))
    for (const name of ['blocks', 'txs', 'vins', 'vouts', 'vin_witness_items'])
      if (!tables.has(name)) issues.push(`Missing archival DB table ${name}`)
    if (issues.length) {
      db.run('ROLLBACK')
      return { blocks: 0, txs: 0, issues }
    }
    const blocks = db.query('SELECT height, hash, tx FROM blocks').all() as BlockRow[]
    const txs = db.query('SELECT id, height, txid, "index", dag_position, version, locktime FROM txs').all() as TxRow[]
    const vins = db.query('SELECT id, tx_id, vin_index, txid_prev, vout_prev, sequence, witness_complete FROM vins').all() as VinRow[]
    const witnesses = db.query('SELECT vin_id, item_index, data_hex FROM vin_witness_items').all() as WitnessRow[]
    const vouts = db.query('SELECT tx_id, vout_index, pubkey, value FROM vouts').all() as VoutRow[]
    const blockMap = new Map(blocks.map(row => [row.height, row]))
    const indexed = new Set<number>()
    const indexedTxids = new Set<string>()
    const txMap = new Map<number, TxRow[]>()
    const vinMap = new Map<number, VinRow[]>()
    const witnessMap = new Map<number, WitnessRow[]>()
    const voutMap = new Map<number, VoutRow[]>()
    for (const row of txs) {
      const list = txMap.get(row.height) ?? []
      list.push(row)
      txMap.set(row.height, list)
    }
    for (const row of vins) {
      const list = vinMap.get(row.tx_id) ?? []
      list.push(row)
      vinMap.set(row.tx_id, list)
    }
    for (const row of witnesses) {
      const list = witnessMap.get(row.vin_id) ?? []
      list.push(row)
      witnessMap.set(row.vin_id, list)
    }
    for (const row of vouts) {
      const list = voutMap.get(row.tx_id) ?? []
      list.push(row)
      voutMap.set(row.tx_id, list)
    }
    for (const item of index.blocks) {
      if (!Number.isSafeInteger(item.height) || indexed.has(item.height)) {
        issues.push(`Duplicate or invalid indexed height ${item.height}`)
        continue
      }
      indexed.add(item.height)
      const path = resolve(blocksDir, item.file)
      // Never follow absolute paths or ../ from an untrusted index.
      if (!path.startsWith(resolve(blocksDir) + '/') || !existsSync(path)) {
        issues.push(`Missing or unsafe indexed artifact #${item.height}: ${item.file}`)
        continue
      }
      let raw: ArtifactBlock
      try { raw = JSON.parse(readFileSync(path, 'utf8')) as ArtifactBlock }
      catch { issues.push(`Unreadable indexed artifact #${item.height}`); continue }
      if (raw.height !== item.height || raw.hash !== item.hash || !Array.isArray(raw.txs) ||
        raw.txs.length !== item.tacit_count || raw.tacit_count !== item.tacit_count) {
        issues.push(`Index/artifact mismatch #${item.height}`)
        continue
      }
      const block = blockMap.get(item.height)
      if (!block) { issues.push(`Missing DB block #${item.height}`); continue }
      if (block.hash !== raw.hash || block.tx !== raw.txs.length) issues.push(`DB block mismatch #${item.height}`)
      const rows = txMap.get(item.height) ?? []
      if (rows.length !== raw.txs.length) issues.push(`DB tx count mismatch #${item.height}`)
      const seen = new Set<number>()
      for (const [position, tx] of raw.txs.entries()) {
        compared++
        if (indexedTxids.has(tx.txid)) issues.push(`Duplicate indexed txid ${tx.txid}`)
        indexedTxids.add(tx.txid)
        const matches = rows.filter(row => row.txid === tx.txid)
        if (matches.length !== 1) {
          issues.push(`Missing or duplicate DB tx ${tx.txid} at #${item.height}`)
          continue
        }
        const row = matches[0]
        seen.add(row.id)
        if (row.index !== tx.tx_index || row.dag_position !== position ||
          row.version !== tx.version || row.locktime !== tx.locktime) {
          issues.push(`DB tx position/fields mismatch ${tx.txid}`)
        }
        const inputs = (vinMap.get(row.id) ?? []).sort((a, b) => a.vin_index - b.vin_index)
        const outputs = (voutMap.get(row.id) ?? []).sort((a, b) => a.vout_index - b.vout_index)
        if (!Array.isArray(tx.vin) || inputs.length !== tx.vin.length ||
          !Array.isArray(tx.vout) || outputs.length !== tx.vout.length) {
          issues.push(`DB vin/vout count mismatch ${tx.txid}`)
          continue
        }
        for (const [i, input] of tx.vin.entries()) {
          const vin = inputs[i]
          if (vin.vin_index !== i || vin.txid_prev !== (input.txid ?? null) ||
            vin.vout_prev !== (input.vout ?? null) || vin.sequence !== input.sequence) {
            issues.push(`DB vin mismatch ${tx.txid}:${i}`)
          }
          if (!Array.isArray(input.txinwitness) || vin.witness_complete !== 1) {
            issues.push(`Incomplete witness provenance ${tx.txid}:${i}`)
            continue
          }
          const stack = (witnessMap.get(vin.id) ?? []).sort((a, b) => a.item_index - b.item_index)
          if (stack.length !== input.txinwitness.length ||
            stack.some((w, j) => w.item_index !== j || w.data_hex !== input.txinwitness![j].toLowerCase())) {
            issues.push(`DB witness mismatch ${tx.txid}:${i}`)
          }
        }
        for (const [i, output] of tx.vout.entries()) {
          const vout = outputs[i]
          let expectedValue: number
          try { expectedValue = btcToSatoshis(output.value) }
          catch { issues.push(`Invalid source vout value ${tx.txid}:${i}`); continue }
          if (vout.vout_index !== i || vout.value !== expectedValue ||
            vout.pubkey !== (output.scriptPubKey?.hex || null)) {
            issues.push(`DB vout mismatch ${tx.txid}:${i}`)
          }
        }
      }
      for (const row of rows) if (!seen.has(row.id)) issues.push(`Orphan DB tx ${row.txid} at #${item.height}`)
    }
    for (const block of blocks) if (!indexed.has(block.height)) issues.push(`Orphan DB block #${block.height}`)
    for (const row of txs) if (!indexed.has(row.height)) issues.push(`Orphan DB tx ${row.txid} at #${row.height}`)
    db.run('ROLLBACK')
    return { blocks: indexed.size, txs: compared, issues }
  } finally {
    db.close()
  }
}
