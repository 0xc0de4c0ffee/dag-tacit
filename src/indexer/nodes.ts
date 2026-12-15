import { CID } from 'multiformats/cid'
import {
  btcToSatoshis,
  buildMerkleTree,
  encodeNode,
  encodeRawLeaf,
  extractMerkleBranch,
  hexToBytes,
  txHasTacitEnvelopeStart,
} from '../common/codec.ts'
import { LARGE_WITNESS_LINK_BYTES, SCHEMA_VERSION } from '../common/config.ts'
import type {
  BitcoinBlock,
  BitcoinHeaderEvidence,
  BitcoinVin,
  BitcoinVout,
  Block,
  CidMap,
  ProcessedBlock,
  Tx,
  VinEntry,
  VinPrevout,
  VoutEntry,
} from '../common/types.ts'

// ============================================================================
// IPLD Node Builders & Stateless Block Processor
//
// RPC-source and proof-of-work validation lives in the validator layer; this file only
// shapes already-captured Bitcoin data into IPLD DAG-CBOR nodes.
// ============================================================================

export interface BlockSourceOptions {
  /** Full ordered list of display-order txids in the Bitcoin block for Merkle inclusion proofs. */
  allBlockTxids?: readonly string[]
}

/** Build a VinEntry node. Absent prevout is null, never a zero placeholder. */
export function buildVinEntry(vin: BitcoinVin, witnessItems: (Uint8Array | CID)[] = []): VinEntry {
  let prevout: VinPrevout | null = null
  if (vin.prevout) {
    const scriptHex = vin.prevout.scriptPubKey?.hex
    if (typeof scriptHex !== 'string') throw new Error('Missing prevout scriptPubKey.hex')
    prevout = {
      value: btcToSatoshis(vin.prevout.value),
      script: hexToBytes(scriptHex),
      ...(vin.prevout.height !== undefined ? { height: vin.prevout.height } : {}),
      ...(vin.prevout.generated !== undefined ? { generated: vin.prevout.generated } : {}),
    }
  }
  return {
    txid: vin.txid ? hexToBytes(vin.txid) : new Uint8Array(32),
    vout: vin.vout ?? 0,
    sequence: vin.sequence ?? 0,
    witness: witnessItems,
    sig: vin.scriptSig?.hex ? hexToBytes(vin.scriptSig.hex) : new Uint8Array(0),
    prevout,
  }
}

/** Build a VoutEntry node. */
export function buildVoutEntry(vout: BitcoinVout): VoutEntry {
  return {
    pubkey: hexToBytes(vout.scriptPubKey.hex ?? ''),
    value: btcToSatoshis(vout.value ?? 0),
  }
}

/** Build a Tx node. Absent fee is null, never a zero placeholder. */
export function buildTxNode(
  tx: Pick<BitcoinBlock['tx'][number], 'txid' | 'fee' | 'version' | 'locktime'>,
  txIndex: number,
  vin: VinEntry[],
  vout: VoutEntry[],
): Tx {
  return {
    index: txIndex,
    txid: hexToBytes(tx.txid),
    fee: tx.fee === undefined ? null : btcToSatoshis(tx.fee),
    version: tx.version ?? 0,
    locktime: tx.locktime ?? 0,
    vin,
    vout,
  }
}

/** Build validated BitcoinHeaderEvidence from RPC block fields when all 6 fields are present. */
export function buildHeaderEvidence(block: BitcoinBlock): BitcoinHeaderEvidence | undefined {
  const previous = block.height === 0 && !block.previousblockhash ? '00'.repeat(32) : block.previousblockhash
  if (previous && block.merkleroot && block.bits &&
      block.version !== undefined && block.nonce !== undefined && block.nTx !== undefined) {
    if (!/^[a-fA-F0-9]{64}$/.test(previous) ||
        !/^[a-fA-F0-9]{64}$/.test(block.merkleroot) ||
        !/^[a-fA-F0-9]{8}$/.test(block.bits) ||
        !Number.isInteger(block.version) || block.version < -0x80000000 || block.version > 0x7fffffff ||
        !Number.isInteger(block.nonce) || block.nonce < 0 || block.nonce > 0xffffffff ||
        !Number.isSafeInteger(block.nTx) || block.nTx < 1)
      throw new Error('Invalid Bitcoin RPC header evidence')
    return {
      previous: hexToBytes(previous),
      merkle: hexToBytes(block.merkleroot),
      bits: hexToBytes(block.bits),
      nonce: block.nonce,
      version: block.version,
      nTx: block.nTx,
    }
  }
  return undefined
}

/** Build a Block node (2-level DAG: Block -> Tx[], inline header, parent link chain). */
export function buildBlockNode(
  block: BitcoinBlock,
  tacitBlockIndex: number,
  prevCid: CID | null,
  txCids: CID[],
  tacitTxCount: number,
): Block {
  const node: Block = {
    height: block.height,
    hash: hexToBytes(block.hash),
    parent: prevCid ?? null,
    block: tacitBlockIndex,
    tx: tacitTxCount,
    time: block.time,
    txs: [...txCids],
    v: SCHEMA_VERSION,
  }
  const headerEvidence = buildHeaderEvidence(block)
  if (headerEvidence) {
    node.header = headerEvidence
  }
  return node
}

/**
 * Process a Bitcoin block into deterministic IPLD DAG-CBOR nodes.
 * Stateless: requires only `(block, tacitBlockIndex, prevBlockCid)`.
 */
export function processBlock(
  block: BitcoinBlock,
  tacitBlockIndex: number,
  prevBlockCid: CID | null,
  options: BlockSourceOptions = {},
): ProcessedBlock | null {
  const selected: { tx: BitcoinBlock['tx'][number]; txIndex: number }[] = []
  for (let i = 0; i < block.tx.length; i++) {
    const tx = block.tx[i]
    if (!txHasTacitEnvelopeStart(tx)) continue
    selected.push({
      tx,
      txIndex: typeof tx.tx_index === 'number' ? tx.tx_index : i,
    })
  }

  if (selected.length === 0) return null

  const cids: CidMap = new Map()
  const txCids: CID[] = []
  if (options.allBlockTxids !== undefined &&
      (!Number.isSafeInteger(block.nTx) || options.allBlockTxids.length !== block.nTx)) {
    throw new Error('allBlockTxids must list every Bitcoin tx in the block')
  }
  const merkleTxids = options.allBlockTxids ??
    (typeof block.nTx === 'number' && block.tx.length === block.nTx
      ? block.tx.map(t => t.txid)
      : undefined)
  const merkleLevels = merkleTxids ? buildMerkleTree(merkleTxids) : undefined

  for (const { tx, txIndex } of selected) {
    const vins: VinEntry[] = []

    for (let i = 0; i < tx.vin.length; i++) {
      const witness = tx.vin[i].txinwitness || []
      const witnessItems: (Uint8Array | CID)[] = []
      for (let j = 0; j < witness.length; j++) {
        const wBytes = hexToBytes(witness[j])
        if (wBytes.length > LARGE_WITNESS_LINK_BYTES) {
          const { cid: wCid, bytes: wBlockBytes } = encodeRawLeaf(wBytes)
          cids.set(`witness-${tx.txid}-${i}-${j}`, { cid: wCid, bytes: wBlockBytes })
          witnessItems.push(wCid)
        } else {
          witnessItems.push(wBytes)
        }
      }
      vins.push(buildVinEntry(tx.vin[i], witnessItems))
    }

    const vouts: VoutEntry[] = tx.vout.map(buildVoutEntry)

    const txNode = buildTxNode(tx, txIndex, vins, vouts)
    if (tx.hash !== undefined) txNode.wtxid = hexToBytes(tx.hash)
    if (tx.size !== undefined) txNode.size = tx.size
    if (tx.weight !== undefined) txNode.weight = tx.weight
    if (merkleLevels && merkleTxids && txIndex < merkleTxids.length) {
      txNode.merkleProof = [...extractMerkleBranch(merkleLevels, txIndex).branch]
    }

    const { cid: txCid, bytes: txBytes } = encodeNode(txNode)
    cids.set(`tx-${tx.txid}`, { cid: txCid, bytes: txBytes, node: txNode })
    txCids.push(txCid)
  }

  const blockNode = buildBlockNode(block, tacitBlockIndex, prevBlockCid, txCids, selected.length)
  const { cid: blockCid, bytes: blockBytes } = encodeNode(blockNode)
  cids.set('block', { cid: blockCid, bytes: blockBytes, node: blockNode })

  return {
    blockCid,
    blockBytes,
    tacitTxCount: selected.length,
    cids,
  }
}
