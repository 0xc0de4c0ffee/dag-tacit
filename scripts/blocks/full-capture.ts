import { existsSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import type { BitcoinBlock, BitcoinNetwork, BitcoinRpcClient } from '../../src/common/index.ts'
import { validateRpcBlock, verifyCapturedBlock } from '../../src/validator/index.ts'

export interface FullCaptureManifest {
  network: string
  first: number
  last: number
  hashes: string[]
  /** Whether this capture ran raw header/tx/merkle/witness checks inline. */
  rawVerified: boolean
}

/** Keep the complete RPC evidence separate from filtered Tacit DAG inputs. */
export async function captureFullBlocks(
  rpc: BitcoinRpcClient, root: string, network: BitcoinNetwork, first: number, last: number,
  { verifyRaw = true, beforeRpc }: { verifyRaw?: boolean; beforeRpc?: () => Promise<void> } = {},
): Promise<FullCaptureManifest> {
  if (!Number.isSafeInteger(first) || first < 0 || !Number.isSafeInteger(last) || last < first || last === Number.MAX_SAFE_INTEGER)
    throw new Error('Full capture requires a bounded nonnegative height range')
  const dir = resolve(root, 'bitcoin-blocks')
  const manifestFile = resolve(dir, 'manifest.json')
  if (existsSync(manifestFile))
    throw new Error('Full capture destination already has a manifest; use a new run directory')
  // A previous aborted run must be reviewed, not silently completed as if
  // every block belonged to this same chain and requested range.
  if (existsSync(dir) && readdirSync(dir).length)
    throw new Error('Full capture destination contains partial evidence; use a new run directory')
  const hashes: string[] = []
  let previous: string | undefined
  mkdirSync(root, { recursive: true })
  mkdirSync(dir) // Exclusive reservation; never reuse even an empty interrupted run.
  await beforeRpc?.()
  for (let height = first; height <= last; height++) {
    const hash = await rpc('getblockhash', [height])
    if (typeof hash !== 'string' || !/^[0-9a-fA-F]{64}$/.test(hash))
      throw new Error(`Invalid block hash at ${height}`)
    const block = await rpc('getblock', [hash, 3]) as BitcoinBlock
    validateRpcBlock(block, height)
    const ordered = await rpc('getblock', [hash, 1]) as { tx?: unknown }
    if (!Array.isArray(ordered?.tx) || ordered.tx.length !== block.tx.length ||
        ordered.tx.some((id, index) => typeof id !== 'string' ||
          id.toLowerCase() !== block.tx[index]?.txid?.toLowerCase()))
      throw new Error(`Bitcoin transaction ordering mismatch at ${height}`)
    if (block.hash.toLowerCase() !== hash.toLowerCase())
      throw new Error(`Block hash changed at ${height}`)
    if (previous && block.previousblockhash?.toLowerCase() !== previous)
      throw new Error(`Broken Bitcoin parent link at ${height}`)
    // Core's coinbase has no prevout, and legacy inputs need no witness.
    // Preserve original RPC fields, only adding the actual block position.
    const tx = block.tx.map((item, index) => {
      if (!/^[0-9a-fA-F]{64}$/.test(item.txid) ||
          !Array.isArray(item.vin) || item.vin.length === 0 ||
          !Array.isArray(item.vout) ||
          typeof item.hex !== 'string' || !/^(?:[0-9a-fA-F]{2})+$/.test(item.hex) ||
          item.vout.some((out, n) => out.n !== n ||
            !Number.isFinite(out.value) || out.value < 0 ||
            !/^(?:[0-9a-fA-F]{2})*$/.test(out.scriptPubKey?.hex ?? '!')))
        throw new Error(`Incomplete raw Bitcoin transaction at ${height}:${index}`)
      if (index === 0 && (item.vin.length !== 1 ||
          !/^(?:[0-9a-fA-F]{2})+$/.test(item.vin[0].coinbase ?? '') ||
          !Number.isSafeInteger(item.vin[0].sequence) ||
          item.vin[0].sequence! < 0 || item.vin[0].sequence! > 0xffffffff))
        throw new Error(`Missing coinbase at ${height}`)
      if (index > 0 && item.vin.some(vin =>
        !/^[0-9a-fA-F]{64}$/.test(vin.txid ?? '') ||
         !Number.isSafeInteger(vin.vout) || vin.vout! < 0 || vin.vout! > 0xffffffff ||
         !Number.isSafeInteger(vin.sequence) || vin.sequence! < 0 || vin.sequence! > 0xffffffff ||
         vin.coinbase !== undefined ||
        (vin.txinwitness !== undefined &&
          (!Array.isArray(vin.txinwitness) ||
            vin.txinwitness.some(w => !/^(?:[0-9a-fA-F]{2})*$/.test(w))))))
        throw new Error(`Incomplete Bitcoin input at ${height}:${index}`)
      return { ...item, tx_index: index }
    })
    if (new Set(tx.map(item => item.txid.toLowerCase())).size !== tx.length)
      throw new Error(`Duplicate transaction IDs at ${height}`)
    // Locally verify header hash/PoW, parent link, merkle root and txid order.
    if (verifyRaw) verifyCapturedBlock({ ...block, tx }, previous, network)
    // Recheck the active chain before writing each block.
    if ((await rpc('getblockhash', [height]) as string)?.toLowerCase() !== hash.toLowerCase())
      throw new Error(`Chain changed while capturing ${height}`)
    writeFileSync(resolve(dir, `${height}.json`), JSON.stringify({ ...block, tx }))
    hashes.push(hash.toLowerCase())
    previous = hash.toLowerCase()
  }
  // Do not publish a complete manifest when a reorg occurred mid-range.
  for (let height = first; height <= last; height++)
    if ((await rpc('getblockhash', [height]) as string).toLowerCase() !== hashes[height - first])
      throw new Error(`Chain changed after capture at ${height}; partial files are retained`)
  const manifest = { network, first, last, hashes, rawVerified: verifyRaw }
  writeFileSync(manifestFile, JSON.stringify(manifest, null, 2))
  return manifest
}
