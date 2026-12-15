import type { BitcoinBlock, BitcoinRpcClient, BitcoinTx, PinServiceConfig, RpcMethod, RpcParams } from '../../src/common/index.ts'

// ============================================================================
// Bitcoin JSON-RPC Client
// ============================================================================

export function createBitcoinRpcClient(url: string, timeoutMs = 0): BitcoinRpcClient {
  if (!url || url.includes('YOUR_KEY')) throw new Error('BITCOIN_RPC_URL not configured')
  const parsed = new URL(url)
  const authorization = parsed.username
    ? `Basic ${btoa(`${decodeURIComponent(parsed.username)}:${decodeURIComponent(parsed.password)}`)}`
    : undefined
  parsed.username = ''
  parsed.password = ''
  const endpoint = parsed.toString()
  let reqs = 0
  return async function rpc(method: RpcMethod, params: RpcParams = []): Promise<unknown> {
    const ac = timeoutMs > 0 ? new AbortController() : undefined
    const timer = ac ? setTimeout(() => ac.abort(), timeoutMs) : undefined
    try {
      const r = await fetch(endpoint, {
        method: 'POST',
        headers: authorization
          ? { 'content-type': 'application/json', authorization }
          : { 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', method, params, id: ++reqs }),
        signal: ac?.signal,
      })
      if (!r.ok) throw new Error(`HTTP ${r.status}: ${(await r.text()).slice(0, 200)}`)
      const d = await r.json() as { error?: { message: string }; result: unknown }
      if (d.error) throw new Error(d.error.message)
      return d.result
    } finally {
      if (timer) clearTimeout(timer)
    }
  }
}

/** Probe-only verbosity-2 fetch (no prevouts; never use directly for deterministic CAR generation). */
export async function fetchVerboseBlock(rpc: BitcoinRpcClient, height: number): Promise<BitcoinBlock> {
  const hash = await rpc('getblockhash', [height]) as string
  return rpc('getblock', [hash, 2]) as Promise<BitcoinBlock>
}

/** Canonical verbosity-3 fetch with full `vin[].prevout` undo data for deterministic CAR generation. */
export async function fetchVerboseBlockWithPrevouts(rpc: BitcoinRpcClient, height: number): Promise<BitcoinBlock> {
  const hash = await rpc('getblockhash', [height]) as string
  return rpc('getblock', [hash, 3]) as Promise<BitcoinBlock>
}

export async function fetchBlockHeaderWithTxids(rpc: BitcoinRpcClient, height: number): Promise<{ hash: string; tx: string[] }> {
  const hash = await rpc('getblockhash', [height]) as string
  return rpc('getblock', [hash, 1]) as Promise<{ hash: string; tx: string[] }>
}

export async function fetchVerboseTx(rpc: BitcoinRpcClient, txid: string, blockhash?: string): Promise<BitcoinTx> {
  return rpc('getrawtransaction', [txid, true, blockhash]) as Promise<BitcoinTx>
}

// ============================================================================
// IPFS / Filecoin Pinning Service
// ============================================================================

export type PinResult = { ok: true; cid: string; url?: string } | { ok: false; error: string }

export interface PinService { pin(carBytes: Uint8Array, name?: string): Promise<PinResult> }

const PRESETS: Record<string, { endpoint: string; authHeader?: (key: string) => [string, string]; cidKey: string; gateway?: string }> = {
  kubo: { endpoint: '/api/v0/dag/import', cidKey: 'Root.Cid."/:s"', gateway: 'http://127.0.0.1:8080/ipfs/' },
  lighthouse: { endpoint: '/api/v0/add', authHeader: k => ['Authorization', `Bearer ${k}`], cidKey: 'Hash', gateway: 'https://gateway.lighthouse.storage/ipfs/' },
  pinata: { endpoint: '/pinning/pinFileToIPFS', authHeader: k => { const [a] = k.split(':'); return ['pinata_api_key', a] }, cidKey: 'IpfsHash', gateway: 'https://gateway.pinata.cloud/ipfs/' },
  custom: { endpoint: '/upload', cidKey: 'cid' },
}

export class HttpPinService implements PinService {
  constructor(private cfg: PinServiceConfig) {}

  async pin(carBytes: Uint8Array, name?: string): Promise<PinResult> {
    const p = PRESETS[this.cfg.kind] ?? PRESETS.custom
    const url = (this.cfg.apiUrl || 'http://127.0.0.1:5001').replace(/\/$/, '') + p.endpoint
    const form = new FormData()
    form.append('file', new Blob([new Uint8Array(carBytes)]), name || 'block.car')
    const headers: Record<string, string> = {}
    if (this.cfg.apiKey && p.authHeader) { const [k, v] = p.authHeader(this.cfg.apiKey); headers[k] = v }
    try {
      const res = await fetch(url, { method: 'POST', headers, body: form })
      if (!res.ok) return { ok: false, error: `${this.cfg.kind} upload failed: ${res.status}` }
      const data = await res.json() as Record<string, unknown>
      const cid = p.cidKey === 'Root.Cid."/:s"' ? ((data.Root as Record<string, unknown>)?.Cid as Record<string, unknown>)?.['/'] as string : data[p.cidKey] as string
      if (!cid) return { ok: false, error: `${this.cfg.kind} response missing CID` }
      const gw = this.cfg.apiUrl ? `${this.cfg.apiUrl}/ipfs/${cid}` : (p.gateway ? `${p.gateway}${cid}` : undefined)
      return { ok: true, cid, url: gw }
    } catch (e) { return { ok: false, error: `${(e as Error).message}` } }
  }
}

export function createPinService(cfg: PinServiceConfig): PinService { return new HttpPinService(cfg) }

// ============================================================================
// Reorg Detection
// ============================================================================

interface StoredBlock {
  height: number
  hash: string
}

/**
 * Given stored blocks and a map of current RPC hashes, find the lowest height
 * where a hash mismatch occurs. Returns that height, or null if all match.
 */
export function findReorgCutoff(
  stored: StoredBlock[],
  rpcHashes: Map<number, string>,
  checkFrom: number,
  checkTo: number
): number | null {
  const byHeight = new Map(stored.map(b => [b.height, b.hash]))
  for (let h = checkFrom; h < checkTo; h++) {
    const rpcHash = rpcHashes.get(h)
    const storedHash = byHeight.get(h)
    if (rpcHash && storedHash && storedHash !== rpcHash) {
      return h
    }
  }
  return null
}
