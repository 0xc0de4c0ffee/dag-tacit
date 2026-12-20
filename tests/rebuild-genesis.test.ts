import { expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { rebuildGenesisRange } from '../scripts/blocks/rebuild-genesis.ts'
import type { BitcoinRpcClient, BitcoinBlock, BitcoinTx } from '../src/common/index.ts'

const poolLeaf = `20${'11'.repeat(32)}ac00630554414349540101016d68`
const parent: BitcoinTx = {
  txid: 'aa'.repeat(32), vin: [],
  vout: [{ value: 0.01, scriptPubKey: { hex: `5120${'22'.repeat(32)}` } }],
}
const carrier: BitcoinTx = {
  txid: 'bb'.repeat(32),
  vin: [
    { txid: parent.txid, vout: 0, txinwitness: [] },
    { txid: parent.txid, vout: 0, txinwitness: ['11'.repeat(64), poolLeaf, `c0${'33'.repeat(32)}`] },
  ],
  vout: [{ value: 0.005, scriptPubKey: { hex: '51' } }],
}

test('fresh bounded capture retains later-input pool witness, hydrates prevouts and leaves acceptance pending', async () => {
  const temp = mkdtempSync(join(tmpdir(), 'dag-rebuild-'))
  try {
    const calls: string[] = []
    const rpc = (async (method: string, params: unknown[] = []) => {
      calls.push(method)
      if (method === 'getblockhash') return 'cc'.repeat(32)
      if (method === 'getblock') return {
        height: 948242, hash: 'cc'.repeat(32), time: 1, nTx: 2, tx: [carrier],
      } satisfies BitcoinBlock
      if (method === 'getrawtransaction') return parent
      throw new Error('unexpected RPC')
    }) as BitcoinRpcClient
    const out = join(temp, 'rebuild')
    const debug = join(temp, 'debug')
    const result = await rebuildGenesisRange(rpc, out, debug, 948242, 948242)
    expect(result).toEqual({ scannedTo: 948242, tacitBlocks: 1, transactions: 1, parentTransactions: 1, issues: 2 })
    expect(calls.filter(method => method === 'getrawtransaction')).toHaveLength(1)
    const raw = JSON.parse(readFileSync(join(out, '948242.json'), 'utf8'))
    expect(raw.txs[0].vin[1].txinwitness[1]).toBe(poolLeaf)
    expect(raw.txs[0].vin[0].prevout.scriptPubKey.hex).toBe(parent.vout[0].scriptPubKey.hex)
    expect(existsSync(join(out, 'parents', `${parent.txid}.json`))).toBe(true)
    const issues = JSON.parse(readFileSync(join(debug, '948242-debug.json'), 'utf8')).issues
    expect(issues.map((item: { status: string }) => item.status)).toEqual(['pending', 'pending'])
    await expect(rebuildGenesisRange(rpc, out, debug, 948242, 948242)).rejects.toThrow('unused output')
  } finally {
    rmSync(temp, { recursive: true, force: true })
  }
})

test('missing previous transaction stops checkpoint instead of inventing prevout', async () => {
  const temp = mkdtempSync(join(tmpdir(), 'dag-rebuild-'))
  try {
    const rpc = (async (method: string) => {
      if (method === 'getblockhash') return 'cc'.repeat(32)
      if (method === 'getblock') return { height: 948242, hash: 'cc'.repeat(32), time: 1, tx: [carrier] }
      throw new Error('parent unavailable')
    }) as BitcoinRpcClient
    const out = join(temp, 'rebuild')
    await expect(rebuildGenesisRange(rpc, out, join(temp, 'debug'), 948242, 948242)).rejects.toThrow('parent unavailable')
    expect(existsSync(join(out, 'index.json'))).toBe(false)
    const error = JSON.parse(readFileSync(join(temp, 'debug', '948242-error.json'), 'utf8'))
    expect(error.status).toBe('pending')
    expect(error.reason).toContain('parent unavailable')
  } finally {
    rmSync(temp, { recursive: true, force: true })
  }
})

test('rejects malformed parent IDs before requesting a parent or writing a checkpoint', async () => {
  const temp = mkdtempSync(join(tmpdir(), 'dag-rebuild-'))
  try {
    const invalid = { ...carrier, vin: [{ ...carrier.vin[0]!, txid: 'g'.repeat(64) }, carrier.vin[1]!] }
    const rpc = (async (method: string) => {
      if (method === 'getblockhash') return 'cc'.repeat(32)
      if (method === 'getblock') return { height: 948242, hash: 'cc'.repeat(32), time: 1, tx: [invalid] }
      throw new Error('unexpected parent request')
    }) as BitcoinRpcClient
    const out = join(temp, 'rebuild')
    await expect(rebuildGenesisRange(rpc, out, join(temp, 'debug'), 948242, 948242)).rejects.toThrow('invalid previous outpoint')
    expect(existsSync(join(out, 'index.json'))).toBe(false)
  } finally {
    rmSync(temp, { recursive: true, force: true })
  }
})
