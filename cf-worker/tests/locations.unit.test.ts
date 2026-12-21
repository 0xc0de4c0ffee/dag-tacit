import { test, expect } from 'bun:test'
import { Database } from 'bun:sqlite'
import { readFileSync } from 'node:fs'

test('migration retains existing witness locations when a duplicate is rolled back', () => {
  const db = new Database(':memory:')
  const migrate = (name: string) => db.exec(readFileSync(new URL(`../migrations/${name}.sql`, import.meta.url), 'utf8'))
  const hash = (height: number) => height.toString(16).padStart(64, '0')
  try {
    db.exec('PRAGMA foreign_keys = ON')
    migrate('0001_init')
    migrate('0002_stats_and_indexes')
    for (let i = 1; i <= 8; i++) {
      db.run('INSERT INTO blocks(height, hash, time, created_at) VALUES (?, ?, 0, 0)', [i, hash(i)])
    }
    db.exec("INSERT INTO raw_blobs VALUES ('leaf', 2, 'first', 10, 80)")
    migrate('0003_raw_blob_locations')
    db.exec("INSERT OR REPLACE INTO raw_blobs VALUES ('leaf', 7, 'second', 11, 80)")
    expect(db.query('SELECT count(*) FROM raw_blobs').values()).toEqual([[2]])
    db.exec('DELETE FROM blocks WHERE height >= 3')
    expect(db.query('SELECT block_cid FROM raw_blobs').values()).toEqual([['first']])
  } finally {
    db.close()
  }
})
