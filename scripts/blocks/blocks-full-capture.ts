#!/usr/bin/env bun
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createBitcoinRpcClient } from '../lib/infra.ts'
import { captureFullBlocks } from './full-capture.ts'
import { assertRpcNetwork } from './rpc-network.ts'
import { flagValue, loadDotEnv, NETWORK_CLI_HELP, parseNetworkCli } from '../utils.ts'

const ROOT = resolve(fileURLToPath(new URL('../..', import.meta.url)))
loadDotEnv(ROOT)

const args = process.argv.slice(2)
if (args.includes('--help') || args.includes('-h')) {
  console.log(`Usage: bun run capture:full --from N --to N [options]

Capture raw verbosity-3 Bitcoin RPC blocks into <dataRoot>/bitcoin-blocks/.

Options:
  --from <height>    Starting BTC block height (required)
  --to <height>      Ending BTC block height (required)
  --help, -h         Show this help

${NETWORK_CLI_HELP}`)
  process.exit(0)
}

const from = flagValue(args, '--from')
const to = flagValue(args, '--to')
if (!from || !to || !/^\d+$/.test(from) || !/^\d+$/.test(to))
  throw new Error('Full capture requires explicit --from and --to heights')

const cli = parseNetworkCli(args, ROOT)
const rpc = createBitcoinRpcClient(cli.config.bitcoinRpcUrl)
const result = await captureFullBlocks(rpc, cli.dataRoot, cli.network, Number(from), Number(to), {
  beforeRpc: () => assertRpcNetwork(rpc, cli.network),
})
console.log(`Captured ${result.hashes.length} full RPC blocks in ${cli.dataRoot}/bitcoin-blocks`)
