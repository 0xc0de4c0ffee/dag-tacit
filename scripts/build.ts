import { readdirSync, readFileSync, writeFileSync, existsSync, statSync, rmSync } from 'fs'
import { resolve } from 'path'
import { execFileSync } from 'child_process'

const root = resolve(import.meta.dir, '..')
const dist = resolve(root, 'dist')
const tsc = resolve(root, 'node_modules/typescript/bin/tsc')

function patchDeclarations(dir: string): void {
  for (const entry of readdirSync(dir)) {
    const fp = resolve(dir, entry)
    if (statSync(fp).isDirectory()) {
      patchDeclarations(fp)
      continue
    }
    if (!entry.endsWith('.d.ts')) continue
    const content = readFileSync(fp, 'utf8')
    const updated = content.replace(/from '(\.\.?\/[^']*)\.ts'/g, "from '$1.js'")
    if (content !== updated) {
      writeFileSync(fp, updated)
    }
  }
}

console.log('[build] compiling ESM modules & declarations...')
rmSync(dist, { recursive: true, force: true })
execFileSync(
  process.execPath,
  [
    tsc,
    '-p',
    resolve(root, 'tsconfig.json'),
    '--emitDeclarationOnly',
    'false',
    '--rewriteRelativeImportExtensions',
    'true',
    '--sourceMap',
    'true',
    '--declaration',
    'true',
    '--declarationMap',
    'true',
    '--outDir',
    dist,
  ],
  { cwd: root, stdio: 'inherit' },
)

if (existsSync(dist)) patchDeclarations(dist)
console.log('[build] done')
