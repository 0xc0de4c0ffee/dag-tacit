-- A raw witness can be present in several independently removable block CARs.
CREATE TABLE raw_blob_locations (
  cid TEXT NOT NULL,
  height INTEGER NOT NULL REFERENCES blocks(height) ON DELETE CASCADE,
  block_cid TEXT NOT NULL,
  car_offset INTEGER NOT NULL,
  car_len INTEGER NOT NULL,
  PRIMARY KEY (cid, height)
);
INSERT INTO raw_blob_locations (cid, height, block_cid, car_offset, car_len)
SELECT cid, height, block_cid, car_offset, car_len FROM raw_blobs;
DROP TABLE raw_blobs;
ALTER TABLE raw_blob_locations RENAME TO raw_blobs;
CREATE INDEX idx_raw_blobs_height ON raw_blobs(height);
