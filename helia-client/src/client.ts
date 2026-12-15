import { dagCbor, type DAGCBOR } from '@helia/dag-cbor'
import { car, type Car } from '@helia/car'
import * as dagCborCodec from '@ipld/dag-cbor'
import { CarReader } from '@ipld/car'
import { FsBlockstore } from 'blockstore-fs'
import { FsDatastore } from 'datastore-fs'
import type { Helia } from 'helia'
import { createHeliaLight } from 'helia/light'
import { CID } from 'multiformats/cid'
import { code as rawCode } from 'multiformats/codecs/raw'
import { sha256 } from 'multiformats/hashes/sha2'
import { resolve } from 'node:path'
import { resolveHeliaConfig, type HeliaClientConfig, type HeliaClientInit } from './config.ts'

export interface BlockstoreStats {
  blocks: number
  bytes: number
}

export interface OfflineHeliaClient {
  config: HeliaClientConfig
  helia: Helia
  /** The filesystem child store wrapped by Helia's networked storage. */
  blockstore: FsBlockstore
  datastore: FsDatastore
  dag: DAGCBOR
  carApi: Car
  putRawLeaf(data: Uint8Array): Promise<CID>
  putDagCbor(value: unknown): Promise<CID>
  getDagCbor<T>(cid: CID): Promise<T>
  getBlockBytes(cid: CID): Promise<Uint8Array>
  exportCar(rootCid: CID | CID[]): Promise<Uint8Array>
  importCar(bytes: Uint8Array): Promise<CID[]>
  blockstoreStats(): Promise<BlockstoreStats>
  close(): Promise<void>
}

async function collectBytes(chunks: AsyncGenerator<Uint8Array> | Generator<Uint8Array>): Promise<Uint8Array> {
  const parts: Uint8Array[] = []
  for await (const chunk of chunks) parts.push(chunk)
  return Buffer.concat(parts)
}

/**
 * Create an offline-first Helia client backed by blockstore-fs/datastore-fs.
 * Helia v7 requires an explicit `.start()`; that is only done when
 * `networkEnabled` is true. In the default offline mode the node remains
 * stopped, has no routers/block brokers, and the filesystem stores are opened
 * directly so local DAG-CBOR/CAR operations still work.
 */
export async function createOfflineHeliaClient(init: HeliaClientInit = {}): Promise<OfflineHeliaClient> {
  const config = resolveHeliaConfig(init)
  const blockstore = new FsBlockstore(resolve(config.storeDir, 'blockstore'))
  const datastore = new FsDatastore(resolve(config.storeDir, 'datastore'))

  const heliaInit = {
    blockstore,
    datastore,
    codecs: [dagCborCodec],
    blockBrokers: config.networkEnabled ? undefined : [],
    routers: config.networkEnabled ? undefined : [],
  }

  const helia: Helia = config.networkEnabled
    ? (await import('helia')).createHelia(heliaInit)
    : createHeliaLight(heliaInit)

  if (config.networkEnabled) {
    await helia.start()
  } else {
    // A stopped Helia can still expose its configured blockstore to local
    // codec helpers; the FS stores just need to be opened explicitly.
    await blockstore.open()
    await datastore.open()
  }

  const dag = dagCbor(helia)
  const carApi = car(helia)
  const offline = !config.networkEnabled

  const client: OfflineHeliaClient = {
    config,
    helia,
    blockstore,
    datastore,
    dag,
    carApi,

    async putRawLeaf(data: Uint8Array): Promise<CID> {
      const digest = await sha256.digest(data)
      const cid = CID.createV1(rawCode, digest)
      await helia.blockstore.put(cid, data)
      return cid
    },

    async putDagCbor(value: unknown): Promise<CID> {
      return dag.add(value)
    },

    async getDagCbor<T>(cid: CID): Promise<T> {
      return dag.get<T>(cid)
    },

    async getBlockBytes(cid: CID): Promise<Uint8Array> {
      return collectBytes(helia.blockstore.get(cid, { offline }))
    },

    async exportCar(rootCid: CID | CID[]): Promise<Uint8Array> {
      return collectBytes(carApi.export(rootCid, { offline }))
    },

    async importCar(bytes: Uint8Array): Promise<CID[]> {
      const reader = await CarReader.fromBytes(bytes)
      const roots = await reader.getRoots()
      await carApi.import(reader)
      return roots
    },

    async blockstoreStats(): Promise<BlockstoreStats> {
      let blocks = 0
      let bytes = 0
      for await (const pair of blockstore.getAll()) {
        blocks++
        for await (const chunk of pair.bytes) bytes += chunk.length
      }
      return { blocks, bytes }
    },

    async close(): Promise<void> {
      if (helia.status !== 'stopped') {
        await helia.stop()
      } else {
        await blockstore.close()
        await datastore.close()
      }
    },
  }

  return client
}
