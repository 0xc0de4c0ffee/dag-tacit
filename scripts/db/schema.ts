import { sqliteTable, text, integer, index, uniqueIndex, primaryKey, type AnySQLiteColumn } from 'drizzle-orm/sqlite-core'
import type { InferSelectModel } from 'drizzle-orm'

// ── Blocks ──
export const blocks = sqliteTable('blocks', {
  height: integer('height').primaryKey(),
  hash: text('hash').notNull(),
  time: integer('time').notNull(),
  block: integer('block').notNull(),
  tx: integer('tx').notNull().default(0),
  nTx: integer('n_tx').default(0),
  dagVersion: integer('dag_version'),
  parentCid: text('parent_cid'),
  dagCid: text('dag_cid'),
  dagComplete: integer('dag_complete'),
  headerJson: text('header_json'),
})

// ── Assets (CETCH/T_PETCH definitions) ──
export const assets = sqliteTable('assets', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  assetId: text('asset_id').notNull().unique(),
  ticker: text('ticker').notNull(),
  decimals: integer('decimals').notNull(),
  kind: text('kind').notNull(),
  isMintable: integer('is_mintable').default(0),
  mintAuthority: text('mint_authority'),
  capAmount: text('cap_amount'),
  mintLimit: text('mint_limit'),
  mintStartHeight: integer('mint_start_height'),
  mintEndHeight: integer('mint_end_height'),
  mintedCount: integer('minted_count').default(0),
  commitC: text('commit_c'),
  amountCt: text('amount_ct'),
  etchTxId: integer('etch_tx_id').notNull().references((): AnySQLiteColumn => txs.id),
  imageUri: text('image_uri'),
})

// ── Transactions ──
export const txs = sqliteTable('txs', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  txid: text('txid').notNull(),
  height: integer('height').notNull().references(() => blocks.height),
  index: integer('index').notNull(),
  version: integer('version').notNull(),
  locktime: integer('locktime').notNull(),
  fee: integer('fee'),
  envelopeValid: integer('envelope_valid').default(0),
  opcode: text('opcode'),
  opcodeByte: integer('opcode_byte'),
  assetId: integer('asset_id').references((): AnySQLiteColumn => assets.id),
  payloadHex: text('payload_hex'),
  chainStatus: text('chain_status').default('confirmed'),
  mintValid: integer('mint_valid'),
  commitmentValid: integer('commitment_valid'),
  commitmentError: text('commitment_error'),
  issuerSigValid: integer('issuer_sig_valid'),
  issuerSigError: text('issuer_sig_error'),
  burnValid: integer('burn_valid'),
  blindingValid: integer('blinding_valid'),
  dagPosition: integer('dag_position'),
  dagValid: integer('dag_valid'),
  rawHex: text('raw_hex'),
  wtxidHex: text('wtxid_hex'),
  size: integer('size'),
  weight: integer('weight'),
  merkleProofJson: text('merkle_proof_json'),
}, t => ({
  txidIdx: uniqueIndex('txs_txid_idx').on(t.txid),
  heightIdx: index('txs_height_idx').on(t.height),
  assetIdx: index('txs_asset_idx').on(t.assetId),
  opcodeIdx: index('txs_opcode_idx').on(t.opcode),
  dagPositionIdx: uniqueIndex('txs_height_dag_position_idx').on(t.height, t.dagPosition),
}))

// ── Transaction inputs (one per vin[]) ──
export const vins = sqliteTable('vins', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  txId: integer('tx_id').notNull().references(() => txs.id),
  vinIndex: integer('vin_index').notNull(),
  txidPrev: text('txid_prev'),
  voutPrev: integer('vout_prev'),
  sequence: integer('sequence').notNull(),
  value: integer('value'),
  prevout: text('prevout'),
  prevoutAddress: text('prevout_address'),
  sig: text('sig').notNull(),
  witnessComplete: integer('witness_complete').notNull(),
  sourceHeight: integer('source_height'),
  sourceGenerated: integer('source_generated'),
}, t => ({
  txIdIdx: index('vins_tx_id_idx').on(t.txId),
  prevIdx: index('vins_prev_idx').on(t.txidPrev, t.voutPrev),
}))

// Raw per-input Tacit envelopes (capture only; no consensus acceptance).
export const carrierEnvelopes = sqliteTable('carrier_envelopes', {
  txId: integer('tx_id').notNull().references(() => txs.id),
  vinIndex: integer('vin_index').notNull(),
  payloadHex: text('payload_hex').notNull(),
  opcodeByte: integer('opcode_byte').notNull(),
  canonicalFrame: integer('canonical_frame').notNull(),
}, t => ({
  pk: primaryKey({ columns: [t.txId, t.vinIndex] }),
}))

// ── Archival witness stack (all items, in wire order) ──
export const vinWitnessItems = sqliteTable('vin_witness_items', {
  vinId: integer('vin_id').notNull().references(() => vins.id),
  itemIndex: integer('item_index').notNull(),
  dataHex: text('data_hex').notNull(),
}, t => ({
  pk: primaryKey({ columns: [t.vinId, t.itemIndex] }),
}))

// ── Transaction outputs (one per vout[]) ──
export const vouts = sqliteTable('vouts', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  txId: integer('tx_id').notNull().references(() => txs.id),
  voutIndex: integer('vout_index').notNull(),
  pubkey: text('pubkey'),
  value: integer('value').notNull().default(0),
  address: text('address'),
  scriptType: text('script_type'),
  isTacit: integer('is_tacit').default(0),
  assetId: integer('asset_id').references((): AnySQLiteColumn => assets.id),
  commitmentC: text('commitment_c'),
  encryptedAmount: text('encrypted_amount'),
  spent: integer('spent').default(0),
  spentInTxId: integer('spent_in_tx_id'),
}, t => ({
  txIdIdx: index('vouts_tx_id_idx').on(t.txId),
  addrIdx: index('vouts_addr_idx').on(t.address),
  assetIdx: index('vouts_asset_idx').on(t.assetId),
  spentIdx: index('vouts_spent_idx').on(t.spent),
}))

// ── Types ──
export type Block = InferSelectModel<typeof blocks>
export type Asset = InferSelectModel<typeof assets>
export type Tx = InferSelectModel<typeof txs>
export type Vin = InferSelectModel<typeof vins>
export type Vout = InferSelectModel<typeof vouts>
export type VinWitnessItem = InferSelectModel<typeof vinWitnessItems>
export type CarrierEnvelope = InferSelectModel<typeof carrierEnvelopes>
