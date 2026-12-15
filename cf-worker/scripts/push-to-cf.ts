#!/usr/bin/env bun
/**
 * Export local Wrangler D1 state to SQL and push to remote Cloudflare D1,
 * plus upload local CAR files to remote R2 (`dag-tacit-cars`).
 *
 * Usage:
 *   bun cf-worker/scripts/push-to-cf.ts [--d1-only | --r2-only] [--car-dir ../out/car] [--concurrency 8]
 */
import { existsSync, readdirSync, readFileSync, writeFileSync, unlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { resolve, join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { CarReader } from '@ipld/car'

const args = process.argv.slice(2)
const d1Only = args.includes('--d1-only')
const r2Only = args.includes('--r2-only')
const concIdx = args.indexOf('--concurrency')
const concurrency = Math.min(16, Math.max(1, Number(concIdx >= 0 ? args[concIdx + 1] : '') || 8))
const carDirIdx = args.indexOf('--car-dir')
const workerDir = resolve(import.meta.dir, '..')
const carDir = carDirIdx >= 0 && args[carDirIdx + 1] ? resolve(args[carDirIdx + 1]) : resolve(workerDir, '../out/car')
const seedPath = resolve(workerDir, '.wrangler/seed.sql')

function run(cmd: string, cmdArgs: string[]): void {
  console.log(`$ ${cmd} ${cmdArgs.join(' ')}`)
  const res = spawnSync(cmd, cmdArgs, { cwd: workerDir, stdio: 'inherit' })
  if (res.status !== 0) process.exit(res.status ?? 1)
}

if (!r2Only) {
  console.log('[push:d1] Exporting local D1 database to .wrangler/seed.sql…')
  run('wrangler', ['d1', 'export', 'dag-tacit-db', '--local', '--output', seedPath])
  console.log('[push:d1] Importing .wrangler/seed.sql into remote Cloudflare D1…')
  run('wrangler', ['d1', 'execute', 'dag-tacit-db', '--remote', '--file', seedPath])
}

if (!d1Only) {
  if (!existsSync(carDir)) {
    console.log(`[push:r2] Skipping R2 upload: ${carDir} not found (pass --car-dir <dir>)`)
  } else {
    const cars = readdirSync(carDir).filter(f => f.endsWith('.car'))
    console.log(`[push:r2] Uploading ${cars.length} Block CAR files from ${carDir} to R2 dag-tacit-cars (concurrency ${concurrency})…`)
    const uploads: { file: string; fullPath: string; rootCid: string }[] = []
    for (const file of cars) {
      const fullPath = resolve(carDir, file)
      const carBytes = new Uint8Array(readFileSync(fullPath))
      const reader = await CarReader.fromBytes(carBytes)
      const rootCid = (await reader.getRoots())[0]?.toString()
      if (!rootCid) continue
      uploads.push({ file, fullPath, rootCid })
    }
    let next = 0
    let failed = 0
    async function worker(): Promise<void> {
      for (;;) {
        const i = next++
        if (i >= uploads.length) return
        const u = uploads[i]!
        const cmdArgs = ['r2', 'object', 'put', `dag-tacit-cars/cars/${u.rootCid}.car`, '--file', u.fullPath, '--content-type', 'application/vnd.ipld.car', '--remote']
        console.log(`$ wrangler ${cmdArgs.join(' ')}`)
        const proc = Bun.spawn(['wrangler', ...cmdArgs], { cwd: workerDir, stdout: 'inherit', stderr: 'inherit' })
        const code = await proc.exited
        if (code !== 0) {
          failed++
          console.error(`[push:r2] upload failed (exit ${code}) for ${u.file}`)
        }
      }
    }
    await Promise.all(Array.from({ length: Math.min(concurrency, uploads.length) }, () => worker()))
    if (failed > 0) {
      console.error(`[push:r2] ${failed} upload(s) failed`)
      process.exit(1)
    }
  }
}

console.log('[push] Done.')
