import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { OPCODES_INFO, opcodeInfo } from '../src/validator/wire.ts'
import { decodePayload } from '../src/validator/envelope.ts'

describe('current upstream opcode map', () => {
  const spec = readFileSync(new URL('../tacit-spec/SPEC.md', import.meta.url), 'utf8')
  const map = spec.split('### 3.9 Opcode map')[1]?.split('### 3.10 ')[0] ?? ''
  const catalog = readFileSync(new URL('../docs/opcodes.md', import.meta.url), 'utf8')

  test('tracks the reassigned and cross-chain bytes', () => {
    expect(map).toContain('`T_CXFER_BOUND`')
    expect(opcodeInfo(0x39)?.name).toBe('T_CXFER_BOUND')
    for (const [byte, name] of [
      [0x65, 'T_CROSSOUT_MINT'], [0x66, 'T_CBTC_LOCK'], [0x67, 'T_CBTC_REDEEM'],
      [0x68, 'T_BTC_CALL'], [0x69, 'T_ETH_CALL'], [0x6C, 'T_BTC_SHIELD'],
      [0x6D, 'T_BTC_SPEND'], [0x6E, 'T_BTC_AGG'],
    ] as const) {
      expect(spec).toContain(`0x${byte.toString(16).toUpperCase()}`)
      expect(opcodeInfo(byte)?.name).toBe(name)
      expect(decodePayload(Uint8Array.of(byte))).toEqual({ ok: true, opcode: name })
    }
  })

  test('does not assign the retired governance/cUSD bytes or activate old liens', () => {
    for (let byte = 0x50; byte <= 0x56; byte++) {
      expect(opcodeInfo(byte)).toBeUndefined()
      expect(decodePayload(Uint8Array.of(byte)).ok).toBe(false)
    }
    for (const byte of [0x49, 0x4A, 0x4B, 0x4C, 0x4F, 0x57, 0x58, 0x59, 0x5A]) {
      expect(opcodeInfo(byte)?.status).toBe('reserved')
    }
    expect(new Set(Object.values(OPCODES_INFO).map(info => info.value)).size).toBe(Object.keys(OPCODES_INFO).length)
  })
  test('documents the separate pool operation namespace without treating it as Bitcoin opcodes', () => {
    expect(catalog).toContain('Ethereum confidential-pool operation namespace')
    expect(catalog).toContain('| 5 | `OP_COVENANT_MINT`')
    expect(catalog).toContain('| 34 | `OP_SURPLUS_DRAW`')
    expect(opcodeInfo(5)).toBeUndefined()
  })
  test('keeps bridge policy and structural decoding outside Bitcoin opcode acceptance', () => {
    expect(catalog).toContain('bridge-to-Bitcoin **minimums**, not fixed maximums')
    expect(catalog).toContain('they do **not** verify signatures, proofs, ancestry or accepted state')
    expect(catalog).toContain('Ethereum shop/payment contracts')
  })
  test('source metadata references current consolidated sections, not removed amendments', () => {
    for (const info of Object.values(OPCODES_INFO)) {
      expect(info.source).toMatch(/^SPEC §(?:3\.[4-9]|3\.10|§3\.7–3\.8)/)
      expect(info.source).not.toContain('AMENDMENT')
    }
    expect(opcodeInfo(0x2B)?.source).toContain('shared byte')
    expect(opcodeInfo(0x48)?.status).toBe('reserved')
  })
  test('every locally assigned or reserved byte belongs to the upstream §3.9 map', () => {
    const covered = new Set<number>()
    for (const line of map.split('\n')) {
      const firstCell = /^\| ([^|]+) \|/.exec(line)?.[1]
      if (!firstCell) continue
      for (const range of firstCell.matchAll(/(0x[0-9A-Fa-f]{2})(?:–(0x[0-9A-Fa-f]{2}))?/g)) {
        for (let byte = Number(range[1]); byte <= Number(range[2] ?? range[1]); byte++)
          covered.add(byte)
      }
    }
    for (const info of Object.values(OPCODES_INFO)) {
      expect(covered.has(info.value)).toBe(true)
    }
  })
})
