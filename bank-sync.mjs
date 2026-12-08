// Trader Community Bank sync — READ-ONLY.
// Reads the bank wallet's public history from the Solana blockchain (Helius API) and writes bank-data.json.
// It never signs anything and has no access to the bank's funds: it only reads public data.
// The Helius key comes from the GitHub secret HELIUS_API_KEY and is never written to any public file.
// If anything fails, the previous bank-data.json is kept untouched (last valid data).

import { readFile, writeFile, rename } from 'node:fs/promises';

const BANK = '5V9axtVv34idU3kYgigZzDUpDGMUcWjpRyNvgX29Nx8B';
const TRADER_MINT = '7TnXXR1ytJ9PZDxgSA8VwbyKmEWZmiA2YAn55YyVpump';
const SOL_MINT = 'So11111111111111111111111111111111111111112';
const START = Date.UTC(2026, 10, 16) / 1000;           // 16 Nov 2026 00:00 UTC
// Known wallets shown with a name. Prefix match, so the label works with the full address.
const NAMES = [['DagH6wxNhoPnX6RyoSpp1nb4B9W1MFmxokwvJY5we9YR', '@Mabsvegas']];
// Shown in the history and the ranking only from these amounts (small transfers and look-alike dust stay out).
// Bank totals and balance always count everything.
const MIN_SHOWN = { TRADER: 500000, SOL: 0.1 };
// SOL moved only to open a token account (rent) is a network cost, not a contribution or a payment.
const RENT_MAX_SOL = 0.0025;
const OUT = process.env.BANK_OUT || 'bank-data.json';

const KEY = process.env.HELIUS_API_KEY;
const API = process.env.HELIUS_API_BASE || 'https://api-mainnet.helius-rpc.com';
const RPC = process.env.HELIUS_RPC || 'https://mainnet.helius-rpc.com/';
const DEX = process.env.DEX_BASE || 'https://api.dexscreener.com';

const sleep = ms => new Promise(r => setTimeout(r, ms));
const nameOf = a => (NAMES.find(([p]) => a && a.startsWith(p)) || [])[1] || null;

async function req(url, opt = {}, tries = 4) {
  let last;
  for (let i = 0; i < tries; i++) {
    try {
      const r = await fetch(url, opt);
      if (r.status === 429 || r.status >= 500) throw new Error('HTTP ' + r.status);
      if (!r.ok) throw Object.assign(new Error('HTTP ' + r.status), { fatal: true });
      return await r.json();
    } catch (e) { last = e; if (e.fatal) break; await sleep(1500 * (i + 1) ** 2); }
  }
  throw last;
}
const rpc = async (method, params) => {
  const j = await req(RPC + '?api-key=' + encodeURIComponent(KEY), {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params })
  });
  if (j.error) throw new Error(method + ': ' + (j.error.message || 'error'));
  return j.result;
};

// 1) Full history since 16 Nov 2026, page by page (100 per page)
// A plain $TRADER transfer often touches only the bank's token account, not the bank wallet itself,
// so the history of the bank's $TRADER token account(s) is read too and merged (no duplicates).
let BANK_TOKEN_ACCOUNTS = new Set();
async function pages(addr) {
  const all = []; let before = '';
  for (let page = 0; page < 500; page++) {
    const url = `${API}/v0/addresses/${addr}/transactions?api-key=${encodeURIComponent(KEY)}&limit=100${before ? '&before=' + before : ''}`;
    const txs = await req(url);
    if (!Array.isArray(txs) || !txs.length) break;
    all.push(...txs);
    before = txs[txs.length - 1].signature;
    if (txs[txs.length - 1].timestamp < START || txs.length < 100) break;
    await sleep(250);
  }
  return all;
}
async function history() {
  const accs = await rpc('getTokenAccountsByOwner', [BANK, { mint: TRADER_MINT }, { encoding: 'jsonParsed', commitment: 'confirmed' }]);
  BANK_TOKEN_ACCOUNTS = new Set((accs?.value || []).map(a => a.pubkey).filter(Boolean));
  const bySig = new Map();
  for (const addr of [BANK, ...BANK_TOKEN_ACCOUNTS]) for (const t of await pages(addr)) bySig.set(t.signature, t);
  return [...bySig.values()].filter(t => t.timestamp >= START);
}

// 2) Turn transactions into bank movements (in / out), one line per transfer
function movements(txs) {
  const out = [];
  for (const tx of txs) {
    if (tx.transactionError) continue;                   // failed transactions moved nothing
    const sig = tx.signature, time = tx.timestamp;
    const isTo = x => x.toUserAccount === BANK || BANK_TOKEN_ACCOUNTS.has(x.toTokenAccount);
    const isFrom = x => x.fromUserAccount === BANK || BANK_TOKEN_ACCOUNTS.has(x.fromTokenAccount);
    const hasToken = (tx.tokenTransfers || []).some(x => isTo(x) || isFrom(x));
    (tx.tokenTransfers || []).forEach((x, i) => {
      const inn = isTo(x), outt = isFrom(x);
      if (inn === outt) return;                           // not the bank, or bank to itself
      const amount = +x.tokenAmount;
      if (!(amount > 0)) return;
      out.push({ id: `${sig}:t${i}`, sig, time, dir: inn ? 'in' : 'out', wallet: (inn ? x.fromUserAccount : x.toUserAccount) || (inn ? x.fromTokenAccount : x.toTokenAccount), amount, mint: x.mint });
    });
    (tx.nativeTransfers || []).forEach((x, i) => {
      const inn = x.toUserAccount === BANK, outt = x.fromUserAccount === BANK;
      if (inn === outt) return;
      const amount = (+x.amount || 0) / 1e9;
      if (!(amount > 0)) return;
      if (hasToken && amount <= RENT_MAX_SOL) return;     // token-account rent, not a payment
      out.push({ id: `${sig}:n${i}`, sig, time, dir: inn ? 'in' : 'out', wallet: inn ? x.fromUserAccount : x.toUserAccount, amount, mint: SOL_MINT });
    });
  }
  return out;
}

// 3) Token names (symbol) for every mint seen
async function symbols(mints) {
  const map = { [TRADER_MINT]: 'TRADER', [SOL_MINT]: 'SOL' };
  const rest = [...new Set(mints)].filter(m => !map[m]);
  for (let i = 0; i < rest.length; i += 100) {
    try {
      const r = await rpc('getAssetBatch', { ids: rest.slice(i, i + 100) });
      (r || []).forEach(a => { if (a?.id) map[a.id] = a.token_info?.symbol || a.content?.metadata?.symbol || null; });
    } catch (e) { /* unknown symbol: the page shows the short mint address */ }
  }
  return map;
}

// 4) Live balance of the bank and prices in USD
async function balances() {
  const sol = (await rpc('getBalance', [BANK, { commitment: 'confirmed' }]))?.value / 1e9;
  const accs = await rpc('getTokenAccountsByOwner', [BANK, { mint: TRADER_MINT }, { encoding: 'jsonParsed', commitment: 'confirmed' }]);
  const trader = (accs?.value || []).reduce((a, x) => a + (+x.account?.data?.parsed?.info?.tokenAmount?.uiAmountString || 0), 0);
  return { sol, trader };
}
async function prices() {
  try {
    const ps = await req(`${DEX}/tokens/v1/solana/${TRADER_MINT}`);
    const p = (Array.isArray(ps) ? ps : []).filter(x => x.baseToken?.address === TRADER_MINT && /^(SOL|WSOL)$/i.test(x.quoteToken?.symbol || ''))
      .sort((a, b) => (b.liquidity?.usd || 0) - (a.liquidity?.usd || 0))[0];
    const trader = +p?.priceUsd || null, native = +p?.priceNative || null;
    return { trader, sol: trader && native ? trader / native : null };
  } catch (e) { return { trader: null, sol: null }; }
}

async function main() {
  if (!KEY) throw new Error('HELIUS_API_KEY is missing (GitHub secret)');
  let prev = null;
  try { prev = JSON.parse(await readFile(OUT, 'utf8')); } catch (e) {}

  const txs = await history();
  // Merge with what we already had: no duplicates, nothing lost if the API returns less this time
  const byId = new Map();
  for (const m of [...(prev?.transactions || []), ...movements(txs)]) byId.set(m.id, { ...byId.get(m.id), ...m });
  const list = [...byId.values()].filter(m => m.time >= START).sort((a, b) => b.time - a.time || a.id.localeCompare(b.id));

  const sym = await symbols(list.map(m => m.mint));
  const bal = await balances();
  const px = await prices();
  const usd = (mint, amt) => mint === TRADER_MINT && px.trader ? amt * px.trader : mint === SOL_MINT && px.sol ? amt * px.sol : null;

  const transactions = list.map(m => ({ ...m, token: sym[m.mint] || null, name: nameOf(m.wallet) }));
  const sum = (f) => transactions.filter(f).reduce((a, m) => a + m.amount, 0);
  const isMabs = m => nameOf(m.wallet) === '@Mabsvegas';

  // A transaction where the bank pays SOL and receives $TRADER is a purchase made by the bank (swap), not a gift
  const swapSigs = new Set(transactions.filter(m => m.dir === 'in' && m.mint === TRADER_MINT).map(m => m.sig)
    .filter(sig => transactions.some(o => o.sig === sig && o.dir === 'out' && o.mint === SOL_MINT)));
  // Each purchase is shown as ONE line: "Purchase · +X $TRADER for Y SOL", always shown whatever the amount
  const buys = [...swapSigs].map(sig => {
    const legs = transactions.filter(o => o.sig === sig);
    const got = legs.filter(o => o.dir === 'in' && o.mint === TRADER_MINT);
    const paid = legs.filter(o => o.dir === 'out' && o.mint === SOL_MINT).reduce((x, o) => Math.max(x, o.amount), 0);
    return { id: `${sig}:buy`, sig, time: got[0].time, dir: 'buy', wallet: got[0].wallet, amount: got.reduce((x, o) => x + o.amount, 0), mint: TRADER_MINT, token: 'TRADER', name: null, paid, paidToken: 'SOL' };
  });
  const shown = [...buys, ...transactions.filter(m => {
    if (swapSigs.has(m.sig)) return false;
    const min = m.mint === TRADER_MINT ? MIN_SHOWN.TRADER : m.mint === SOL_MINT ? MIN_SHOWN.SOL : Infinity;
    return m.amount >= min;
  })].sort((x, y) => y.time - x.time || x.id.localeCompare(y.id));

  // Contributor ranking ($TRADER only): wallets that sent $TRADER to the bank (purchases made by the bank excluded)
  const C = new Map();
  for (const m of shown.filter(m => m.dir === 'in' && m.mint === TRADER_MINT)) {
    const c = C.get(m.wallet) || { wallet: m.wallet, name: m.name, sigs: new Set(), tokens: {}, usd: 0, priced: false, first: m.time, last: m.time };
    c.sigs.add(m.sig);
    const k = m.token || m.mint; c.tokens[k] = (c.tokens[k] || 0) + m.amount;
    const v = usd(m.mint, m.amount); if (v != null) { c.usd += v; c.priced = true; }
    c.first = Math.min(c.first, m.time); c.last = Math.max(c.last, m.time);
    C.set(m.wallet, c);
  }
  const contributors = [...C.values()].map(c => ({ wallet: c.wallet, name: c.name, contributions: c.sigs.size, tokens: c.tokens, usd: c.priced ? +c.usd.toFixed(2) : null, first: c.first, last: c.last }))
    .sort((a, b) => (b.tokens.TRADER || 0) - (a.tokens.TRADER || 0) || b.usd - a.usd || b.contributions - a.contributions);

  const data = {
    bank: BANK, traderMint: TRADER_MINT, since: START,
    lastSync: new Date().toISOString(),
    balance: { trader: bal.trader, sol: bal.sol, traderUsd: px.trader ? bal.trader * px.trader : null, solUsd: px.sol ? bal.sol * px.sol : null },
    prices: { traderUsd: px.trader, solUsd: px.sol },
    totals: {
      traderInFromMabs: sum(m => m.dir === 'in' && m.mint === TRADER_MINT && isMabs(m)),
      traderIn: sum(m => m.dir === 'in' && m.mint === TRADER_MINT),
      traderOut: sum(m => m.dir === 'out' && m.mint === TRADER_MINT),
      traderBought: buys.reduce((x, m) => x + m.amount, 0),
      solIn: sum(m => m.dir === 'in' && m.mint === SOL_MINT),
      solOut: sum(m => m.dir === 'out' && m.mint === SOL_MINT),
      count: transactions.length
    },
    transactions: shown, contributors
  };
  if (!Number.isFinite(data.balance.trader) || !Number.isFinite(data.balance.sol)) throw new Error('balance unreadable');
  await writeFile(OUT + '.tmp', JSON.stringify(data, null, 1));
  await rename(OUT + '.tmp', OUT);                       // replaced only when everything succeeded
  console.log(`OK · ${transactions.length} movements (${shown.length} shown) · ${contributors.length} contributors · ${bal.trader} TRADER · ${bal.sol} SOL`);
}

main().catch(e => { console.error('Bank sync failed, previous bank-data.json kept:', e.message); process.exit(1); });
