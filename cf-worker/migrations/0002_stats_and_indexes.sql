CREATE TABLE IF NOT EXISTS meta_stats (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  tacit_blocks INTEGER NOT NULL DEFAULT 0,
  txs INTEGER NOT NULL DEFAULT 0,
  vouts INTEGER NOT NULL DEFAULT 0,
  unspent_vouts INTEGER NOT NULL DEFAULT 0
);

INSERT OR IGNORE INTO meta_stats (id, tacit_blocks, txs, vouts, unspent_vouts)
SELECT
  1,
  (SELECT COUNT(*) FROM blocks WHERE block_cid IS NOT NULL),
  (SELECT COUNT(*) FROM txs),
  (SELECT COUNT(*) FROM vouts),
  (SELECT COUNT(*) FROM vouts WHERE spent_by_txid IS NULL);

CREATE INDEX IF NOT EXISTS idx_vouts_pubkey_unspent ON vouts(pubkey, spent_by_txid, height DESC, n);
CREATE INDEX IF NOT EXISTS idx_vouts_spent_by ON vouts(spent_by_txid);
