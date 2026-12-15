#!/usr/bin/env bun
import { resolve } from 'node:path'
import { reconcileIndexedArtifacts } from './reconcile-core.ts'

const args = process.argv.slice(2)
if (args.includes('--help') || args.includes('-h')) {
  console.log('Usage: bun scripts/db/reconcile.ts --db <existing.sqlite> --blocks-dir <artifacts>')
  process.exit(0)
}
function required(name: string): string {
  const index = args.indexOf(name)
  if (index < 0 || !args[index + 1] || args[index + 1].startsWith('--'))
    throw new Error(`Required ${name}`)
  return resolve(args[index + 1])
}
const result = reconcileIndexedArtifacts(required('--db'), required('--blocks-dir'))
console.log(JSON.stringify(result, null, 2))
if (result.issues.length) process.exitCode = 1
