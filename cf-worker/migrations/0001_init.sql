-- D1 schema for dag-tacit Cloudflare Worker (Block -> Tx[], CAR-only in R2)
-- Relational index holding CIDv1 + exact CAR byte-range (car_offset, car_len) pointers for O(1) range reads.
-- Zero raw witness scripts or raw tx hex blobs stored in SQL; 1 R2 put per Tacit block.

CREATE TABLE IF NOT EXISTS blocks (
  height INTEGER PRIMARY KEY,
  hash TEXT NOT NULL UNIQUE,
  prev_hash TEXT,
  time INTEGER NOT NULL,
  tacit_index INTEGER,          -- 0-based index among tacit-bearing blocks (NULL if 0 tacit txs)
  block_cid TEXT,               -- CIDv1 of Block DAG-CBOR root inside cars/<block_cid>.car
  parent_cid TEXT,              -- previous tacit Block CID
  tx_count INTEGER NOT NULL DEFAULT 0,
  car_offset INTEGER,           -- byte offset of Block DAG-CBOR payload inside cars/<block_cid>.car
  car_len INTEGER,              -- byte length of Block DAG-CBOR payload
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS txs (
  txid TEXT PRIMARY KEY,
  height INTEGER NOT NULL,
  tx_index INTEGER NOT NULL,
  tx_cid TEXT NOT NULL,         -- CIDv1 of Tx DAG-CBOR node inside cars/<block_cid>.car
  block_cid TEXT NOT NULL,
  fee INTEGER,                  -- nullable satoshis (never 0 placeholder)
  has_merkle_proof INTEGER NOT NULL DEFAULT 0,
  car_offset INTEGER NOT NULL,  -- byte offset of Tx DAG-CBOR payload inside cars/<block_cid>.car
  car_len INTEGER NOT NULL,     -- byte length of Tx DAG-CBOR payload
  FOREIGN KEY (height) REFERENCES blocks(height) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS raw_blobs (
  cid TEXT PRIMARY KEY,         -- CIDv1 of >64KB raw (0x55) witness blob inside cars/<block_cid>.car
  height INTEGER NOT NULL,
  block_cid TEXT NOT NULL,
  car_offset INTEGER NOT NULL,
  car_len INTEGER NOT NULL,
  FOREIGN KEY (height) REFERENCES blocks(height) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS vouts (
  txid TEXT NOT NULL,
  n INTEGER NOT NULL,
  height INTEGER NOT NULL,
  pubkey TEXT NOT NULL,         -- scriptPubKey hex
  value INTEGER NOT NULL,       -- satoshis
  spent_by_txid TEXT,           -- populated when spent by an indexed tx
  PRIMARY KEY (txid, n),
  FOREIGN KEY (txid) REFERENCES txs(txid) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_blocks_cid ON blocks(block_cid);
CREATE INDEX IF NOT EXISTS idx_txs_height ON txs(height);
CREATE INDEX IF NOT EXISTS idx_txs_cid ON txs(tx_cid);
CREATE INDEX IF NOT EXISTS idx_raw_blobs_height ON raw_blobs(height);
CREATE INDEX IF NOT EXISTS idx_vouts_pubkey ON vouts(pubkey);
CREATE INDEX IF NOT EXISTS idx_vouts_height ON vouts(height);
