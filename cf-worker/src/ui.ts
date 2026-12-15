/** Clean, tabbed Explorer + API Docs UI for api.dag-tacit.workers.dev. */
export const EXPLORER_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>dag-tacit · Bitcoin Tacit IPLD Explorer & API</title>
<style>
  :root { color-scheme: dark; --bg:#090c12; --card:#111622; --card2:#161d2e; --bd:#222b3e; --fg:#e6edf3; --muted:#8b949e; --acc:#58a6ff; --ok:#3fb950; }
  * { box-sizing:border-box; }
  body { margin:0; font:13px/1.55 ui-monospace,SFMono-Regular,Menlo,monospace; background:var(--bg); color:var(--fg); }
  header { border-bottom:1px solid var(--bd); background:var(--card); padding:14px 24px; display:flex; align-items:center; justify-content:space-between; flex-wrap:wrap; gap:12px; }
  .brand { display:flex; align-items:center; gap:10px; font-size:16px; font-weight:700; }
  .dot { width:8px; height:8px; border-radius:50%; background:var(--ok); display:inline-block; }
  nav { display:flex; gap:6px; }
  nav button { background:transparent; color:var(--muted); border:1px solid transparent; padding:6px 14px; border-radius:6px; font:inherit; cursor:pointer; }
  nav button.active { background:var(--card2); color:var(--fg); border-color:var(--bd); font-weight:700; }
  main { max-width:1120px; margin:24px auto; padding:0 24px 48px; }
  .tab { display:none; }
  .tab.active { display:block; }
  .grid { display:grid; grid-template-columns:repeat(auto-fit,minmax(160px,1fr)); gap:12px; margin-bottom:20px; }
  .card { background:var(--card); border:1px solid var(--bd); border-radius:8px; padding:14px; }
  .k { color:var(--muted); font-size:11px; text-transform:uppercase; letter-spacing:.04em; }
  .v { font-size:19px; font-weight:700; margin-top:4px; }
  form { display:flex; gap:8px; margin-bottom:18px; }
  input { flex:1; background:var(--card); border:1px solid var(--bd); color:var(--fg); padding:10px 12px; border-radius:6px; font:inherit; }
  button.pri { background:var(--acc); color:#090c12; border:0; padding:8px 16px; border-radius:6px; font:inherit; font-weight:700; cursor:pointer; }
  button.sec { background:var(--card); color:var(--fg); border:1px solid var(--bd); padding:6px 12px; border-radius:6px; font:inherit; cursor:pointer; }
  button:disabled { opacity:.35; cursor:default; }
  table { width:100%; border-collapse:collapse; background:var(--card); border:1px solid var(--bd); border-radius:8px; overflow:hidden; margin-bottom:10px; }
  th, td { text-align:left; padding:9px 12px; border-bottom:1px solid var(--bd); font-size:12px; }
  th { color:var(--muted); font-weight:600; background:var(--card2); }
  tr:last-child td { border-bottom:0; }
  a { color:var(--acc); text-decoration:none; }
  a:hover { text-decoration:underline; }
  .pager { display:flex; align-items:center; justify-content:space-between; margin-bottom:26px; color:var(--muted); font-size:12px; }
  pre { background:var(--card); border:1px solid var(--bd); border-radius:8px; padding:14px; overflow:auto; max-height:360px; font-size:12px; }
  h2 { font-size:14px; margin:22px 0 10px; color:var(--fg); text-transform:uppercase; letter-spacing:.05em; }
  .badge { display:inline-block; padding:2px 6px; border-radius:4px; font-size:11px; font-weight:700; background:#15314b; color:var(--acc); margin-right:6px; }
  .ep { display:flex; justify-content:space-between; align-items:center; gap:12px; padding:10px 12px; border-bottom:1px solid var(--bd); flex-wrap:wrap; }
  .ep:last-child { border-bottom:0; }
  .desc { color:var(--muted); font-size:12px; }
</style>
</head>
<body>
<header>
  <div class="brand"><span class="dot"></span> dag-tacit <span style="color:var(--muted);font-weight:400;font-size:12px">Bitcoin → IPLD DAG-CBOR / CARv1</span></div>
  <nav>
    <button id="navExplorer" class="active" onclick="showTab('explorer')">Explorer</button>
    <button id="navDocs" onclick="showTab('docs')">API &amp; Docs</button>
  </nav>
</header>

<main>
  <!-- TAB 1: EXPLORER -->
  <section id="tab-explorer" class="tab active">
    <form id="searchForm">
      <input id="q" placeholder="Search height, block hash, txid, bafy… CIDv1, or scriptPubKey hex" />
      <button class="pri" type="submit">Search</button>
    </form>
    <pre id="searchOut" style="display:none"></pre>

    <div class="grid" id="stats"></div>

    <h2>Latest Tacit Blocks</h2>
    <table><thead><tr><th>Height</th><th>Block Hash</th><th>CIDv1</th><th>Txs</th><th>Time (UTC)</th><th>Actions</th></tr></thead><tbody id="blocksBody"></tbody></table>
    <div class="pager">
      <span id="blocksInfo"></span>
      <div><button class="sec" id="bPrev">Prev</button> <button class="sec" id="bNext">Next</button></div>
    </div>

    <h2>Latest Tacit Transactions</h2>
    <table><thead><tr><th>Height</th><th>Txid</th><th>CIDv1</th><th>Fee (BTC)</th><th>Actions</th></tr></thead><tbody id="txsBody"></tbody></table>
    <div class="pager">
      <span id="txsInfo"></span>
      <div><button class="sec" id="tPrev">Prev</button> <button class="sec" id="tNext">Next</button></div>
    </div>
  </section>

  <!-- TAB 2: API & DOCS -->
  <section id="tab-docs" class="tab">
    <h2>Bitcoin RPC &amp; Esplora JSON API (/v1)</h2>
    <div class="card" style="padding:0;margin-bottom:20px">
      <div class="ep"><div><span class="badge">GET</span><a href="/health">/health</a></div><div class="desc">Service health, synced Bitcoin tip height, and table counts</div></div>
      <div class="ep"><div><span class="badge">GET</span><a href="/v1/latest">/v1/latest</a></div><div class="desc">Latest synced height, latest Tacit block, and UTXO counts</div></div>
      <div class="ep"><div><span class="badge">GET</span><a href="/v1/blocks?limit=20&offset=0">/v1/blocks</a></div><div class="desc">Paginated Tacit blocks (?limit, ?offset, ?beforeHeight)</div></div>
      <div class="ep"><div><span class="badge">GET</span><code>/v1/block/:heightOrHashOrCid</code></div><div class="desc">Bitcoin Core RPC getblock(3) JSON (Tacit txs only, full txinwitness &amp; prevout) + top-level cid</div></div>
      <div class="ep"><div><span class="badge">GET</span><code>/v1/block/:id/txs/:startIndex</code></div><div class="desc">Paginated RPC txs in a block (max 25/page, Esplora-compatible)</div></div>
      <div class="ep"><div><span class="badge">GET</span><a href="/v1/txs?limit=20&offset=0">/v1/txs</a></div><div class="desc">Paginated latest Tacit transactions</div></div>
      <div class="ep"><div><span class="badge">GET</span><code>/v1/tx/:txidOrCid</code></div><div class="desc">Bitcoin Core RPC tx JSON (vsize, BTC fee/value, full txinwitness, prevout, hex) + top-level cid</div></div>
      <div class="ep"><div><span class="badge">GET</span><code>/v1/tx/:txidOrCid/hex</code></div><div class="desc">Raw serialized BIP-144 transaction hex (text/plain, reconstructed from Tx node)</div></div>
      <div class="ep"><div><span class="badge">GET</span><code>/v1/tx/:txidOrCid/merkle-proof</code></div><div class="desc">Bitcoin Merkle inclusion proof + block header (Esplora-compatible)</div></div>
      <div class="ep"><div><span class="badge">GET</span><code>/v1/tx/:txidOrCid/outspends</code></div><div class="desc">Spent status per output index (Esplora-compatible)</div></div>
      <div class="ep"><div><span class="badge">GET</span><code>/v1/utxo/:txid/:vout</code></div><div class="desc">Single UTXO value (BTC), scriptPubKey, height, and spent status</div></div>
      <div class="ep"><div><span class="badge">GET</span><code>/v1/address/:pubkeyHex</code></div><div class="desc">Outputs for scriptPubKey hex (?unspentOnly=true&amp;limit=100)</div></div>
      <div class="ep"><div><span class="badge">GET</span><code>/v1/search/:query</code></div><div class="desc">Universal search: height, block hash, txid, bafy… CIDv1, or pubkey hex</div></div>
    </div>

    <h2>IPFS Trustless Gateway (/ipfs)</h2>
    <div class="card" style="padding:0;margin-bottom:20px">
      <div class="ep"><div><span class="badge">GET</span><code>/ipfs/:cidv1</code></div><div class="desc">Exact shallow IPLD DAG-CBOR node as JSON with CIDv1 links (immutable cache)</div></div>
      <div class="ep"><div><span class="badge">GET</span><code>/ipfs/:cidv1?resolve=true</code></div><div class="desc">Recursively expand linked DAG-CBOR child nodes as JSON</div></div>
      <div class="ep"><div><span class="badge">GET</span><code>/ipfs/:cidv1?format=car</code></div><div class="desc">Stream canonical CARv1 archive (or pass Accept: application/vnd.ipld.car)</div></div>
      <div class="ep"><div><span class="badge">GET</span><code>/ipfs/:cidv1?format=dag-cbor</code></div><div class="desc">Raw DAG-CBOR block bytes (application/vnd.ipld.dag-cbor)</div></div>
      <div class="ep"><div><span class="badge">GET</span><code>/ipfs/:cidv1/txs/0</code></div><div class="desc">IPLD subpath traversal across 2-level Block &rarr; Tx[] DAG-CBOR links</div></div>
      <div class="ep"><div><span class="badge">HEAD</span><code>/ipfs/:cidv1?format=car</code></div><div class="desc">Zero-body gateway probe (Content-Length, ETag, Vary: Accept)</div></div>
    </div>

    <h2>Architecture Notes</h2>
    <pre>1. Capture Policy: indexes every Bitcoin tx containing a valid OP_FALSE OP_IF &lt;push "TACIT"&gt; envelope start.
   Consensus/proof validation is strictly downstream (wallets &amp; TacitValidator).
2. Storage (v1): R2 stores 1 canonical Block CAR (cars/&lt;blockCid&gt;.car) per Tacit block (Block &rarr; Tx[], &gt;64KB witness raw links).
   D1 holds relational indexes (blocks, txs, raw_blobs, vouts, meta_stats) + exact (car_offset, car_len) slices for O(1) R2 byte-range reads.
3. Caching &amp; Rate Limits: 120 req/60s per IP; 1-year immutable edge cache on /ipfs/* &amp; proofs; 30s SWR on /v1/*.</pre>
  </section>
</main>

<script>
const short = s => s && s.length > 20 ? s.slice(0, 10) + '…' + s.slice(-8) : (s || '—');
const LIMIT = 10;
let bOff = 0, tOff = 0;

function showTab(name) {
  document.getElementById('tab-explorer').classList.toggle('active', name === 'explorer');
  document.getElementById('tab-docs').classList.toggle('active', name === 'docs');
  document.getElementById('navExplorer').classList.toggle('active', name === 'explorer');
  document.getElementById('navDocs').classList.toggle('active', name === 'docs');
}

async function loadLatest() {
  const lat = await fetch('/v1/latest').then(r=>r.json());
  const s = lat.stats || {};
  document.getElementById('stats').innerHTML = [
    ['Network', lat.network || 'mainnet'],
    ['Synced BTC Tip', lat.syncedHeight ?? '—'],
    ['Tacit Blocks', s.blocks ?? 0],
    ['Tacit Txs', s.txs ?? 0],
    // spent tracks Tacit-tx outspends only — it is not the full Bitcoin UTXO set.
    ['UTXOs (Unspent)', (s.unspent_vouts ?? 0) + ' / ' + (s.vouts ?? 0)],
  ].map(([k,v]) => '<div class="card"><div class="k">'+k+'</div><div class="v">'+v+'</div></div>').join('');
}

async function loadBlocks() {
  const d = await fetch('/v1/blocks?limit='+LIMIT+'&offset='+bOff).then(r=>r.json());
  document.getElementById('blocksBody').innerHTML = (d.blocks || []).map(b =>
    '<tr><td><a href="/v1/block/'+b.height+'">#'+b.height+'</a></td>'+
    '<td><a href="/v1/block/'+b.hash+'">'+short(b.hash)+'</a></td>'+
    '<td><a href="/ipfs/'+b.cid+'">'+short(b.cid)+'</a></td>'+
    '<td>'+b.tx_count+'</td>'+
    '<td>'+new Date(b.time*1000).toISOString().slice(0,19).replace('T',' ')+'</td>'+
    '<td><a href="/v1/block/'+b.height+'/txs/0">Txs</a> · <a href="/ipfs/'+b.cid+'?format=car">CAR</a></td></tr>'
  ).join('') || '<tr><td colspan="6">No Tacit blocks indexed yet</td></tr>';
  document.getElementById('blocksInfo').textContent = 'Showing '+(bOff+1)+'–'+(bOff+(d.blocks||[]).length)+' of '+(d.total||0);
  document.getElementById('bPrev').disabled = bOff === 0;
  document.getElementById('bNext').disabled = !d.hasMore;
}

async function loadTxs() {
  const d = await fetch('/v1/txs?limit='+LIMIT+'&offset='+tOff).then(r=>r.json());
  document.getElementById('txsBody').innerHTML = (d.txs || []).map(t =>
    '<tr><td><a href="/v1/block/'+t.height+'">#'+t.height+'</a></td>'+
    '<td><a href="/v1/tx/'+t.txid+'">'+short(t.txid)+'</a></td>'+
    '<td><a href="/ipfs/'+t.cid+'">'+short(t.cid)+'</a></td>'+
    '<td>'+(t.fee ?? '—')+'</td>'+
    '<td><a href="/v1/tx/'+t.txid+'/merkle-proof">Proof</a> · <a href="/v1/tx/'+t.txid+'/hex">Hex</a> · <a href="/v1/tx/'+t.txid+'/outspends">Outspends</a></td></tr>'
  ).join('') || '<tr><td colspan="5">No Tacit txs indexed yet</td></tr>';
  document.getElementById('txsInfo').textContent = 'Showing '+(tOff+1)+'–'+(tOff+(d.txs||[]).length)+' of '+(d.total||0);
  document.getElementById('tPrev').disabled = tOff === 0;
  document.getElementById('tNext').disabled = !d.hasMore;
}

document.getElementById('bPrev').onclick = () => { bOff = Math.max(0, bOff - LIMIT); loadBlocks(); };
document.getElementById('bNext').onclick = () => { bOff += LIMIT; loadBlocks(); };
document.getElementById('tPrev').onclick = () => { tOff = Math.max(0, tOff - LIMIT); loadTxs(); };
document.getElementById('tNext').onclick = () => { tOff += LIMIT; loadTxs(); };
document.getElementById('searchForm').onsubmit = async (e) => {
  e.preventDefault();
  const q = document.getElementById('q').value.trim();
  if (!q) return;
  const out = document.getElementById('searchOut');
  out.style.display = 'block';
  out.textContent = 'Searching…';
  const r = await fetch('/v1/search/' + encodeURIComponent(q));
  out.textContent = JSON.stringify(await r.json(), null, 2);
};

loadLatest(); loadBlocks(); loadTxs();
</script>
</body>
</html>`
