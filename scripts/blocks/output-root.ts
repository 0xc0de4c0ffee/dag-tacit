import { resolve, relative, isAbsolute } from 'node:path'
import { existsSync, realpathSync } from 'node:fs'

/**
 * Shared storage boundary for fetch → DAG → CAR. A non-mainnet run must
 * explicitly select an isolated directory under out/; archives are immutable.
 */
export function outputRoot(repo: string, network: string, requested = process.env.DAG_TACIT_OUT): string {
  if (!/^[a-z][a-z0-9-]*$/.test(network))
    throw new Error('Invalid Bitcoin network storage label')
  if (network === "test") network = "testnet"

  const base = resolve(repo, 'out')
  if (!requested && network !== 'mainnet')
    throw new Error('Non-mainnet capture requires DAG_TACIT_OUT=out/<network>/<run>')
  const root = requested ? resolve(repo, requested) : base
  const rel = relative(base, root)
  if (rel === 'archive' || rel.startsWith(`archive/`) ||
      rel === '..' || rel.startsWith('../') || isAbsolute(rel))
    throw new Error('DAG_TACIT_OUT must be under out/ and outside out/archive/')
  if (network !== 'mainnet' && !rel)
    throw new Error('Non-mainnet capture cannot write default mainnet out/')
  if (network !== 'mainnet' && !rel.startsWith(`${network}/`))
    throw new Error(`Capture for ${network} must use out/${network}/<run>`)
  if (network === 'mainnet' && /^(?:signet|test|testnet|testnet4|regtest)(?:\/|$)/.test(rel))
    throw new Error('Mainnet capture cannot write a non-mainnet output namespace')
  // An existing symlink below out/ must not redirect a run into an archived
  // snapshot, another network, or outside the configured output root.
  if (existsSync(base)) {
    let existing = root
    while (!existsSync(existing) && existing !== base) {
      const parent = resolve(existing, '..')
      if (parent === existing) break
      existing = parent
    }
    const physical = resolve(realpathSync(existing), relative(existing, root))
    const physicalRel = relative(realpathSync(base), physical)
    if (physicalRel === '..' || physicalRel.startsWith('../') || isAbsolute(physicalRel) ||
        physicalRel === 'archive' || physicalRel.startsWith('archive/') ||
        (network !== 'mainnet' && !physicalRel.startsWith(`${network}/`)) ||
        (network === 'mainnet' && /^(?:signet|test|testnet|testnet4|regtest)(?:\/|$)/.test(physicalRel)))
      throw new Error('DAG_TACIT_OUT resolves outside its network namespace or into out/archive/')
  }
  return root
}
