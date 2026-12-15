import type { BitcoinRpcClient } from '../../src/common/index.ts'

// Bitcoin Core's default signet challenge; custom signets share the genesis hash.
export const PUBLIC_SIGNET_CHALLENGE = '512103ad5e0edad18cb1f0fc0d28a3d4f1f3e445640337489abb10404f2d1e086be430210359ef5021964fe22d6f8e05b2463c9540ce96883fe3b278760f048f5189f2e6c452ae'

export async function assertRpcNetwork(rpc: BitcoinRpcClient, network: string): Promise<void> {
  const info = await rpc('getblockchaininfo') as { chain?: unknown; signet_challenge?: string }
  const expected = network === 'mainnet' ? 'main' : network === 'testnet' ? 'test' : network
  if (info?.chain !== expected)
    throw new Error(`RPC chain ${String(info?.chain ?? 'unknown')} does not match ${network}`)
  if (expected === 'signet' && (!info.signet_challenge || (info.signet_challenge.toLowerCase() === PUBLIC_SIGNET_CHALLENGE) !== (network === 'signet')))
    throw new Error(`RPC signet challenge does not match ${network}`)
}
