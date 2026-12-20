import { test, expect } from 'bun:test'
import { Database } from 'bun:sqlite'
import { readFileSync } from 'node:fs'
import { checkAndHandleReorg } from '../src/ingest.ts'
import type { WorkerEnv } from '../src/index.ts'

test('rollback crosses D1 pages and confirms the surviving tip', async () => {
  const db = new Database(':memory:')
  const migrate = (name: string) => db.exec(readFileSync(new URL(`../migrations/${name}.sql`, import.meta.url), 'utf8'))
  const hash = (height: number) => height.toString(16).padStart(64, '0')
  const server = Bun.serve({
    hostname: '127.0.0.1', port: 0,
    async fetch(request) {
      const { params: [height] } = await request.json() as { params: [number] }
      return Response.json({ result: hash(height > 2 ? height + 10 : height) })
    },
  })
  try {
    db.exec('PRAGMA foreign_keys = ON')
    migrate('0001_init')
    migrate('0002_stats_and_indexes')
    for (let i = 1; i <= 8; i++) {
      db.run('INSERT INTO blocks(height, hash, time, created_at) VALUES (?, ?, 0, 0)', [i, hash(i)])
    }
    const env = {
      BITCOIN_NETWORK: 'mainnet', BITCOIN_RPC_URL: server.url.href,
      DB: {
        prepare(sql: string) {
          return {
            bind(...values: number[]) {
              return { all: () => ({ results: db.query(sql).all(...values) }), run: () => db.run(sql, values) }
            },
            run: () => db.exec(sql),
          }
        },
        batch: (queries: { run(): void }[]) => db.transaction(() => queries.forEach(q => q.run()))(),
      },
    } as unknown as WorkerEnv
    expect(await checkAndHandleReorg(env, 2)).toBe(3)
    expect(db.query('SELECT height FROM blocks ORDER BY height').values()).toEqual([[1], [2]])
    expect(await checkAndHandleReorg(env, 2)).toBeNull()
  } finally {
    server.stop(true)
    db.close()
  }
})
