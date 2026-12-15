// Disposable Bitcoin Core lifecycle for our own local testnet (regtest).
// `chain: 'signet'` is kept only to verify a private-signet lifecycle; Core
// here cannot mine signet blocks. Never use these parameters on mainnet.
import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, readFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { dirname, join } from 'node:path';

async function freePort() {
  const server = createServer();
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  const port = address.port;
  await new Promise(resolve => server.close(resolve));
  return port;
}

export async function startLocalTestnet(runDir, { chain = 'regtest' } = {}) {
  if (!runDir) throw new Error('Explicit regtest run directory required');
  if (chain !== 'signet' && chain !== 'regtest')
    throw new Error(`Unsupported disposable chain ${chain}`);
  await mkdir(dirname(runDir), { recursive: true });
  await mkdir(runDir); // Exclusive: never add a datadir to a retained run.
  const datadir = await mkdtemp(join(runDir, 'bitcoin-core-'));
  const rpcPort = await freePort();
  let p2pPort = await freePort();
  while (p2pPort === rpcPort) p2pPort = await freePort();
  const networkArgs = chain === 'signet' ? ['-signet', '-signetchallenge=51'] : ['-regtest'];
  const child = spawn('bitcoind', [
    `-datadir=${datadir}`, ...networkArgs,
    '-server=1', '-listen=0', '-dnsseed=0', '-discover=0',
    '-txindex=1', '-fallbackfee=0.0001', '-rpcbind=127.0.0.1',
    '-rpcallowip=127.0.0.1', `-rpcport=${rpcPort}`, `-port=${p2pPort}`,
  ], { stdio: 'ignore' });
  const cli = (method, ...params) => new Promise((resolve, reject) => {
    const proc = spawn('bitcoin-cli', [
      `-datadir=${datadir}`, ...networkArgs, `-rpcport=${rpcPort}`, method, ...params.map(String),
    ], { stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '', stderr = '';
    proc.stdout.on('data', data => { stdout += data; });
    proc.stderr.on('data', data => { stderr += data; });
    proc.once('error', reject);
    proc.once('exit', code => code === 0 ? resolve(stdout.trim()) : reject(new Error(`${method}: ${stderr.trim()}`)));
  });
  // The same BitcoinRpcClient shape consumed by scripts/blocks/full-capture.ts.
  // The auth cookie never leaves the disposable Core datadir.
  const rpc = async (method, params = []) => {
    const cookie = (await readFile(join(datadir, chain, '.cookie'), 'utf8')).trim();
    const response = await fetch(`http://127.0.0.1:${rpcPort}/`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Basic ${Buffer.from(cookie).toString('base64')}`,
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 'dag-signet', method, params }),
    });
    if (!response.ok) throw new Error(`Bitcoin RPC HTTP ${response.status}`);
    const json = await response.json();
    if (json.error) throw new Error(`Bitcoin RPC ${method}: ${json.error.message}`);
    return json.result;
  };
  try {
    let ready = false;
    for (let i = 0; i < 100; i++) {
      if (child.exitCode !== null) throw new Error(`bitcoind exited: ${child.exitCode}`);
      try {
        const info = JSON.parse(await cli('getblockchaininfo'));
        if (info.chain !== chain ||
            (chain === 'signet' && info.signet_challenge?.toLowerCase() !== '51'))
          throw new Error('Bitcoin Core did not start the requested network');
        ready = true;
        break;
      } catch (error) {
        if (error.message.includes('did not start')) throw error;
        await new Promise(resolve => setTimeout(resolve, 100));
      }
    }
    if (!ready) throw new Error('Timed out waiting for local testnet RPC');
    const cookie = async () => (await readFile(join(datadir, chain, '.cookie'), 'utf8')).trim();
    return {
      datadir, rpcPort, cli, rpc, cookie,
      async stop() {
        try { await cli('stop'); } catch { child.kill('SIGTERM'); }
        if (child.exitCode === null)
          await new Promise(resolve => child.once('exit', resolve));
      },
    };
  } catch (error) {
    child.kill('SIGTERM');
    throw error;
  }
}
