#!/usr/bin/env node
// Signet-side dependency gate only. No transaction construction or broadcast.
// Run with Node: the pinned spec's dApp is ESM and uses browser globals.
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { existsSync } from 'node:fs';

const root = resolve(import.meta.dirname, '../../tacit-spec');
const shim = resolve(root, 'tests/_domshim.mjs');
const dapp = resolve(root, 'dapp/tacit.js');
if (!existsSync(shim) || !existsSync(dapp))
  throw new Error('Pinned tacit-spec dApp and test shim are required');

await import(pathToFileURL(shim).href);
// _domshim defaults to mainnet. Override it before importing the dApp.
globalThis.localStorage.setItem('tacit-network-v1', 'signet');
const spec = await import(pathToFileURL(dapp).href);
if (spec.NET?.name !== 'signet')
  throw new Error('Refusing to load transaction builders outside signet');
for (const name of ['buildAndBroadcastCEtch', 'buildAndBroadcastCMint', 'buildAndBroadcastCXfer']) {
  if (typeof spec[name] !== 'function')
    throw new Error(`Pinned tacit-spec is missing ${name}`);
}
console.log('Pinned Tacit signet builders available (offline; no transactions generated)');
