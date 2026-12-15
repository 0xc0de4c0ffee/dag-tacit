export {
  parseBitcoinHeader,
  headerLinksToPrevious,
  parseRawBitcoinBlock,
  verifyRpcTransactionFields,
  bitcoinInclusionTrace,
  checkTacitCommitReveal,
} from './validator/index.ts'
export {
  sourceInteger,
  sourceHex,
  validateStrictSourceBlock,
  validateStrictSourceTx,
  captureRpcTx,
  compactBitsTarget,
  serializeBlockHeader,
  verifyBlockHeaderPow,
  validateRpcBlockHeader,
  validateRpcBlock,
  rawBlockBytes,
  verifyCapturedBlock,
  computeMerkleRootFromBranch,
  expectedMerkleDepth,
  verifyMerkleBranch,
} from './validator/index.ts'
export type { HeaderPowOptions, HeaderPowVerification, VerifiedBlock } from './validator/index.ts'
export type {
  ParsedBitcoinHeader,
  RawBitcoinInput,
  RawBitcoinTransaction,
  RawBitcoinHeader,
  RawBitcoinBlock,
  TrustedBitcoinCheckpoint,
  BitcoinInclusionRpc,
  BitcoinWitnessCandidate,
} from './validator/index.ts'

export { DagTacitWalker } from './indexer/index.ts'
export type { BlockStore } from './indexer/index.ts'

export { DagTacitGenerator, buildBlockManifest } from './indexer/index.ts'
export type {
  CidTxEntry,
  CidBlockManifest,
  BlockManifestTx,
  BlockManifestBlock,
  BuiltBlockCar,
} from './indexer/index.ts'

export {
  encodeNode,
  encodeRawLeaf,
  hexToBytes,
  bytesToHex,
  btcToSatoshis,
  reverseBytes,
  doubleSha256,
  hashDisplayHex,
  nodeWithValue,
  cidDigestMatches,
} from './common/index.ts'
export {
  witnessHasTacitMagicHex,
  containsTacitMagic,
  hasTacitEnvelopeStart,
  txHasTacitEnvelopeStart,
} from './common/index.ts'
export {
  serializeBitcoinTx,
  buildMerkleTree,
  extractMerkleBranch,
  buildMerkleBranch,
} from './common/index.ts'
export {
  readVarint,
  readCarHeaderRoots,
  indexCarEntries,
  indexCarOffsets,
} from './indexer/index.ts'
export type { CarEntryIndex } from './indexer/index.ts'

export {
  ScriptReader,
  findEnvelopePushes,
  decodeTacitFrame,
  OpcodeRegistry,
  TacitEnvelopeScanner,
  isIndexable,
  parseCanonicalEnvelope,
  canonicalEnvelopeAtInput,
  discoverCarrierEnvelopes,
  decodePayload,
  carrierRecords,
} from './validator/index.ts'
export type {
  ScriptOp,
  FrameDecode,
  EnvelopeStatus,
  EnvelopeObservation,
  EnvelopeDiagnostic,
  EnvelopeScan,
  MalformedCarrier,
  CanonicalEnvelope,
  CarrierEnvelope,
} from './validator/index.ts'

export {
  buildVinEntry,
  buildVoutEntry,
  buildTxNode,
  buildBlockNode,
  processBlock,
} from './indexer/index.ts'

export {
  buildBlockIndex,
  buildRangeRoot,
  buildBlockCarFile,
  buildCarFile,
} from './indexer/index.ts'

export {
  decodeTacitOperation,
  projectTacitRecords,
  TacitProtocol,
} from './validator/index.ts'
export type { TacitOperation, DecodeOperationOptions, TacitDagRecord, ProjectableBlock, ProjectableTx } from './validator/index.ts'

export {
  decodeTransfer,
  decodeBoundTransfer,
  decodeMint,
  decodeBurn,
  decodePmint,
  decodeAtomicTransfer,
  decodeAtomicVariableTransfer,
  atomicAssetInputPositions,
  decodePreauthBid,
  decodeDrop,
  decodeDclaim,
  decodeLpUnbond,
  decodeLpAddWire,
  decodeLpRemoveWire,
  decodeSwapBatchWire,
  decodeProtocolFeeClaimWire,
  decodeSwapVarWire,
  decodeSwapRouteWire,
  decodeFarmInitWire,
  decodeLpBondWire,
  decodeLpHarvestWire,
  decodeFarmRefundWire,
  decodeBtcShield,
  decodeBtcSpend,
  decodeBtcAggregate,
} from './validator/index.ts'
export type {
  Transfer,
  BoundTransfer,
  BoundTransferOutput,
  MintPayload,
  BurnPayload,
  PmintPayload,
  AtomicTransferPayload,
  PreauthBidPayload,
  DropPayload,
  DclaimPayload,
  ClaimWitness,
  LpUnbondPayload,
  LpAddWire,
  LpRemoveWire,
  SwapBatchWire,
  SwapBatchIntentWire,
  SwapBatchReceiptWire,
  SwapBatchArbiterWire,
  ProtocolFeeClaimWire,
  SwapVarWire,
  SwapRouteWire,
  SwapRouteHopWire,
  FarmInitWire,
  LpBondWire,
  LpHarvestWire,
  FarmRefundWire,
  PoolOutput,
  PoolBoundary,
  PoolShield,
  PoolSpend,
  PoolAggregate,
} from './validator/index.ts'

export {
  decodeBridgeBurn,
  decodeCrossoutMint,
  decodeCbtcLock,
  decodeCbtcRedeem,
  decodeBtcCall,
  decodeEthCall,
} from './validator/index.ts'
export type { BridgeBurn, CrossoutMint, CbtcLock, CbtcRedeem, BtcCall, EthCall } from './validator/index.ts'

export {
  preflightBtcPoolSpend,
  preflightShieldHistory,
  selectPoolCarrierRecords,
} from './validator/index.ts'
export type {
  SpendPreflightContext,
  SpendPreflightResult,
  SpendPreflightDelta,
  ShieldHistorySource,
  ShieldHistoryBarReason,
  ShieldHistoryResult,
  PoolCarrierSelection,
  PoolCarrierDisposition,
} from './validator/index.ts'

export {
  assetOutputWire,
  outputCandidates,
  tacitOutputCount,
  candidateAssetAssociation,
  scanBlockEnvelopes,
} from './validator/index.ts'
export type {
  AssetOutputWire,
  OutputCandidate,
  AssetAssociation,
  TxScanReport,
  BlockScanReport,
} from './validator/index.ts'

export {
  classifyOpcodeAcceptance,
  captured,
  decoded,
  assessExternal,
  linkTransparentNoteCandidates,
  inspectOpcodePayload,
} from './validator/index.ts'
export type {
  OpcodeAcceptance,
  OpcodeView,
  ArchivalOpcodeClass,
  StateReadiness,
  ValidationOutcome,
  VerifiedCheck,
  EvidenceProvenance,
  CheckName,
  InputDisposition,
  NoteOutpoint,
  CandidateNote,
  CandidateNoteHistory,
  NoteLinkIssue,
} from './validator/index.ts'

export {
  decodeArchiveCar,
  encodeArchiveCar,
  signedVersion,
} from './validator/index.ts'
export type {
  ArchiveDecodeLimits,
  ArchivedBlock,
  ArchivedTx,
  ArchivedVin,
  ArchivedVout,
} from './validator/index.ts'
export type { CarrierRecord } from './validator/index.ts'
export { TacitValidator } from './validator/index.ts'
export type {
  BlockCarVerification,
  CarChainVerification,
  VerifyBlockCarOptions,
  EdgeEvidenceSummary,
  InspectedBlockCar,
} from './validator/index.ts'

export {
  deriveAssetId,
  parseCetchPayload,
  decodeCetch,
  parseTPetchWirePayload,
  extractAssetId,
} from './validator/index.ts'
export type { CetchWirePayload, TPetchWireParams } from './validator/index.ts'

export {
  SCHEMA_VERSION,
  TACIT_GENESIS_HEIGHT,
  NETWORK_INIT_HEIGHTS,
  normalizeNetwork,
  MAGIC,
  VERSION,
  DAG_CBOR_CODE,
  RAW_CODEC,
  SHA256_CODE,
  LARGE_WITNESS_LINK_BYTES,
  loadConfig,
  loadPinConfig,
} from './common/index.ts'
export type { BitcoinNetwork, LoadConfigOverrides } from './common/index.ts'
export {
  OPCODES,
  OPCODE_NAMES,
  OPCODES_INFO,
  OPCODE_INFO_BY_BYTE,
  opcodeInfo,
  opcodeFamily,
  describeOpcode,
  SHIPPED_OPCODES,
  MAINNET_POW_LIMIT,
  SIGNET_POW_LIMIT,
  REGTEST_POW_LIMIT,
  MAINNET_GENESIS_BITS,
  DEFAULT_MAX_TARGET_MULTIPLIER,
  powLimitForNetwork,
} from './validator/index.ts'
export type { OpcodeFamily, OpcodeDescriptor, OpcodeInfo, OpcodeStatus } from './validator/index.ts'


export type {
  BitcoinBlock,
  BitcoinTx,
  BitcoinVin,
  BitcoinVout,
  BitcoinScriptSig,
  BitcoinScriptPubKey,
  BitcoinPrevout,
  DecodePayloadResult,
  DecodedPayloadResult,
  DecodedPayloadError,
  Link,
  VinPrevout,
  VinEntry,
  VoutEntry,
  Tx,
  Block,
  RangeRoot,
  BlockIndex,
  EncodedNode,
  EncodedNodeWithValue,
  CidMap,
  ProcessedBlock,
  Asset,
  DagTacitConfig,
  BitcoinRpcClient,
  RpcMethod,
  RpcParams,
  PinServiceConfig,
} from './common/index.ts'
