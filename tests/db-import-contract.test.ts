import { expect, test } from 'bun:test'
import { Database } from 'bun:sqlite'
import { existsSync, mkdtempSync, rmSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { txHasTacitEnvelopeStart } from '../src/common/codec.ts'
import type { BitcoinBlock, BitcoinTx } from '../src/common/index.ts'

// Real strict mainnet capture fixture; the raw-artifact format contains only the
// Tacit-bearing txs while tx_count retains the full Bitcoin block transaction count.
const STRICT_BLOCK = JSON.parse(
  readFileSync(join(import.meta.dir, 'fixtures/strict-block-948876.json'), 'utf8'),
) as BitcoinBlock

function buildFixtureRawBlock() {
  const txs: BitcoinTx[] = STRICT_BLOCK.tx.filter(tx => txHasTacitEnvelopeStart(tx))
  const block = {
    height: STRICT_BLOCK.height,
    hash: STRICT_BLOCK.hash,
    previousblockhash: STRICT_BLOCK.previousblockhash ?? null,
    time: STRICT_BLOCK.time,
    tx_count: STRICT_BLOCK.nTx ?? STRICT_BLOCK.tx.length,
    tacit_count: txs.length,
    txs,
  }
  const entry = {
    tacit_block: 0,
    height: block.height,
    hash: block.hash,
    time: block.time,
    tacit_count: block.tacit_count,
    file: `block-${block.height}.json`,
  }
  return { entry, block }
}

function writeFixtureBlocksDir(dir: string) {
  const { entry, block } = buildFixtureRawBlock()
  writeFileSync(join(dir, 'index.json'), JSON.stringify({ blocks: [entry] }))
  writeFileSync(join(dir, entry.file), JSON.stringify(block))
  return { entry, block }
}

test('JSON import does not migrate an existing database without explicit opt-in', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dag-import-contract-'))
  const blocksDir = mkdtempSync(join(tmpdir(), 'dag-import-src-'))
  try {
    writeFixtureBlocksDir(blocksDir)
    const path = join(dir, 'dag-tacit.sqlite')
    const db = new Database(path)
    db.run('CREATE TABLE user_data (value TEXT)')
    db.run("INSERT INTO user_data VALUES ('preserve')")
    db.close()
    const result = Bun.spawnSync(
      [process.execPath, 'scripts/db/import.ts', '--out-dir', dir, '--blocks-dir', blocksDir, '--from', '948876', '--to', '948876'],
      { cwd: join(import.meta.dir, '..') },
    )
    expect(result.exitCode).not.toBe(0)
    expect(new TextDecoder().decode(result.stderr)).toContain('--migrate')
    const unchanged = new Database(path, { readonly: true })
    try {
      expect(unchanged.query('SELECT value FROM user_data').get()).toEqual({ value: 'preserve' })
      expect(unchanged.query("SELECT name FROM sqlite_master WHERE name='__dag_migrations'").get()).toBeNull()
    } finally {
      unchanged.close()
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
    rmSync(blocksDir, { recursive: true, force: true })
  }
})

test('JSON import still initializes a fresh isolated database', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dag-import-new-'))
  const blocksDir = mkdtempSync(join(tmpdir(), 'dag-import-src-'))
  try {
    writeFixtureBlocksDir(blocksDir)
    const result = Bun.spawnSync(
      [process.execPath, 'scripts/db/import.ts', '--out-dir', dir, '--blocks-dir', blocksDir, '--from', '948876', '--to', '948876'],
      { cwd: join(import.meta.dir, '..') },
    )
    expect(result.exitCode).toBe(0)
    expect(existsSync(join(dir, 'dag-tacit.sqlite'))).toBe(true)
  } finally {
    rmSync(dir, { recursive: true, force: true })
    rmSync(blocksDir, { recursive: true, force: true })
  }
})

test('fresh archive import never stores positive proof or accepted-mint flags from partial checks', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dag-import-unverified-'))
  const blocksDir = mkdtempSync(join(tmpdir(), 'dag-import-src-'))
  try {
    writeFixtureBlocksDir(blocksDir)
    const run = Bun.spawnSync(
      [process.execPath, 'scripts/db/import.ts', '--out-dir', dir, '--blocks-dir', blocksDir, '--from', '948876', '--to', '948876'],
      { cwd: join(import.meta.dir, '..') },
    )
    expect(run.exitCode).toBe(0)
    const db = new Database(join(dir, 'dag-tacit.sqlite'), { readonly: true })
    try {
      const flags = db.query(`SELECT mint_valid, commitment_valid, issuer_sig_valid, burn_valid, blinding_valid
        FROM txs`).all() as Record<string, number | null>[]
      expect(flags.length).toBeGreaterThan(0)
      for (const row of flags) {
        expect(row.mint_valid).toBeNull()
        expect(Object.values(row).includes(1)).toBe(false)
      }
    } finally { db.close() }
  } finally {
    rmSync(dir, { recursive: true, force: true })
    rmSync(blocksDir, { recursive: true, force: true })
  }
})

test('indexed artifacts fail closed and roll back previously inserted blocks', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dag-import-rollback-'))
  try {
    const { entry: first, block: original } = buildFixtureRawBlock()
    const run = () => Bun.spawnSync([process.execPath, 'scripts/db/import.ts', '--out-dir', join(dir, 'db'),
      '--blocks-dir', dir, '--migrate'], { cwd: join(import.meta.dir, '..') })
    const artifact = (name: string, block: typeof original) => writeFileSync(join(dir, name), JSON.stringify(block))
    const setIndex = (entries: unknown[]) => writeFileSync(join(dir, 'index.json'), JSON.stringify({ blocks: entries }))
    const count = () => {
      const db = new Database(join(dir, 'db', 'dag-tacit.sqlite'), { readonly: true })
      try { return (db.query('SELECT count(*) AS n FROM blocks').get() as { n: number }).n }
      finally { db.close() }
    }
    artifact('first.json', original)
    const second = { ...original, height: original.height + 1, hash: 'a'.repeat(64) }
    artifact('second.json', second)
    const entry = { ...first, file: 'first.json' }
    const next = { ...first, height: second.height, hash: second.hash, file: 'second.json' }

    setIndex([entry, { ...next, file: 'missing.json' }])
    let result = run()
    expect(result.exitCode).not.toBe(0)
    expect(new TextDecoder().decode(result.stderr)).toContain('Missing indexed block artifact')
    expect(count()).toBe(0)

    setIndex([entry, { ...next, tacit_count: next.tacit_count + 1 }])
    result = run()
    expect(result.exitCode).not.toBe(0)
    expect(new TextDecoder().decode(result.stderr)).toContain('Index/artifact mismatch')
    expect(count()).toBe(0)

    setIndex([entry, next])
    result = run()
    expect(result.exitCode).not.toBe(0)
    expect(new TextDecoder().decode(result.stderr)).toContain('Conflicting duplicate txid')
    expect(count()).toBe(0)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('new JSON rows require CID fields, but an empty witness is captured', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dag-import-cid-fields-'))
  try {
    const { entry: first, block: original } = buildFixtureRawBlock()
    const run = () => Bun.spawnSync([process.execPath, 'scripts/db/import.ts', '--out-dir', join(dir, 'db'),
      '--blocks-dir', dir, '--migrate'], { cwd: join(import.meta.dir, '..') })
    const count = () => {
      const db = new Database(join(dir, 'db', 'dag-tacit.sqlite'), { readonly: true })
      try { return (db.query('SELECT count(*) AS n FROM blocks').get() as { n: number }).n }
      finally { db.close() }
    }
    const second = structuredClone(original)
    second.height = original.height + 1
    second.hash = 'b'.repeat(64)
    second.txs = [second.txs[0]]
    second.tacit_count = 1
    second.txs[0].txid = 'c'.repeat(64)
    delete second.txs[0].hex
    delete second.txs[0].hash
    delete second.txs[0].size
    delete second.txs[0].weight
    writeFileSync(join(dir, 'first.json'), JSON.stringify(original))
    writeFileSync(join(dir, 'index.json'), JSON.stringify({ blocks: [
      { ...first, file: 'first.json' },
      { ...first, height: second.height, hash: second.hash, tacit_count: 1, file: 'second.json' },
    ] }))
    for (const field of ['tx_index', 'version', 'locktime', 'sequence', 'txinwitness']) {
      const bad = structuredClone(second)
      const firstTx = bad.txs[0] as unknown as Record<string, unknown>
      const firstVin = bad.txs[0].vin[0] as unknown as Record<string, unknown>
      if (field === 'sequence' || field === 'txinwitness') delete firstVin[field]
      else delete firstTx[field]
      writeFileSync(join(dir, 'second.json'), JSON.stringify(bad))
      const result = run()
      expect(result.exitCode).not.toBe(0)
      expect(new TextDecoder().decode(result.stderr)).toContain(field === 'sequence' || field === 'txinwitness'
        ? 'sequence/witness' : field)
      expect(count()).toBe(0)
    }
    for (const mutate of [
      (bad: typeof second) => { bad.txs[0].fee = -0.1 },
      (bad: typeof second) => { bad.txs[0].vout[0].value = -1 },
      (bad: typeof second) => { bad.txs[0].tx_index = bad.tx_count },
      (bad: typeof second) => { bad.txs[0].vin[0].txinwitness![1] = 'not hex' },
      (bad: typeof second) => { bad.txs[0].vin[0].coinbase = '01' },
    ]) {
      const bad = structuredClone(second)
      mutate(bad)
      writeFileSync(join(dir, 'second.json'), JSON.stringify(bad))
      const result = run()
      expect(result.exitCode).not.toBe(0)
      expect(count()).toBe(0)
    }
    second.txs[0].vin[0].txinwitness = []
    writeFileSync(join(dir, 'second.json'), JSON.stringify(second))
    const result = run()
    expect(new TextDecoder().decode(result.stderr)).toBe('')
    expect(result.exitCode).toBe(0)
    expect(count()).toBe(2)
    const db = new Database(join(dir, 'db', 'dag-tacit.sqlite'), { readonly: true })
    try {
      const vin = db.query('SELECT id, witness_complete FROM vins WHERE tx_id = (SELECT id FROM txs WHERE txid = ?) AND vin_index = 0')
        .get(second.txs[0].txid) as { id: number; witness_complete: number }
      expect(vin.witness_complete).toBe(1)
      expect(db.query('SELECT count(*) AS n FROM vin_witness_items WHERE vin_id = ?').get(vin.id)).toEqual({ n: 0 })
    } finally { db.close() }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
