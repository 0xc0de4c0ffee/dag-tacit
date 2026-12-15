import { outputRoot } from '../blocks/output-root.ts'
import { verifySchnorr } from '../../tacit-spec/tests/composition.mjs'

export function producerRoot(repo, chain, run) {
  if (!/^[a-zA-Z0-9_-][a-zA-Z0-9_.-]*$/.test(run)) throw new Error('LOCAL_RUN must be a run name')
  return outputRoot(repo, chain, `out/${chain}/${run}`)
}

export function signedReveal(prims, commitTxid, commitValue, commitSpk, noteScript, dust,
  envelopeScript, controlBlock, assetInput, outputCount) {
  const prevouts = [{ value: commitValue, script: commitSpk }]
  const tx = {
    version: 2, locktime: 0,
    inputs: [{ txid: commitTxid, vout: 0, sequence: 0xfffffffd, witness: [] }],
    outputs: Array.from({ length: outputCount }, () => ({ value: dust, script: noteScript })),
  }
  if (assetInput) {
    tx.inputs.push({ ...assetInput, sequence: 0xfffffffd, witness: [] })
    prevouts.push({ value: dust, script: noteScript })
    tx.inputs[1].witness = prims.signP2wpkhInput(tx, 1, dust)
  }
  tx.inputs[0].witness = prims.signTaprootScriptPathInput(tx, prevouts, envelopeScript, controlBlock)
  return tx
}

export function verifyCarrierBinding(prims, txMap, tx, vin) {
  const carrier = tx.vin[vin]
  const txid = tx.txid
  const commit = txMap.get(carrier.txid)
  if (!commit) throw new Error(`commit ${carrier.txid} not in captured blocks`)
  const witness = carrier.txinwitness
  if (!witness?.[1] || !witness?.[2]) throw new Error(`reveal ${txid} lacks script/control witness`)
  const script = Uint8Array.from(Buffer.from(witness[1], 'hex'))
  const leaf = prims.tapLeafHash(script)
  const { Q_xonly, parity } = prims.tweakedOutputKey(prims.TAP_NUMS, leaf)
  const expectedSpk = Buffer.from(prims.p2trScript(Q_xonly)).toString('hex')
  if (String(commit.vout[carrier.vout].scriptPubKey.hex).toLowerCase() !== expectedSpk)
    throw new Error(`taproot output key mismatch for ${txid}`)
  const expectedCb = Buffer.from(prims.controlBlock(prims.TAP_NUMS, parity)).toString('hex')
  if (String(witness[2]).toLowerCase() !== expectedCb)
    throw new Error(`control block mismatch for ${txid}`)
}

/** Verify the observed script-path signature against the captured transaction
 * and all captured prevouts. This is not a Bitcoin Script interpreter. */
export function verifyCarrierSignature(prims, txMap, tx, vin) {
  const carrier = tx.vin[vin]
  const items = carrier?.txinwitness
  if (!items || items.length !== 3 || !/^[0-9a-fA-F]{128}$/.test(items[0]))
    throw new Error(`missing or unsupported Taproot signature for ${tx.txid}`)
  const leaf = Uint8Array.from(Buffer.from(items[1], 'hex'))
  // The local producer signs the x-only key in the opening <key> CHECKSIG.
  if (leaf.length < 34 || leaf[0] !== 32 || leaf[33] !== 0xac)
    throw new Error(`unexpected signature key in ${tx.txid}`)
  const toSats = btc => {
    const n = Math.round(btc * 1e8)
    if (!Number.isSafeInteger(n) || n < 0 || n / 1e8 !== btc) throw new Error('invalid captured prevout value')
    return n
  }
  const prevouts = tx.vin.map(input => {
    const parent = txMap.get(input.txid)
    const output = parent?.vout?.[input.vout]
    if (!output) throw new Error(`missing captured signature prevout ${input.txid}:${input.vout}`)
    return { value: toSats(output.value), script: Uint8Array.from(Buffer.from(output.scriptPubKey.hex, 'hex')) }
  })
  const normalized = {
    version: tx.version, locktime: tx.locktime,
    inputs: tx.vin.map(input => ({ txid: input.txid, vout: input.vout, sequence: input.sequence })),
    outputs: tx.vout.map(output => ({
      value: toSats(output.value), script: Uint8Array.from(Buffer.from(output.scriptPubKey.hex, 'hex')),
    })),
  }
  const sighash = prims.tapSighash(normalized, vin, prevouts, prims.tapLeafHash(leaf))
  if (!verifySchnorr(Uint8Array.from(Buffer.from(items[0], 'hex')), sighash, leaf.subarray(1, 33)))
    throw new Error(`invalid Taproot script-path signature for ${tx.txid}`)
}
