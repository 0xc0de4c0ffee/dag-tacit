#!/usr/bin/env bun
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')

function git(args: string[]): string {
  const result = Bun.spawnSync(['git', ...args], { cwd: root })
  if (result.exitCode !== 0) throw new Error(`git ${args.join(' ')} failed: ${result.stderr.toString().trim()}`)
  return result.stdout.toString().trim()
}

const status = git(['-C', 'tacit-spec', 'status', '--porcelain'])
if (status) throw new Error(`tacit-spec working tree must stay untouched:\n${status}`)
const head = git(['-C', 'tacit-spec', 'rev-parse', 'HEAD'])
const gitlink = git(['rev-parse', 'HEAD:tacit-spec'])
if (head !== gitlink) throw new Error(`tacit-spec HEAD ${head} does not match tracked submodule commit ${gitlink}`)
console.log(`tacit-spec clean at ${head}`)
