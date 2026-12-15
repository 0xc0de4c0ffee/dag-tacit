import { describe, test, expect } from 'bun:test'
import { resolve } from 'node:path'
import { loadConfig, NETWORK_INIT_HEIGHTS, normalizeNetwork } from '../src/common/index.ts'
import { parseNetworkCli } from '../scripts/utils.ts'

function withEnv(vars: Record<string, string | undefined>, fn: () => void): void {
  const prev = new Map<string, string | undefined>()
  for (const key of Object.keys(vars)) {
    prev.set(key, process.env[key])
    if (vars[key] === undefined) delete process.env[key]
    else process.env[key] = vars[key]
  }
  try {
    fn()
  } finally {
    for (const [key, val] of prev) {
      if (val === undefined) delete process.env[key]
      else process.env[key] = val
    }
  }
}

describe('config', () => {
  test('loadConfig returns defaults when env is empty', () => {
    withEnv({
      BITCOIN_NETWORK: undefined,
      BITCOIN_RPC_URL: undefined,
      BITCOIN_RPC_URL_MAINNET: undefined,
      START_HEIGHT: undefined,
      START_HEIGHT_MAINNET: undefined,
      REORG_DEPTH: undefined,
    }, () => {
      const config = loadConfig()
      expect(config.startHeight).toBe(NETWORK_INIT_HEIGHTS.mainnet)
      expect(config.reorgDepth).toBe(6)
      expect(config.bitcoinNetwork).toBe('mainnet')
      expect(config.ipfsApiUrl).toContain('127.0.0.1')
      expect(config.ipfsGatewayUrl).toContain('127.0.0.1')
    })
  })

  test('reorgDepth and generic startHeight respect env vars', () => {
    withEnv({
      BITCOIN_NETWORK: undefined,
      REORG_DEPTH: '12',
      START_HEIGHT: '999999',
      START_HEIGHT_MAINNET: undefined,
    }, () => {
      const config = loadConfig()
      expect(config.reorgDepth).toBe(12)
      expect(config.startHeight).toBe(999999)
    })
  })

  test('public signet init height matches the tacit-spec deployed relay start', () => {
    expect(NETWORK_INIT_HEIGHTS.signet).toBe(333593)
    withEnv({
      BITCOIN_RPC_URL_SIGNET: undefined,
      BITCOIN_RPC_URL: undefined,
      START_HEIGHT_SIGNET: undefined,
      START_HEIGHT: undefined,
    }, () => {
      const config = loadConfig({ network: 'signet' })
      expect(config.bitcoinNetwork).toBe('signet')
      expect(config.startHeight).toBe(333593)
    })
  })

  test('normalizeNetwork maps aliases and rejects unknown networks', () => {
    expect(normalizeNetwork(undefined)).toBe('mainnet')
    expect(normalizeNetwork('MAIN')).toBe('mainnet')
    expect(normalizeNetwork('signet')).toBe('signet')
    expect(normalizeNetwork('test')).toBe('testnet')
    expect(normalizeNetwork('testnet')).toBe('testnet')
    expect(normalizeNetwork('testnet4')).toBe('testnet4')
    expect(normalizeNetwork('regtest')).toBe('regtest')
    expect(() => normalizeNetwork('local-testnet')).toThrow('Unsupported Bitcoin network')
    expect(() => normalizeNetwork('local-signet')).toThrow('Unsupported Bitcoin network')
    expect(() => normalizeNetwork('devnet')).toThrow('Unsupported Bitcoin network')
  })

  test('loadConfig resolves per-network RPC URLs and init heights with fallbacks', () => {
    withEnv({
      BITCOIN_RPC_URL: 'http://fallback-rpc:8332',
      BITCOIN_RPC_URL_MAINNET: undefined,
      BITCOIN_RPC_URL_SIGNET: 'http://signet-rpc:38332',
      BITCOIN_RPC_URL_REGTEST: 'http://regtest-rpc:18443',
      BITCOIN_RPC_URL_TESTNET: undefined,
      BITCOIN_RPC_URL_TESTNET4: undefined,
      START_HEIGHT: undefined,
      START_HEIGHT_MAINNET: '950000',
      START_HEIGHT_SIGNET: '210000',
      START_HEIGHT_REGTEST: undefined,
      START_HEIGHT_TESTNET: undefined,
      START_HEIGHT_TESTNET4: undefined,
    }, () => {
      const mainnetCfg = loadConfig({ network: 'mainnet' })
      expect(mainnetCfg.bitcoinRpcUrl).toBe('http://fallback-rpc:8332')
      expect(mainnetCfg.startHeight).toBe(950000)

      const signetCfg = loadConfig({ network: 'signet' })
      expect(signetCfg.bitcoinNetwork).toBe('signet')
      expect(signetCfg.bitcoinRpcUrl).toBe('http://signet-rpc:38332')
      expect(signetCfg.startHeight).toBe(210000)

      const testnetCfg = loadConfig({ network: 'testnet' })
      expect(testnetCfg.bitcoinNetwork).toBe('testnet')
      expect(testnetCfg.bitcoinRpcUrl).toBe('http://fallback-rpc:8332')
      expect(testnetCfg.startHeight).toBe(0)

      const regtestCfg = loadConfig({ network: 'regtest', startHeight: 5 })
      expect(regtestCfg.bitcoinNetwork).toBe('regtest')
      expect(regtestCfg.bitcoinRpcUrl).toBe('http://regtest-rpc:18443')
      expect(regtestCfg.startHeight).toBe(5)
    })
  })
})

describe('parseNetworkCli', () => {
  const repo = resolve('.')

  test('resolves network flags, isolated output defaults, and overrides', () => {
    withEnv({
      BITCOIN_NETWORK: undefined,
      DAG_TACIT_OUT: undefined,
      BITCOIN_RPC_URL: undefined,
      BITCOIN_RPC_URL_MAINNET: undefined,
      BITCOIN_RPC_URL_SIGNET: 'http://signet-rpc:38332',
      BITCOIN_RPC_URL_REGTEST: undefined,
      BITCOIN_RPC_URL_TESTNET: undefined,
      BITCOIN_RPC_URL_TESTNET4: undefined,
      START_HEIGHT_SIGNET: '250000',
    }, () => {
      const mainCli = parseNetworkCli(['--mainnet'], repo)
      expect(mainCli.network).toBe('mainnet')
      expect(mainCli.dataRoot).toBe(resolve(repo, 'out'))

      const signetCli = parseNetworkCli(['--signet'], repo)
      expect(signetCli.network).toBe('signet')
      expect(signetCli.config.bitcoinRpcUrl).toBe('http://signet-rpc:38332')
      expect(signetCli.config.startHeight).toBe(250000)
      expect(signetCli.dataRoot).toBe(resolve(repo, 'out', 'signet', 'default'))

      const testnetCli = parseNetworkCli(['--testnet', '--out', 'out/testnet/custom'], repo)
      expect(testnetCli.network).toBe('testnet')
      expect(testnetCli.dataRoot).toBe(resolve(repo, 'out', 'testnet', 'custom'))

      const regtestCli = parseNetworkCli(['--regtest', '--rpc-url', 'http://127.0.0.1:18443'], repo)
      expect(regtestCli.network).toBe('regtest')
      expect(regtestCli.config.bitcoinRpcUrl).toBe('http://127.0.0.1:18443')
      expect(regtestCli.dataRoot).toBe(resolve(repo, 'out', 'regtest', 'default'))

      const testnet4Cli = parseNetworkCli(['--testnet4'], repo)
      expect(testnet4Cli.network).toBe('testnet4')
      expect(testnet4Cli.dataRoot).toBe(resolve(repo, 'out', 'testnet4', 'default'))
    })
  })

  test('rejects conflicting network flags', () => {
    expect(() => parseNetworkCli(['--mainnet', '--signet'], repo)).toThrow('Conflicting network flags')
    expect(() => parseNetworkCli(['--signet', '--network=testnet'], repo)).toThrow('Conflicting network flags')
  })
})
