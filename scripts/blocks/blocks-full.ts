#!/usr/bin/env bun
import { spawn } from 'child_process'
import { dirname, resolve } from 'path'
import { fileURLToPath } from 'url'
import { NETWORK_CLI_HELP } from '../utils.ts'

const __dirname = dirname(fileURLToPath(import.meta.url))
const ROOT = resolve(__dirname, '../..')
const args = process.argv.slice(2)

if (args.includes('--help') || args.includes('-h')) {
  console.log(`Usage: bun run full [options]

Run the full pipeline: fetch → build per-block CARs inline (--car).

DAG-CBOR JSON is NOT produced by default (use --dag or --debug if needed).
All arguments are forwarded to fetch.

Options:
  --from <height>    Starting BTC block height
  --to <height>      Ending BTC block height
  --force            Force re-fetch and rebuild explicit --from/--to range
  --dag              Also write DAG-CBOR JSON debug files
  --debug            Write raw RPC blocks, DAG-CBOR JSON, CAR files, and debug diagnostics
  --help, -h         Show this help

${NETWORK_CLI_HELP}`)
  process.exit(0)
}

function run(command: string, commandArgs: string[]): Promise<void> {
  return new Promise((resolveRun, reject) => {
    console.log(`\n$ ${command} ${commandArgs.join(' ')}`)
    const child = spawn(command, commandArgs, { cwd: ROOT, stdio: 'inherit' })
    child.on('error', reject)
    child.on('exit', code => {
      if (code === 0) resolveRun()
      else reject(new Error(`${command} ${commandArgs.join(' ')} exited with code ${code}`))
    })
  })
}

try {
  await run(process.execPath, ['scripts/blocks/blocks-fetch.ts', '--car', ...args])
} catch (e) {
  console.error(`\nfull pipeline failed: ${(e as Error).message}`)
  process.exit(1)
}
