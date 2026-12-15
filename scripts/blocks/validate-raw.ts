#!/usr/bin/env bun
/** Read-only replay preflight over cached Tacit blocks; issues go to out/debug/.
 * Rule reference: tacit-spec/SPEC.md §§3.1–3.2 and
 * tacit-spec/dapp/tacit.js validateOutpoint(), tapLeafHash(), tweakedOutputKey().
 * This does NOT port validateOutpoint's proof, state or ancestry decisions.
 */
import { readFileSync, mkdirSync, writeFileSync, existsSync, realpathSync } from 'node:fs'
import { resolve, dirname, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createBitcoinRpcClient, fetchVerboseTx } from '../lib/infra.ts'
import { checkTacitCommitReveal } from '../../src/validator/bitcoin.ts'
import { canonicalRevealAtInput, decodeTacitFrame, discoverCarrierEnvelopes } from '../../src/validator/envelope.ts'
import { outputCandidates } from '../../src/validator/index.ts'
import { flagValue, loadDotEnv, NETWORK_CLI_HELP, parseNetworkCli } from '../utils.ts'
import type { BitcoinTx } from '../../src/common/index.ts'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
loadDotEnv(root)
const args = process.argv.slice(2)
if (args.includes('--help') || args.includes('-h')) {
  console.log(`Usage: bun scripts/blocks/validate-raw.ts [--from <height>] [--to <height>] [options]

Read-only replay preflight over cached Tacit blocks; writes diagnostics to <dataRoot>/debug/ (max 2000 heights per run).

${NETWORK_CLI_HELP}`)
  process.exit(0)
}

const cli = parseNetworkCli(args, root)
const rawDir = resolve(cli.dataRoot, 'tacit-blocks')
const fromFlag = flagValue(args, '--from')
const toFlag = flagValue(args, '--to')
const from = fromFlag !== null ? Number(fromFlag) : cli.config.startHeight
const to = toFlag !== null ? Number(toFlag) : from + 24
if (!Number.isSafeInteger(from) || from < 0 || !Number.isSafeInteger(to) || to < from || to - from > 1999)
  throw new Error('Usage: bun scripts/blocks/validate-raw.ts [--from <height>] [--to <height>] (max 2000 heights)')

const index = JSON.parse(readFileSync(resolve(rawDir, 'index.json'), 'utf8')) as {
  scanned_to?: number
  blocks: { height: number; hash: string; file: string; tacit_count: number }[]
}
if (!Number.isSafeInteger(index.scanned_to) || index.scanned_to! < to || !Array.isArray(index.blocks))
  throw new Error('Requested range is not covered by the cached raw index; fetch missing heights first')
const blocks = new Map<number, (typeof index.blocks)[number]>()
for (const row of index.blocks) {
  if (!Number.isSafeInteger(row.height) || blocks.has(row.height)) throw new Error('Invalid/duplicate raw index height')
  blocks.set(row.height, row)
}
const url = cli.config.bitcoinRpcUrl
const rpc = url ? createBitcoinRpcClient(url, 15000) : null
const previous = new Map<string, BitcoinTx | null>()
interface Issue { height: number; txid?: string; vin?: number; status: 'failed' | 'pending'; check: string; reason: string }
const issues: Issue[] = []
let checked = 0, matched = 0, rpcRequests = 0, candidates = 0
for (let height = from; height <= to; height++) {
  const row = blocks.get(height)
  if (!row) continue // empty only according to the old index, not independently confirmed
  const path = resolve(rawDir, row.file)
  if (!path.startsWith(rawDir + sep) || !realpathSync(path).startsWith(realpathSync(rawDir) + sep))
    throw new Error(`Unsafe raw index path at ${height}`)
  const block = JSON.parse(readFileSync(path, 'utf8')) as {
    height: number; hash: string; tacit_count: number; txs: BitcoinTx[]
  }
  if (block.height !== height || block.hash !== row.hash || block.tacit_count !== row.tacit_count ||
      !Array.isArray(block.txs) || block.txs.length !== row.tacit_count) throw new Error(`Raw index mismatch at ${height}`)
  for (const tx of block.txs) {
    checked++
    issues.push({ height, txid: tx.txid, status: 'pending', check: 'protocol-acceptance',
      reason: 'Opcode validation, asset-input ancestry, proof checks, ordered state and applicable pool finality not yet independently verified' })
    const witnessHex = tx.vin?.[0]?.txinwitness?.[1]
    const envelope = witnessHex && /^(?:[0-9a-fA-F]{2})+$/.test(witnessHex)
      ? decodeTacitFrame(Uint8Array.from(Buffer.from(witnessHex, 'hex')))
      : { ok: false as const, error: 'no witness' }
    if (!envelope.ok) {
      const carriers = discoverCarrierEnvelopes(tx).filter(item => item.vin > 0 && item.payload[0] === 0x6d)
      issues.push({ height, txid: tx.txid, status: carriers.length ? 'pending' : 'failed',
        check: carriers.length ? 'pool-replay' : 'envelope',
        reason: carriers.length ? 'Later-input pool exit needs ordered pool replay and proof verification' : 'No decoded input-zero envelope' })
      continue
    }
    const roles = outputCandidates(envelope.payload)
    candidates += roles.length
    for (const role of roles) {
      if (!Number.isSafeInteger(role.vout) || role.vout < 0 || role.vout >= tx.vout.length)
        issues.push({ height, txid: tx.txid, status: 'failed', check: 'output-position', reason: `Candidate ${role.role} vout ${role.vout} is absent` })
    }
    const input = tx.vin?.[0]
    if (!canonicalRevealAtInput(tx, 0)) {
      issues.push({ height, txid: tx.txid, vin: 0, status: 'failed', check: 'canonical-reveal', reason: 'Noncanonical leaf or witness; archived only' })
      continue
    }
    if (!input?.txid || !Number.isSafeInteger(input.vout) || input.vout! < 0) {
      issues.push({ height, txid: tx.txid, vin: 0, status: 'failed', check: 'commit-outpoint', reason: 'Missing or invalid previous outpoint' })
      continue
    }
    let parent = previous.get(input.txid)
    if (parent === undefined) {
      if (rpc) {
        rpcRequests++
        try { parent = await fetchVerboseTx(rpc, input.txid) }
        catch { parent = null }
      } else parent = null
      previous.set(input.txid, parent)
    }
    if (!parent) {
      issues.push({ height, txid: tx.txid, vin: 0, status: 'pending', check: 'commit-outpoint',
        reason: 'Previous transaction unavailable; cannot check P2TR commit' })
    } else if (!checkTacitCommitReveal(tx, parent)) {
      issues.push({ height, txid: tx.txid, vin: 0, status: 'failed', check: 'commit-outpoint', reason: 'Previous P2TR output does not match NUMS single-leaf commit' })
    } else {
      matched++
    }
  }
}
const report = { from, to, cachedEmpty: to - from + 1 - [...blocks.keys()].filter(height => height >= from && height <= to).length,
  checked, candidates, matchedUnanchoredCommits: matched, rpcRequests, issues,
  notice: 'Matched RPC prevouts are not independently authenticated. No output is credited; opcode rules, ancestry, signatures, proofs, ordered state and external finality are still pending.' }
const debugDir = resolve(cli.dataRoot, 'debug')
mkdirSync(debugDir, { recursive: true })
const reportPath = resolve(debugDir, `validation-${from}-${to}.json`)
if (existsSync(reportPath)) throw new Error(`Refusing to overwrite existing report: ${reportPath}`)
writeFileSync(reportPath, JSON.stringify(report, null, 2) + '\n', { flag: 'wx' })
console.log(JSON.stringify({ reportPath, checked, candidates, matchedUnanchoredCommits: matched, rpcRequests,
  failed: issues.filter(item => item.status === 'failed').length, pending: issues.filter(item => item.status === 'pending').length }))
