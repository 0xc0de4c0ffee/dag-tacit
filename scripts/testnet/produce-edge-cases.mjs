#!/usr/bin/env bun
/**
 * Disposable Bitcoin Core (-regtest) edge-case block producer.
 *
 * Mines 5 real Bitcoin regtest blocks covering:
 *   Block A (canonical good):     C-ETCH (0x21) + chained C-XFER (0x22) spending etch vout 0
 *   Block B (> 64 KB witness):    Taproot script-path reveal with > 65,536-byte witness leaf (LARGE_WITNESS_LINK_BYTES)
 *   Block C (later-input carrier):vin[0] P2WPKH + vin[1] Taproot Tacit reveal
 *   Block D (bad/ugly + traps):   unknown opcode (0xFE), truncated C-ETCH, unsupported version (0x99),
 *                                 non-canonical OP_0 body framing, plus excluded bare-magic traps (Tapscript DROP + OP_RETURN)
 *   Block E (empty block):        standard P2WPKH transfer with zero Tacit envelopes
 *
 * Captures every block from Bitcoin Core at both verbosity 3 (full prevouts) and verbosity 2 (no prevouts)
 * under `out/regtest/edge-cases/` (gitignored) for CF Worker & indexer end-to-end verification.
 */
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
if (!process.env.PATH?.includes('/opt/homebrew/bin')) {
  process.env.PATH = `/opt/homebrew/bin:/usr/local/bin:${process.env.PATH ?? '/usr/bin:/bin'}`
}
import { startLocalTestnet } from './core.mjs'
import { signedReveal } from './reveal.mjs'
import { makeBtcWallet } from '../../tacit-spec/dapp/bitcoin-taproot-wallet.js'
import * as cx from '../../tacit-spec/tests/composition.mjs'
import { bpRangeAggProve, pointToBytes, modN, bigintToBytes32 } from '../../tacit-spec/tests/bulletproofs.mjs'

const ROOT = resolve(fileURLToPath(new URL('../..', import.meta.url)))
const CHAIN = 'regtest'
const RUN_DIR = resolve(ROOT, process.env.EDGE_CASE_OUT || 'out/regtest/edge-cases')
const PRIV = Uint8Array.from(Array(32).fill(0).map((_, i) => (i === 31 ? 7 : 0)))
const DUST = 546
const AMOUNT = 1000n
const FUND_BLOCKS = 130 // 29+ mature coinbases above 100-block maturity

const concatBytes = (...arrays) => {
  const total = arrays.reduce((s, a) => s + a.length, 0)
  const out = new Uint8Array(total)
  let off = 0
  for (const a of arrays) { out.set(a, off); off += a.length }
  return out
}

const encodePush = (data) => {
  if (data.length === 0) return new Uint8Array([0x00])
  if (data.length <= 75) return concatBytes(new Uint8Array([data.length]), data)
  if (data.length <= 255) return concatBytes(new Uint8Array([0x4c, data.length]), data)
  if (data.length <= 65535) {
    const lenLE = new Uint8Array(2)
    new DataView(lenLE.buffer).setUint16(0, data.length, true)
    return concatBytes(new Uint8Array([0x4d]), lenLE, data)
  }
  throw new Error(`Push too large: ${data.length}`)
}

const encodeRawTapscript = (xonly, rawBodyChunks) => {
  const parts = [encodePush(xonly), new Uint8Array([0xac, 0x00, 0x63])] // <xonly> CHECKSIG FALSE IF
  for (const chunk of rawBodyChunks) parts.push(chunk)
  parts.push(new Uint8Array([0x68])) // ENDIF
  return concatBytes(...parts)
}

const encodeCustomVersionEnvelope = (xonly, versionByte, payload) => {
  const body = [encodePush(new TextEncoder().encode('TACIT')), encodePush(new Uint8Array([versionByte]))]
  for (let i = 0; i < payload.length; i += 520) {
    body.push(encodePush(payload.slice(i, Math.min(i + 520, payload.length))))
  }
  return encodeRawTapscript(xonly, body)
}

const anchorFor = (txid, vout) => {
  const b = new Uint8Array(36)
  b.set(Uint8Array.from(Buffer.from(txid, 'hex')).reverse(), 0)
  new DataView(b.buffer).setUint32(32, vout, true)
  return b
}

rmSync(RUN_DIR, { recursive: true, force: true })
const core = await startLocalTestnet(RUN_DIR, { chain: CHAIN })
const rpc = core.rpc

try {
  const wallet = makeBtcWallet({
    priv: PRIV,
    hrp: 'bcrt',
    fetchUtxos: async () => { throw new Error('unused') },
    broadcastTx: hex => rpc('sendrawtransaction', [hex]),
    fetchFeeRate: async () => 1,
  })
  const { prims } = wallet
  const address = wallet.wallet.address()
  const changeSpk = prims.p2wpkhScript(wallet.wallet.pub)
  const changeSpkHex = prims.bytesToHex(changeSpk)

  console.log(`[edge-cases] mining ${FUND_BLOCKS} regtest funding blocks...`)
  await rpc('generatetoaddress', [FUND_BLOCKS, address])

  const scan = await rpc('scantxoutset', ['start', [`addr(${address})`]])
  const mature = []
  for (const u of scan.unspents) {
    const out = await rpc('gettxout', [u.txid, u.vout])
    if (out && Number(out.confirmations) >= 100) {
      mature.push({
        txid: u.txid,
        vout: u.vout,
        value: Math.round(u.amount * 1e8),
        scriptpubkey: String(u.scriptPubKey).toLowerCase(),
      })
    }
  }
  if (mature.length < 20) throw new Error(`Expected >= 20 mature UTXOs, got ${mature.length}`)
  let utxoCursor = 0
  const nextUtxo = () => mature[utxoCursor++]

  const commitAndRevealScript = async (envelopeScript, { feeReserve = 1000, assetInput = null } = {}) => {
    const picked = [nextUtxo()]
    const leaf = prims.tapLeafHash(envelopeScript)
    const { Q_xonly, parity } = prims.tweakedOutputKey(prims.TAP_NUMS, leaf)
    const commitSpk = prims.p2trScript(Q_xonly)
    const controlBlock = prims.controlBlock(prims.TAP_NUMS, parity)
    const commitFee = 500
    const commitValue = DUST + feeReserve
    const change = picked[0].value - commitValue - commitFee
    if (change < DUST) throw new Error(`Insufficient sats in UTXO (${picked[0].value})`)

    const commitTx = {
      version: 2,
      locktime: 0,
      inputs: [{ txid: picked[0].txid, vout: picked[0].vout, sequence: 0xfffffffd, witness: [] }],
      outputs: [
        { value: commitValue, script: commitSpk },
        { value: change, script: changeSpk },
      ],
    }
    prims.signCommitInputs(commitTx, picked, changeSpk)
    const commitTxid = prims.txid(commitTx)
    await rpc('sendrawtransaction', [prims.bytesToHex(prims.serializeTx(commitTx))])

    const revealTx = signedReveal(
      prims,
      commitTxid,
      commitValue,
      commitSpk,
      changeSpk,
      DUST,
      envelopeScript,
      controlBlock,
      assetInput,
      1,
    )
    const revealHex = prims.bytesToHex(prims.serializeTx(revealTx))
    const revealTxid = prims.txid(revealTx)
    await rpc('sendrawtransaction', [revealHex])
    return {
      commitTxid,
      revealTxid,
      revealHex,
      revealWitness: revealTx.inputs[0].witness.map(w => prims.bytesToHex(w)),
    }
  }

  const recordBlock = async (label) => {
    const [hash] = await rpc('generatetoaddress', [1, address])
    const height = Number(await rpc('getblockcount'))
    const blockVerbosity3 = await rpc('getblock', [hash, 3])
    const blockVerbosity2 = await rpc('getblock', [hash, 2])
    return { label, height, hash, blockVerbosity3, blockVerbosity2 }
  }

  const cases = {}

  // --------------------------------------------------------------------------
  // Block A: Canonical C-ETCH (0x21) + chained C-XFER (0x22)
  // --------------------------------------------------------------------------
  const etchAnchorUtxo = mature[utxoCursor]
  const etchAnchor = anchorFor(etchAnchorUtxo.txid, etchAnchorUtxo.vout)
  const etchBlinding = cx.deriveEtchBlinding(PRIV, etchAnchor)
  const etchEnc = cx.encryptAmount(AMOUNT, cx.deriveEtchAmountKeystream(PRIV, etchAnchor))
  const { proof: etchProof, commitments: etchCommits } = bpRangeAggProve([AMOUNT], [etchBlinding])
  const etchPayload = cx.encodeCEtchPayload({
    ticker: 'EDGE',
    decimals: 8,
    commitment: pointToBytes(etchCommits[0]),
    rangeproof: etchProof,
    encryptedAmount: etchEnc,
    mintAuthority: wallet.wallet.xonly(),
  })
  const etchRes = await commitAndRevealScript(prims.encodeEnvelopeScript(wallet.wallet.xonly(), etchPayload))
  const assetId = cx.assetIdFor(etchRes.revealTxid, 0)

  const xferAnchorUtxo = mature[utxoCursor]
  const xferAnchor = anchorFor(xferAnchorUtxo.txid, xferAnchorUtxo.vout)
  const outBlinding = cx.deriveChangeBlinding(PRIV, xferAnchor, 0)
  const outEnc = cx.encryptAmount(AMOUNT, cx.deriveAmountKeystreamSelf(PRIV, xferAnchor, 0))
  const { proof: xferProof, commitments: xferCommits } = bpRangeAggProve([AMOUNT], [outBlinding])
  const outCommit = pointToBytes(xferCommits[0])
  const excess = modN(outBlinding - etchBlinding)
  const kernelSig = cx.signSchnorr(
    cx.computeKernelMsg(assetId, [{ txid: etchRes.revealTxid, vout: 0 }], [outCommit]),
    bigintToBytes32(excess),
  )
  const xferPayload = cx.encodeCXferPayload({
    assetId,
    kernelSig,
    outputs: [{ commitment: outCommit, encryptedAmount: outEnc }],
    rangeproof: xferProof,
  })
  const xferRes = await commitAndRevealScript(prims.encodeEnvelopeScript(wallet.wallet.xonly(), xferPayload), {
    assetInput: { txid: etchRes.revealTxid, vout: 0 },
  })
  const blockA = await recordBlock('canonical-good')
  cases.etch = { txid: etchRes.revealTxid, hex: etchRes.revealHex, height: blockA.height, assetId: Buffer.from(assetId).toString('hex') }
  cases.xfer = { txid: xferRes.revealTxid, hex: xferRes.revealHex, height: blockA.height, spends: { txid: etchRes.revealTxid, vout: 0 } }

  // --------------------------------------------------------------------------
  // Block B: > 64 KB Taproot witness reveal (70,000-byte payload -> ~70,473B Tapscript leaf)
  // --------------------------------------------------------------------------
  const largePayload = new Uint8Array(70_000)
  largePayload[0] = 0xfe // unknown opcode so envelope is large + valid start without inflating rangeproof checks
  for (let i = 1; i < largePayload.length; i++) largePayload[i] = (i * 31 + 7) & 0xff
  const largeScript = prims.encodeEnvelopeScript(wallet.wallet.xonly(), largePayload)
  if (largeScript.length <= 65536) throw new Error(`Expected >65536B leaf, got ${largeScript.length}`)
  const largeRes = await commitAndRevealScript(largeScript, { feeReserve: 60_000 })
  const blockB = await recordBlock('large-witness-gt-64kb')
  cases.largeWitness = {
    txid: largeRes.revealTxid,
    hex: largeRes.revealHex,
    height: blockB.height,
    scriptBytes: largeScript.length,
    witnessHex: largeRes.revealWitness[1],
  }

  // --------------------------------------------------------------------------
  // Block C: Later-input carrier (vin[0] = P2WPKH, vin[1] = Taproot Tacit reveal)
  // --------------------------------------------------------------------------
  const fundVin0 = nextUtxo()
  const commitUtxoForVin1 = nextUtxo()
  const laterPayload = Uint8Array.from([0xfe, 0xca, 0xfe, 0xba, 0xbe, 0x01, 0x02, 0x03])
  const laterScript = prims.encodeEnvelopeScript(wallet.wallet.xonly(), laterPayload)
  const laterLeaf = prims.tapLeafHash(laterScript)
  const { Q_xonly: laterQ, parity: laterParity } = prims.tweakedOutputKey(prims.TAP_NUMS, laterLeaf)
  const laterCommitSpk = prims.p2trScript(laterQ)
  const laterCb = prims.controlBlock(prims.TAP_NUMS, laterParity)
  const laterCommitVal = DUST + 1000
  const laterCommitTx = {
    version: 2,
    locktime: 0,
    inputs: [{ txid: commitUtxoForVin1.txid, vout: commitUtxoForVin1.vout, sequence: 0xfffffffd, witness: [] }],
    outputs: [
      { value: laterCommitVal, script: laterCommitSpk },
      { value: commitUtxoForVin1.value - laterCommitVal - 500, script: changeSpk },
    ],
  }
  prims.signCommitInputs(laterCommitTx, [commitUtxoForVin1], changeSpk)
  const laterCommitTxid = prims.txid(laterCommitTx)
  await rpc('sendrawtransaction', [prims.bytesToHex(prims.serializeTx(laterCommitTx))])

  const laterRevealTx = {
    version: 2,
    locktime: 0,
    inputs: [
      { txid: fundVin0.txid, vout: fundVin0.vout, sequence: 0xfffffffd, witness: [] },
      { txid: laterCommitTxid, vout: 0, sequence: 0xfffffffd, witness: [] },
    ],
    outputs: [{ value: fundVin0.value + laterCommitVal - 1500, script: changeSpk }],
  }
  const laterPrevouts = [
    { value: fundVin0.value, script: changeSpk },
    { value: laterCommitVal, script: laterCommitSpk },
  ]
  laterRevealTx.inputs[0].witness = prims.signP2wpkhInput(laterRevealTx, 0, fundVin0.value)
  const laterSighash = prims.tapSighash(laterRevealTx, 1, laterPrevouts, laterLeaf, 0x00)
  laterRevealTx.inputs[1].witness = [prims.signSchnorr(laterSighash, wallet.wallet.priv), laterScript, laterCb]
  const laterHex = prims.bytesToHex(prims.serializeTx(laterRevealTx))
  const laterTxid = prims.txid(laterRevealTx)
  await rpc('sendrawtransaction', [laterHex])

  // Multi-envelope + multi-output tx in the same block (2 Taproot Tacit inputs + 3 outputs)
  const mcUtxo0 = nextUtxo()
  const mcUtxo1 = nextUtxo()
  const mcScript0 = prims.encodeEnvelopeScript(wallet.wallet.xonly(), Uint8Array.from([0x6d, ...new Uint8Array(24).fill(0x11)]))
  const mcScript1 = prims.encodeEnvelopeScript(wallet.wallet.xonly(), Uint8Array.from([0x6e, ...new Uint8Array(24).fill(0x22)]))
  const mcLeaf0 = prims.tapLeafHash(mcScript0)
  const mcLeaf1 = prims.tapLeafHash(mcScript1)
  const { Q_xonly: mcQ0, parity: mcPar0 } = prims.tweakedOutputKey(prims.TAP_NUMS, mcLeaf0)
  const { Q_xonly: mcQ1, parity: mcPar1 } = prims.tweakedOutputKey(prims.TAP_NUMS, mcLeaf1)
  const mcSpk0 = prims.p2trScript(mcQ0)
  const mcSpk1 = prims.p2trScript(mcQ1)
  const mcCb0 = prims.controlBlock(prims.TAP_NUMS, mcPar0)
  const mcCb1 = prims.controlBlock(prims.TAP_NUMS, mcPar1)
  const mcVal = 3000

  const mcCommitTx0 = {
    version: 2,
    locktime: 0,
    inputs: [{ txid: mcUtxo0.txid, vout: mcUtxo0.vout, sequence: 0xfffffffd, witness: [] }],
    outputs: [{ value: mcVal, script: mcSpk0 }, { value: mcUtxo0.value - mcVal - 500, script: changeSpk }],
  }
  prims.signCommitInputs(mcCommitTx0, [mcUtxo0], changeSpk)
  const mcCommitTxid0 = prims.txid(mcCommitTx0)
  await rpc('sendrawtransaction', [prims.bytesToHex(prims.serializeTx(mcCommitTx0))])

  const mcCommitTx1 = {
    version: 2,
    locktime: 0,
    inputs: [{ txid: mcUtxo1.txid, vout: mcUtxo1.vout, sequence: 0xfffffffd, witness: [] }],
    outputs: [{ value: mcVal, script: mcSpk1 }, { value: mcUtxo1.value - mcVal - 500, script: changeSpk }],
  }
  prims.signCommitInputs(mcCommitTx1, [mcUtxo1], changeSpk)
  const mcCommitTxid1 = prims.txid(mcCommitTx1)
  await rpc('sendrawtransaction', [prims.bytesToHex(prims.serializeTx(mcCommitTx1))])

  const multiRevealTx = {
    version: 2,
    locktime: 0,
    inputs: [
      { txid: mcCommitTxid0, vout: 0, sequence: 0xfffffffd, witness: [] },
      { txid: mcCommitTxid1, vout: 0, sequence: 0xfffffffd, witness: [] },
    ],
    outputs: [
      { value: DUST, script: changeSpk },
      { value: DUST + 100, script: changeSpk },
      { value: mcVal * 2 - (DUST * 2 + 100) - 1000, script: changeSpk },
    ],
  }
  const mcPrevouts = [
    { value: mcVal, script: mcSpk0 },
    { value: mcVal, script: mcSpk1 },
  ]
  const mcSigHash0 = prims.tapSighash(multiRevealTx, 0, mcPrevouts, mcLeaf0, 0x00)
  const mcSigHash1 = prims.tapSighash(multiRevealTx, 1, mcPrevouts, mcLeaf1, 0x00)
  multiRevealTx.inputs[0].witness = [prims.signSchnorr(mcSigHash0, wallet.wallet.priv), mcScript0, mcCb0]
  multiRevealTx.inputs[1].witness = [prims.signSchnorr(mcSigHash1, wallet.wallet.priv), mcScript1, mcCb1]
  const multiHex = prims.bytesToHex(prims.serializeTx(multiRevealTx))
  const multiTxid = prims.txid(multiRevealTx)
  await rpc('sendrawtransaction', [multiHex])

  const blockC = await recordBlock('later-input-and-multi-envelope')
  cases.laterInput = { txid: laterTxid, hex: laterHex, height: blockC.height, vinIndex: 1 }
  cases.multiEnvelope = { txid: multiTxid, hex: multiHex, height: blockC.height, inputCount: 2, outputCount: 3 }

  // --------------------------------------------------------------------------
  // Block D: Bad, Ugly & Bare-Magic Exclusion Cases
  // --------------------------------------------------------------------------
  // 1) Unknown future opcode 0xFD with 16-byte body
  const unknownOpScript = prims.encodeEnvelopeScript(
    wallet.wallet.xonly(),
    Uint8Array.from([0xfd, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16]),
  )
  const unknownOpRes = await commitAndRevealScript(unknownOpScript)

  // 2) Truncated C-ETCH (0x21 + 3 bytes)
  const truncEtchRes = await commitAndRevealScript(
    prims.encodeEnvelopeScript(wallet.wallet.xonly(), Uint8Array.from([0x21, 0x04, 0x42, 0x41])),
  )

  // 3) Unsupported protocol version (0x99 instead of 0x01)
  const badVersionRes = await commitAndRevealScript(
    encodeCustomVersionEnvelope(wallet.wallet.xonly(), 0x99, Uint8Array.from([0x21, 0xaa, 0xbb, 0xcc])),
  )

  // 4) Ugly non-canonical body framing: OP_FALSE OP_IF "TACIT" OP_0 <raw 12 bytes> OP_ENDIF
  const uglyScript = encodeRawTapscript(wallet.wallet.xonly(), [
    encodePush(new TextEncoder().encode('TACIT')),
    new Uint8Array([0x00]), // OP_0 instead of version push — non-canonical body, valid envelope start
    encodePush(Uint8Array.from([0x22, 0xde, 0xad, 0xbe, 0xef, 0x01, 0x02, 0x03])),
  ])
  const uglyRes = await commitAndRevealScript(uglyScript)

  // 5) False-positive trap 1: bare "TACIT" push in Tapscript WITHOUT OP_FALSE OP_IF
  const trapTapscript = concatBytes(
    encodePush(new TextEncoder().encode('TACIT\x01bare-magic-no-op-if')),
    new Uint8Array([0x75]), // OP_DROP
    encodePush(wallet.wallet.xonly()),
    new Uint8Array([0xac]), // OP_CHECKSIG
  )
  const trapTapRes = await commitAndRevealScript(trapTapscript)

  // 6) False-positive trap 2: plain P2WPKH + OP_RETURN "TACIT..." (no witness envelope)
  const opRetUtxo = nextUtxo()
  const opRetScript = concatBytes(
    new Uint8Array([0x6a]), // OP_RETURN
    encodePush(new TextEncoder().encode('TACIT_OP_RETURN_ONLY')),
  )
  const opRetTx = {
    version: 2,
    locktime: 0,
    inputs: [{ txid: opRetUtxo.txid, vout: opRetUtxo.vout, sequence: 0xfffffffd, witness: [] }],
    outputs: [
      { value: 0, script: opRetScript },
      { value: opRetUtxo.value - 500, script: changeSpk },
    ],
  }
  opRetTx.inputs[0].witness = prims.signP2wpkhInput(opRetTx, 0, opRetUtxo.value)
  const opRetHex = prims.bytesToHex(prims.serializeTx(opRetTx))
  const opRetTxid = prims.txid(opRetTx)
  await rpc('sendrawtransaction', [opRetHex])

  const blockD = await recordBlock('bad-ugly-and-traps')
  cases.unknownOpcode = { txid: unknownOpRes.revealTxid, hex: unknownOpRes.revealHex, height: blockD.height }
  cases.truncatedPayload = { txid: truncEtchRes.revealTxid, hex: truncEtchRes.revealHex, height: blockD.height }
  cases.badVersion = { txid: badVersionRes.revealTxid, hex: badVersionRes.revealHex, height: blockD.height }
  cases.uglyFraming = { txid: uglyRes.revealTxid, hex: uglyRes.revealHex, height: blockD.height }
  cases.bareMagicTapscriptExcluded = { txid: trapTapRes.revealTxid, height: blockD.height }
  cases.bareMagicOpReturnExcluded = { txid: opRetTxid, height: blockD.height }

  // --------------------------------------------------------------------------
  // Block E: Empty / Non-Tacit Bitcoin Block
  // --------------------------------------------------------------------------
  const emptyUtxo = nextUtxo()
  const emptyTx = {
    version: 2,
    locktime: 0,
    inputs: [{ txid: emptyUtxo.txid, vout: emptyUtxo.vout, sequence: 0xfffffffd, witness: [] }],
    outputs: [{ value: emptyUtxo.value - 500, script: changeSpk }],
  }
  emptyTx.inputs[0].witness = prims.signP2wpkhInput(emptyTx, 0, emptyUtxo.value)
  const emptyTxid = prims.txid(emptyTx)
  await rpc('sendrawtransaction', [prims.bytesToHex(prims.serializeTx(emptyTx))])
  const blockE = await recordBlock('empty-non-tacit')
  cases.emptyBlockTx = { txid: emptyTxid, height: blockE.height }

  // Save blocks cleanly (no bitcoind datadir artifacts left behind)
  const dirVerb3 = resolve(RUN_DIR, 'blocks-verbosity-3')
  const dirVerb2 = resolve(RUN_DIR, 'blocks-verbosity-2')
  mkdirSync(dirVerb3, { recursive: true })
  mkdirSync(dirVerb2, { recursive: true })

  const blocks = [blockA, blockB, blockC, blockD, blockE]
  for (const b of blocks) {
    writeFileSync(resolve(dirVerb3, `block-${b.height}.json`), JSON.stringify(b.blockVerbosity3, null, 2))
    writeFileSync(resolve(dirVerb2, `block-${b.height}.json`), JSON.stringify(b.blockVerbosity2, null, 2))
  }

  const manifest = {
    chain: CHAIN,
    walletPubkeyHex: changeSpkHex,
    heights: blocks.map(b => b.height),
    tacitHeights: [blockA.height, blockB.height, blockC.height, blockD.height],
    emptyHeight: blockE.height,
    expectedIndexedCount: 9,
    cases,
  }
  writeFileSync(resolve(RUN_DIR, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n')
  console.log(`[edge-cases] saved ${blocks.length} regtest blocks (${blocks[0].height}..${blocks[4].height}) under ${RUN_DIR}`)
} finally {
  await core.stop()
  rmSync(core.datadir, { recursive: true, force: true })
}
