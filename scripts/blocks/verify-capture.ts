#!/usr/bin/env bun
// Locally verify a captured run: header hash/PoW, parent linkage, raw merkle
// root, and txid order for every block in bitcoin-blocks/. Uses only captured
// data; not difficulty retargeting or Tacit acceptance.
import { readFileSync, readdirSync } from 'node:fs'
import { resolve } from 'node:path'
import { verifyCapturedBlock } from '../../src/validator/index.ts'
import { normalizeNetwork, type BitcoinBlock, type BitcoinNetwork } from '../../src/common/index.ts'

const runDir = process.argv[2]
if (process.argv.includes('--help') || process.argv.includes('-h')) {
  console.log('Usage: bun scripts/blocks/verify-capture.ts <out/<network>/<run>>')
  process.exit(0)
}
if (!runDir) throw new Error('Usage: bun scripts/blocks/verify-capture.ts out/<network>/<run>')
const dir = resolve(runDir, 'bitcoin-blocks')
const manifestRaw = JSON.parse(readFileSync(resolve(dir, 'manifest.json'), 'utf8')) as {
  network: string; first: number; last: number; hashes: string[]
}
const manifest = { ...manifestRaw, network: normalizeNetwork(manifestRaw.network) }
const heights = readdirSync(dir).filter(f => /^\d+\.json$/.test(f)).map(f => Number(f.split('.')[0])).sort((a, b) => a - b)
if (!Number.isSafeInteger(manifest.first) || manifest.first < 0 || !Number.isSafeInteger(manifest.last) || manifest.last < manifest.first ||
    heights.length !== manifest.last - manifest.first + 1 || heights.some((height, i) => height !== manifest.first + i)) throw new Error('manifest range mismatch')
if (heights.length !== manifest.hashes.length) throw new Error('manifest/file count mismatch')
if (heights[0] !== manifest.first || heights[heights.length - 1] !== manifest.last)
  throw new Error('manifest range mismatch')

let previous: string | undefined
for (let i = 0; i < heights.length; i++) {
  const height = heights[i]
  const block = JSON.parse(readFileSync(resolve(dir, `${height}.json`), 'utf8')) as BitcoinBlock
  if (block.height !== height) throw new Error(`declared height mismatch at ${height}`)
  if (block.hash.toLowerCase() !== manifest.hashes[i]) throw new Error(`manifest hash mismatch at ${height}`)
  const verified = verifyCapturedBlock(block, previous, manifest.network)
  previous = verified.hash
}
console.log(JSON.stringify({
  network: manifest.network, blocks: heights.length, first: manifest.first, last: manifest.last,
  headerLinked: true, merkleVerified: true, powVerified: true, txidOrderVerified: true,
}))
