import { expect, test } from 'bun:test'
import { encodeNode, encodeRawLeaf } from '../src/indexer/index.ts'
import { assembleCarFile, createCarEntry } from '../src/indexer/car.ts'
import { decodeArchiveCar } from '../src/validator/index.ts'
import { projectTacitRecords } from '../src/validator/index.ts'

const u8 = (...parts: (number | Uint8Array)[]): Uint8Array => {
  const arrays = parts.map(p => typeof p === 'number' ? Uint8Array.of(p) : p)
  const out = new Uint8Array(arrays.reduce((n, a) => n + a.length, 0))
  let offset = 0
  for (const a of arrays) { out.set(a, offset); offset += a.length }
  return out
}
const bytes = (n: number, fill = 1) => new Uint8Array(n).fill(fill)
const le16 = (n: number) => Uint8Array.of(n & 0xff, (n >> 8) & 0xff)

function cetchPayload(): Uint8Array {
  const ticker = new TextEncoder().encode('TEST')
  return u8(0x21, ticker.length, ticker, 8, bytes(33), bytes(8), le16(0), bytes(32), le16(0))
}
const push = (data: Uint8Array): Uint8Array =>
  data.length <= 75
    ? u8(data.length, data)
    : u8(0x4c, data.length, data)

function envelopeScript(payload: Uint8Array): Uint8Array {
  return u8(32, bytes(32, 0x22), 0xac, 0x00, 0x63,
    push(new TextEncoder().encode('TACIT')), push(Uint8Array.of(1)), push(payload), 0x68)
}

async function archive(payload: Uint8Array, inputCount = 1, indices = [3]): Promise<Awaited<ReturnType<typeof decodeArchiveCar>>> {
  const entries: ReturnType<typeof encodeNode>[] = []
  const add = (value: unknown) => { const entry = encodeNode(value); entries.push(entry); return entry.cid }
  const script = envelopeScript(payload)
  const witness = [bytes(64, 0x11), script, u8(0xc0, bytes(32, 0x33))]
  const vins = Array.from({ length: inputCount }, (_, i) => ({
    txid: bytes(32, 0x44), vout: i, sequence: 0xffffffff, witness,
    sig: new Uint8Array(), prevout: null,
  }))
  const vouts = [{ pubkey: new Uint8Array(), value: 0 }]
  const txs = indices.map((index, i) => add({
    index, txid: bytes(32, 0x55 + i), fee: 0, version: 2, locktime: 0,
    vin: vins, vout: vouts,
  }))
  const root = add({
    height: 1200, hash: bytes(32, 0x66), parent: null, block: 0, tx: indices.length,
    time: 1700000000, txs, v: 1,
  })
  return decodeArchiveCar(assembleCarFile(root, entries.map(e => createCarEntry(e.cid, e.bytes))))
}

test('projects typed records with DAG position, CIDs and decoded operation', async () => {
  const decoded = await archive(cetchPayload())
  const records = projectTacitRecords(decoded)
  expect(records).toHaveLength(1)
  const record = records[0]!
  expect(record.height).toBe(1200)
  expect(record.txIndex).toBe(3)
  expect(record.vin).toBe(0)
  expect(record.status).toBe('canonical')
  expect(record.canonicalReveal).toBe(true)
  expect(record.opcodeByte).toBe(0x21)
  expect(record.operation?.kind).toBe('etch')
  expect(record.txCid).toBe(decoded.txs[0]!.cid.toString())
  expect(record.vinCid).toBe(decoded.txs[0]!.cid.toString())
  expect(record.witnessCid).toBeNull()
})

test('projects later-input carriers in Bitcoin input order', async () => {
  const decoded = await archive(cetchPayload(), 2)
  const records = projectTacitRecords(decoded)
  expect(records.map(record => record.vin)).toEqual([0, 1])
})

test('projection preserves gaps but rejects duplicate and reversed positions', async () => {
  for (const indices of [[3, 3], [8, 3]]) {
    const block = await archive(cetchPayload(), 2, indices)
    expect(() => projectTacitRecords(block)).toThrow('Non-increasing')
  }
  const ordered = await archive(cetchPayload(), 2, [3, 8])
  expect(projectTacitRecords(ordered).map(r => [r.txIndex, r.vin])).toEqual([[3, 0], [3, 1], [8, 0], [8, 1]])
})
