#!/usr/bin/env bun
import { readFileSync, existsSync } from 'fs'
import { resolve, dirname } from 'path'
import { fileURLToPath } from 'url'
import { openDb } from './client.ts'
import * as s from './schema.ts'
import { eq, and, sql } from 'drizzle-orm'
import { TacitEnvelopeScanner } from '../../src/validator/envelope.ts'
import { parseCetchPayload, parseTPetchWirePayload } from '../../src/validator/index.ts'
import { hexToBytes } from '../../src/indexer/index.ts'
import { deriveAssetId } from '../../src/validator/index.ts'
import { carrierRecords } from '../../src/validator/envelope.ts'
import { validateStrictSourceTx } from '../../src/validator/bitcoin.ts'
import { assetOutputWire } from '../../src/validator/index.ts'
import { outputCandidates } from '../../src/validator/index.ts'
import { candidateAssetAssociation } from '../../src/validator/index.ts'
import { canonicalRevealAtInput } from '../../src/validator/envelope.ts'
import type { BitcoinTx } from '../../src/common/index.ts'

const __dirname = dirname(fileURLToPath(import.meta.url))
const ROOT = resolve(__dirname, '../..')

const argv = process.argv.slice(2)
const fromFlag = argv.includes('--from') ? parseInt(argv[argv.indexOf('--from') + 1]) : 0
const toFlag = argv.includes('--to') ? parseInt(argv[argv.indexOf('--to') + 1]) : 0
const force = argv.includes('--force')
const allowMigration = argv.includes('--migrate')
const outDir = (() => { const i = argv.indexOf('--out-dir'); return i >= 0 ? resolve(argv[i + 1]) : resolve(ROOT, 'out', 'sqlite') })()
const DB_PATH = resolve(outDir, 'dag-tacit.sqlite')
const BLOCKS_DIR = (() => { const i = argv.indexOf('--blocks-dir'); return i >= 0 ? resolve(argv[i + 1]) : resolve(ROOT, 'out', 'tacit-blocks') })()

if (argv.includes('--help') || argv.includes('-h')) {
  console.log(`Usage: bun run db:import [options]\n\nImport tacit-block artifacts into SQLite.\n\nOptions:\n  --from <height>  Starting BTC block height\n  --to <height>    Ending BTC block height\n  --out-dir <path> Output directory (default: out/sqlite/)\n  --blocks-dir <path> Block artifact directory (default: out/tacit-blocks/)\n  --migrate        Explicitly allow additive migration of an existing database\n  --help           Show this help\n\nBack up and rehearse on a copy before migrating an existing DB. For a complete re-import use a new --out-dir.`)
  process.exit(0)
}

type RawBlock = { height: number; hash: string; previousblockhash: string | null; time: number; tx_count: number; tacit_count: number; txs: BitcoinTx[] }
type IndexEntry = { tacit_block: number; height: number; hash: string; time: number; tacit_count: number; file: string }

function hex(b: Uint8Array): string { return Buffer.from(b).toString('hex') }
const envelopeScanner = new TacitEnvelopeScanner()
function btcSat(btc: number): number { return Math.max(0, Math.floor(btc * 1e8 + 0.5)) }

if (!existsSync(resolve(BLOCKS_DIR, 'index.json'))) { console.error('Run "bun run fetch" first'); process.exit(1) }

if (force) {
  console.error('--force is disabled: back up the existing DB and re-import into a fresh --out-dir')
  process.exit(1)
}
if (existsSync(DB_PATH) && !allowMigration) {
  console.error('Existing database: import requires --migrate to allow additive schema changes. Back up and rehearse on a copy first.')
  process.exit(1)
}
// Per-database migrations are additive; existing DBs require explicit opt-in.
const { spawnSync } = await import('child_process')
const ma = [resolve(__dirname, 'migrate.ts')]
if (outDir !== resolve(ROOT, 'out', 'sqlite')) ma.push('--out-dir', outDir)
const mr = spawnSync(process.execPath, ma, { cwd: ROOT, stdio: 'inherit' })
if (mr.status !== 0) process.exit(mr.status ?? 1)

const db = openDb(DB_PATH)
const idx = JSON.parse(readFileSync(resolve(BLOCKS_DIR, 'index.json'), 'utf8')) as { blocks: IndexEntry[] }
let blks = idx.blocks
if (fromFlag) blks = blks.filter(b => b.height >= fromFlag)
let importedHeights: Set<number> | undefined
if (!fromFlag && !force) {
  importedHeights = new Set(
    db.select({ h: s.blocks.height }).from(s.blocks).all().map(r => r.h)
  )
  if (importedHeights.size) blks = blks.filter(b => !importedHeights!.has(b.height))
}
if (toFlag) blks = blks.filter(b => b.height <= toFlag)
if (!blks.length) {
  if (importedHeights?.size) {
    const idx2 = JSON.parse(readFileSync(resolve(BLOCKS_DIR, 'index.json'), 'utf8')) as { scanned_to?: number }
    const at = idx2.scanned_to ?? Math.max(...importedHeights)
    console.log(`Up to date at block #${at} (${importedHeights.size} tacit blocks, scanned to #${idx2.scanned_to ?? at})`)
  } else {
    console.log('No blocks match range')
  }
  process.exit(0)
}
console.log(`Importing ${blks.length} blocks`)
const logEvery = Math.max(1, Math.floor(blks.length / 20))

let bc = 0, tc = 0, vc = 0, voc = 0, ac = 0
const t0 = Date.now()

// Lookup only; accepted mint counts require ordered proof/state replay.
const assetHexToId = new Map<string, number>()
for (const row of db.select({ id: s.assets.id, assetId: s.assets.assetId }).from(s.assets).all()) {
  assetHexToId.set(row.assetId, row.id)
}

db.run('BEGIN TRANSACTION')
try {
  for (const entry of blks) {
    const p = resolve(BLOCKS_DIR, entry.file)
    if (!existsSync(p)) throw new Error(`Missing indexed block artifact #${entry.height}: ${p}`)
    const raw = JSON.parse(readFileSync(p, 'utf8')) as RawBlock
    if (raw.height !== entry.height || raw.hash !== entry.hash || raw.tacit_count !== entry.tacit_count ||
        !Array.isArray(raw.txs) || raw.txs.length !== entry.tacit_count) {
      throw new Error(`Index/artifact mismatch for block #${entry.height}: ${p}`)
    }

    db.insert(s.blocks).values({
      height: entry.height, hash: raw.hash,
      time: raw.time, block: entry.tacit_block, tx: raw.tacit_count, nTx: raw.tx_count,
    }).onConflictDoNothing().run()
    bc++
    if (bc % logEvery === 0) {
      const rate = (bc / ((Date.now() - t0) / 1000)).toFixed(1)
      console.log(`  #${entry.height}  +${raw.tacit_count} envs  (${bc}/${blks.length}) ${rate} blk/s`)
    }
    let bt: number | undefined
    if (raw.tacit_count > 100 || raw.tx_count > 5000) {
      bt = Date.now()
      console.log(`  ⏳ #${entry.height}: ${raw.tacit_count} envs, ${raw.tx_count} txs — processing…`)
    }

      for (const [dagPosition, tx] of raw.txs.entries()) {
      const fee = typeof tx.fee === 'number' ? btcSat(tx.fee) : null
      const observation = envelopeScanner.scan(tx).observations.find(item => item.opcodeName !== null) ?? null
      const env = observation && observation.opcodeName
        ? { ok: true as const, opcode: observation.opcodeName, payload: observation.payload }
        : { ok: false as const, opcode: '', payload: null }
      // Every row must retain the fields needed to reproduce its DAG CID.
      for (const field of ['tx_index', 'version', 'locktime'] as const) {
        if (!Number.isInteger(tx[field])) {
          throw new Error(`Missing or invalid ${field} for tx ${tx.txid} in block #${entry.height}`)
        }
      }
      if (!Array.isArray(tx.vin)) {
        throw new Error(`Missing vin for tx ${tx.txid} in block #${entry.height}`)
      }
      for (const [vi, vin] of tx.vin.entries()) {
        if (!vin || !Number.isInteger(vin.sequence) || !Array.isArray(vin.txinwitness) ||
            !vin.txinwitness.every(item => typeof item === 'string')) {
          throw new Error(`Missing or invalid sequence/witness for tx ${tx.txid} vin ${vi} in block #${entry.height}`)
        }
      }
      validateStrictSourceTx(tx, raw.tx_count)

      // Check if tx already imported BEFORE any state mutations (idempotent re-runs)
      const existing = db.select({
        id: s.txs.id, height: s.txs.height, index: s.txs.index,
        version: s.txs.version, locktime: s.txs.locktime, fee: s.txs.fee,
      }).from(s.txs).where(eq(s.txs.txid, tx.txid)).get()
      if (existing) {
        if (existing.height !== entry.height || existing.index !== tx.tx_index ||
            existing.version !== tx.version || existing.locktime !== tx.locktime ||
            existing.fee !== fee) {
          throw new Error(`Conflicting duplicate txid ${tx.txid} in block #${entry.height}`)
        }
        const vins = db.select({
          id: s.vins.id, txidPrev: s.vins.txidPrev, voutPrev: s.vins.voutPrev,
          sequence: s.vins.sequence, value: s.vins.value, prevout: s.vins.prevout,
          sig: s.vins.sig, sourceHeight: s.vins.sourceHeight, sourceGenerated: s.vins.sourceGenerated,
          witnessComplete: s.vins.witnessComplete,
        }).from(s.vins).where(eq(s.vins.txId, existing.id)).orderBy(s.vins.vinIndex).all()
        const vouts = db.select({ value: s.vouts.value, pubkey: s.vouts.pubkey })
          .from(s.vouts).where(eq(s.vouts.txId, existing.id)).orderBy(s.vouts.voutIndex).all()
        const vinMismatch = vins.length !== tx.vin.length || vins.some((v, i) => {
          const input = tx.vin[i]
          const expectedPrevoutValue = input.prevout ? btcSat(input.prevout.value) : null
          const expectedPrevoutScript = input.prevout?.scriptPubKey?.hex ?? null
          const expectedSig = input.scriptSig?.hex ?? ''
          const expectedHeight = input.prevout?.height ?? null
          const expectedGenerated = input.prevout?.generated === undefined ? null : Number(input.prevout.generated)
          const expectedWitness = (input.txinwitness ?? []).map(item => item.toLowerCase())
          const storedWitness = db.select({ itemIndex: s.vinWitnessItems.itemIndex, dataHex: s.vinWitnessItems.dataHex })
            .from(s.vinWitnessItems).where(eq(s.vinWitnessItems.vinId, v.id)).orderBy(s.vinWitnessItems.itemIndex).all()
          return v.txidPrev !== (input.txid ?? null) || v.voutPrev !== (input.vout ?? null) ||
            v.sequence !== input.sequence || v.value !== expectedPrevoutValue ||
            v.prevout !== expectedPrevoutScript || v.sig !== expectedSig ||
            v.sourceHeight !== expectedHeight || v.sourceGenerated !== expectedGenerated ||
            v.witnessComplete !== 1 || storedWitness.length !== expectedWitness.length ||
            storedWitness.some((w, index) => w.itemIndex !== index || w.dataHex !== expectedWitness[index])
        })
        if (vinMismatch || vouts.length !== tx.vout.length ||
            vouts.some((v, i) => v.value !== btcSat(tx.vout[i].value) ||
              v.pubkey !== (tx.vout[i].scriptPubKey?.hex || null))) {
          throw new Error(`Conflicting duplicate txid ${tx.txid} content in block #${entry.height}`)
        }
        tc++
        continue
      }

       let opcode = '', opcodeByte: number | undefined, payloadHex = '', assetHex: string | null = null
       let commitmentValid: number | null = null, commitmentError: string | null = null
      let issuerSigValid: number | null = null, issuerSigError: string | null = null
      let burnValid: number | null = null, blindingValid: number | null = null
      if (env.ok && env.payload) {
        opcode = env.opcode
        opcodeByte = env.payload[0]
        payloadHex = hex(env.payload)
         const candidate = candidateAssetAssociation(env.payload, tx.txid).candidate
         assetHex = candidate ? hex(candidate) : null
      }

      // Resolve hex assetId → integer FK (may be missing for non-tacit txs)
      let assetId: number | null = assetHex ? (assetHexToId.get(assetHex) ?? null) : null

      const txRow = db.insert(s.txs).values({
        txid: tx.txid, height: entry.height, index: tx.tx_index!,
        version: tx.version!, locktime: tx.locktime!, fee,
         envelopeValid: env.ok ? 1 : 0, opcode, opcodeByte, assetId, payloadHex, mintValid: null,
        dagPosition,
        commitmentValid, commitmentError, issuerSigValid, issuerSigError,
        burnValid, blindingValid,
      }).returning({ id: s.txs.id }).get()
      if (!txRow) throw new Error(`Failed to insert tx ${tx.txid} in block #${entry.height}`)
      const txId = txRow.id
      tc++

      // Archive every framed input independently. No row means "not captured",
      // not "invalid"; canonical framing is still not consensus acceptance.
      for (const carrier of carrierRecords(tx)) {
        db.insert(s.carrierEnvelopes).values({
          txId, vinIndex: carrier.vin, payloadHex: hex(carrier.payload),
          opcodeByte: carrier.opcodeByte, canonicalFrame: carrier.canonicalFrame ? 1 : 0,
        }).run()
      }

      // Vins — one row per input
      for (let vi = 0; vi < tx.vin.length; vi++) {
        const v = tx.vin[vi]
        const vinRow = db.insert(s.vins).values({
          txId, vinIndex: vi,
          txidPrev: v.txid || null, voutPrev: v.vout ?? null,
          sequence: v.sequence as number,
          value: v.prevout ? btcSat(v.prevout.value) : null,
          prevout: v.prevout?.scriptPubKey?.hex ?? null,
          prevoutAddress: v.prevout?.scriptPubKey?.address ?? null,
          sig: v.scriptSig?.hex ?? '',
          witnessComplete: 1,
          sourceHeight: v.prevout?.height ?? null,
          sourceGenerated: v.prevout?.generated === undefined ? null : Number(v.prevout.generated),
        }).returning({ id: s.vins.id }).get()
        if (!vinRow) throw new Error(`Failed to insert vin ${vi} for tx ${tx.txid}`)
        const vinId = vinRow.id
        for (const [itemIndex, dataHex] of (v.txinwitness ?? []).entries()) {
          db.insert(s.vinWitnessItems).values({ vinId, itemIndex, dataHex: dataHex.toLowerCase() }).run()
        }
        vc++
      }

       // Spec-derived candidate positions. Unreviewed and malformed layouts
       // remain unknown rather than inventing notes from a raw count byte.
        const canonical = !!canonicalRevealAtInput(tx, 0)
        const decodedOutputs = env.ok && canonical ? assetOutputWire(env.payload) : null
        const candidateVouts = new Set(
          env.ok && canonical ? outputCandidates(env.payload)
           .filter(candidate => candidate.role === 'asset-note')
           .map(candidate => candidate.vout) : [],
       )
       // Vouts — one row per output
       for (let vo = 0; vo < tx.vout.length; vo++) {
         const o = tx.vout[vo]
         const isTacit = candidateVouts.has(vo) ? 1 : 0
        const voutAssetHex = isTacit && env.ok && (env.payload[0] === 0x21 || env.payload[0] === 0x27)
          ? hex(deriveAssetId(tx.txid))
          : isTacit ? assetHex : null
        const voutAssetId: number | null = voutAssetHex ? (assetHexToId.get(voutAssetHex) ?? null) : null

         const outputWire = isTacit ? decodedOutputs?.find(output => output.vout === vo) : null
         const commitmentC = outputWire ? hex(outputWire.commitment) : null
         const encryptedAmount = outputWire?.encryptedAmount ? hex(outputWire.encryptedAmount) : null

        db.insert(s.vouts).values({
          txId, voutIndex: vo,
          value: btcSat(o.value), pubkey: o.scriptPubKey?.hex || null,
          address: o.scriptPubKey?.address || null,
          scriptType: o.scriptPubKey?.type || null,
          isTacit, assetId: voutAssetId,
          commitmentC,
          encryptedAmount,
        }).run()
        voc++
      }

      // Track spends: look up prevout tx by txid, mark its vouts as spent
      for (const vin of tx.vin) {
        if (vin.txid && typeof vin.vout === 'number') {
          const prevTx = db.select({ id: s.txs.id }).from(s.txs).where(eq(s.txs.txid, vin.txid)).get()
          if (prevTx) {
            db.update(s.vouts).set({ spent: 1, spentInTxId: txId })
              .where(and(eq(s.vouts.txId, prevTx.id), eq(s.vouts.voutIndex, vin.vout))).run()
          }
        }
      }

      // Asset definitions — CETCH (etch) and T_PETCH (cap-defined)
      if (env.ok && env.payload[0] === 0x21) {
        const asset = parseCetchPayload(tx.txid, env.payload, entry.height, raw.time)
        if (asset) {
          const isNonMintable = asset.mint_authority.every(b => b === 0)
          const etchTx = db.select({ id: s.txs.id }).from(s.txs).where(eq(s.txs.txid, tx.txid)).get()
          const insertedAsset = db.insert(s.assets).values({
            assetId: hex(asset.asset_id), ticker: asset.ticker, decimals: asset.decimals,
            kind: 'cetch', isMintable: isNonMintable ? 0 : 1,
            mintAuthority: isNonMintable ? null : hex(asset.mint_authority),
            commitC: hex(asset.commitment), amountCt: hex(asset.amountCt || new Uint8Array(8)),
            etchTxId: etchTx?.id ?? txId,
            imageUri: asset.image_uri || null,
          }).returning({ id: s.assets.id }).get()
          if (!insertedAsset) throw new Error(`Failed to insert asset for tx ${tx.txid}`)
          ac++
          // Cache the new asset id for later lookups
          const newId = insertedAsset.id
          // Backfill txs.assetId FK for the CETCH etch tx (was null at insert time)
          db.update(s.txs).set({ assetId: newId }).where(eq(s.txs.txid, tx.txid)).run()
          assetHexToId.set(hex(asset.asset_id), newId)
        }
      } else if (env.ok && env.payload[0] === 0x27 && assetHex) {
        const params = parseTPetchWirePayload(env.payload)
        if (params) {
          if (!assetHexToId.has(assetHex)) {
            const insertedAsset = db.insert(s.assets).values({
              assetId: assetHex, kind: 't_petch', ticker: params.ticker, decimals: params.decimals,
              capAmount: params.cap_amount, mintLimit: params.mint_limit,
              mintStartHeight: params.mintStartHeight || null,
              mintEndHeight: params.mintEndHeight || null,
               mintedCount: null,
              etchTxId: txId,
              imageUri: params.imageUri || null,
            }).returning({ id: s.assets.id }).get()
            if (!insertedAsset) throw new Error(`Failed to insert T_PETCH asset for tx ${tx.txid}`)
            ac++
            assetHexToId.set(assetHex, insertedAsset.id)
          }
        }
      }
    }
    if (bt) {
      console.log(`  ✓ #${entry.height} done in ${((Date.now() - bt) / 1000).toFixed(1)}s`)
    }
  }
  db.run('COMMIT')
  const elapsed = ((Date.now() - t0) / 1000).toFixed(1)
  console.log(`Done: ${bc} blocks, ${tc} txs, ${vc} vins, ${voc} vouts, ${ac} assets in ${elapsed}s → ${outDir === resolve(ROOT, 'out', 'sqlite') ? 'out/sqlite/dag-tacit.sqlite' : DB_PATH}`)
} catch (e) { db.run('ROLLBACK'); console.error('Import failed:', e); process.exit(1) }
