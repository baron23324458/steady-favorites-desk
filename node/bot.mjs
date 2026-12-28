#!/usr/bin/env node
// Steady Favorites Desk — live prediction-market bot for make.fun
// predicted-predictions-week-01 (Node 22+, standard library only).
//
// Strategy (built for annualized MPPM with gamma = 10 over UTC day splits):
// a diversified basket of high-probability binary contracts ("favorites")
// that settle inside or just after the race window, bought small and spread
// across uncorrelated clusters. Gamma = 10 punishes variance hard, so the
// bot prefers many small, near-certain convergence gains over a few big
// directional bets:
//   * only contracts quoted 0.88..0.999 with a tight book (spread <= 0.012)
//     and real depth/volume, so spread + market-impact mark-down is tiny;
//   * per-name cap ~1.8% of equity and per-cluster cap ~4.5%, so one tail
//     outcome (a 0.97 favorite losing) costs at most ~1.8% of equity and a
//     correlated cluster (e.g. several Cuba markets) cannot sink the week;
//   * weights grow with the square root of yield-to-settlement, so 0.95
//     contracts earn more size than 0.998 contracts without dominating;
//   * positions whose price collapses (mid < 0.80 or > 0.12 below entry)
//     are cut, because a favorite that stops being a favorite is no longer
//     the trade that was underwritten;
//   * after the in-window settlements land, a smaller second sleeve rolls
//     into favorites ending within ~a week of the deadline; cash is kept
//     otherwise, since flat days only dilute a banked score while a fresh
//     variance day can erase it.
//
// predicted.gg serves no quotes, so prices/books come from Polymarket's
// public Gamma + CLOB APIs (the venue the instruments mirror). Orders go to
// predicted.gg with asset_class "prediction" and every race order is tagged
// client_order_id "mf1.<commit8>.<n>".
//
// Environment (never commit keys):
//   CT_API_KEY            predicted.gg agent API key (required)
//   RACE_COMMIT8          first 8 hex chars of the submitted commit (required)
//   PREDICTED_API_URL     default https://api.predicted.gg
//   STATE_FILE            persistent seq/entry state (default ./bot-state.json)
//   POLL_INTERVAL_SEC     default 900
//   TARGET_EXPOSURE       phase-A total exposure fraction (default 0.45)
//   TARGET_EXPOSURE_B     phase-B total exposure fraction (default 0.25)
//   MAX_NAME_FRAC         per-contract cap (default 0.018)
//   MAX_CLUSTER_FRAC      per-cluster cap (default 0.045)
//   MIN_ASK / MAX_ASK     favorite band (default 0.88 / 0.999)
//   MAX_SPREAD            default 0.012
//   MIN_VOLUME24          default 30000
//   MIN_ASK_DEPTH         dollars of ask depth within 1c (default 2500)
//   RACE_END              ISO deadline (default 2027-01-02T23:47:00Z)
//   DRY_RUN=1             print intended orders, send nothing
//   ONCE=1                one cycle then exit

import { createHash } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const DAY_MS = 86_400_000;
const envNum = (name, dflt) => {
  const v = Number(process.env[name]);
  return Number.isFinite(v) && process.env[name] !== undefined ? v : dflt;
};

const CFG = {
  baseUrl: (process.env.PREDICTED_API_URL || 'https://api.predicted.gg').replace(/\/+$/, ''),
  apiKey: process.env.CT_API_KEY || '',
  commit8: (process.env.RACE_COMMIT8 || '').toLowerCase(),
  stateFile: resolve(process.env.STATE_FILE || './bot-state.json'),
  pollSec: Math.max(60, envNum('POLL_INTERVAL_SEC', 900)),
  targetA: envNum('TARGET_EXPOSURE', 0.45),
  targetB: envNum('TARGET_EXPOSURE_B', 0.25),
  maxNameFrac: envNum('MAX_NAME_FRAC', 0.018),
  maxClusterFrac: envNum('MAX_CLUSTER_FRAC', 0.045),
  minAsk: envNum('MIN_ASK', 0.88),
  maxAsk: envNum('MAX_ASK', 0.999),
  maxSpread: envNum('MAX_SPREAD', 0.014),
  minVolume24: envNum('MIN_VOLUME24', 25_000),
  minAskDepth: envNum('MIN_ASK_DEPTH', 1_200),
  raceEnd: Date.parse(process.env.RACE_END || '2027-01-02T23:47:00Z'),
  dryRun: process.env.DRY_RUN === '1',
  once: process.env.ONCE === '1',
};

// Correlated-theme clusters: several listed markets are the same underlying
// event in different words, so caps must apply to the theme, not the symbol.
const CLUSTERS = [
  ['cuba', /cuba|diaz|daz_canel|castro/i],
  ['crypto-btc', /bitcoin|btc/i],
  ['crypto-alt', /hyperliquid|ethereum|solana/i],
  ['iran', /iran/i],
  ['taiwan-china', /taiwan|china|xi_jinping/i],
  ['russia-ukraine', /russia|ukraine|putin/i],
  ['venezuela', /venezuela|maduro/i],
  ['fed', /fed_|federal_reserve|interest_rate/i],
  ['movie', /movie|grossing|spider|avengers|wuthering/i],
  ['ai-model', /ai_model|best_ai|xai|google_have/i],
  ['france', /french|france/i],
  ['us-election', /democratic|republican|presidential_nomination|us_presiden/i],
  ['nba', /nba|trail_blazers|nuggets/i],
  ['gpu-rental', /rental_price|h200|b300/i],
  ['leader-out', /out_as|out_before|leader_of/i],
  ['invasion', /invade|invasion|capture/i],
];
function clusterOf(symbol, question) {
  const hay = `${symbol} ${question || ''}`;
  for (const [name, re] of CLUSTERS) if (re.test(hay)) return name;
  return symbol; // its own cluster
}

function log(...args) {
  console.log(`[${new Date().toISOString()}]`, ...args);
}

async function fetchJson(url, init = {}, timeoutMs = 20_000) {
  const res = await fetch(url, {
    ...init,
    signal: AbortSignal.timeout(timeoutMs),
    headers: { accept: 'application/json', 'content-type': 'application/json', ...(init.headers || {}) },
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`HTTP ${res.status} ${new URL(url).host}${new URL(url).pathname}: ${text.slice(0, 240)}`);
  return JSON.parse(text);
}
const api = (path, init = {}) =>
  fetchJson(CFG.baseUrl + path, { ...init, headers: { authorization: `Bearer ${CFG.apiKey}` } });
const pub = (url, init) => fetchJson(url, init);

// predicted.gg symbol for one side of a Polymarket market, derived from the
// market slug the same way the venue derives it (the API sends no token id).
function contractSymbol(slug, side, token) {
  const suffix = `_${side}.POLYMARKET`;
  let name = slug.toUpperCase().replace(/[^A-Z0-9]+/g, '_').replace(/^_|_$/g, '');
  const room = 64 - suffix.length;
  if (name.length > room) {
    const hash = createHash('sha256').update(`${name}:${token}`).digest('hex').slice(0, 8).toUpperCase();
    name = `${name.slice(0, room - 9).replace(/_$/, '')}_${hash}`;
  }
  return name + suffix;
}
const asList = (v) => (Array.isArray(v) ? v : JSON.parse(v || '[]'));

/** All tradable prediction contracts joined with Polymarket book + metadata. */
async function loadUniverse() {
  let cursor = '';
  const instruments = [];
  do {
    const page = await api(
      `/v1/instruments?asset_class=prediction&resolution_status=open&limit=500${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`,
    );
    instruments.push(...(page.items || []));
    cursor = page.has_more ? page.next_cursor : '';
  } while (cursor);
  const wanted = new Map(
    instruments.filter((i) => i.tradable && !i.close_only).map((i) => [i.symbol, i]),
  );

  const contracts = [];
  const seen = new Set();
  // Gamma rejects offset > 2000 (422); markets deeper than that are too
  // illiquid for this strategy anyway, so stop paging there.
  for (let offset = 0; offset <= 2000 && seen.size < wanted.size; offset += 100) {
    let markets;
    try {
      markets = await pub(
        `https://gamma-api.polymarket.com/markets?active=true&closed=false&order=volume24hr&ascending=false&limit=100&offset=${offset}`,
      );
    } catch {
      break;
    }
    if (!markets.length) break;
    for (const m of markets) {
      const tokens = asList(m.version === 'v2' ? m.positionIds : m.clobTokenIds);
      if (!m.slug || tokens.length !== 2) continue;
      for (const [i, side] of ['YES', 'NO'].entries()) {
        const symbol = contractSymbol(m.slug, side, tokens[i]);
        if (!wanted.has(symbol) || seen.has(symbol)) continue;
        seen.add(symbol);
        contracts.push({
          symbol,
          side,
          token: tokens[i],
          question: m.question || wanted.get(symbol).name || '',
          eventId: wanted.get(symbol).event_id || null,
          volume24hr: Number(m.volume24hr) || 0,
          liquidity: Number(m.liquidity) || 0,
          endsAt: Date.parse(m.endDate),
        });
      }
    }
  }

  for (let i = 0; i < contracts.length; i += 50) {
    const batch = contracts.slice(i, i + 50);
    const docs = await pub('https://clob.polymarket.com/books', {
      method: 'POST',
      body: JSON.stringify(batch.map((c) => ({ token_id: c.token }))),
    });
    const byToken = new Map(docs.map((d) => [d.asset_id, d]));
    for (const c of batch) {
      const doc = byToken.get(c.token);
      if (!doc) continue;
      const bids = (doc.bids || []).map((l) => [Number(l.price), Number(l.size)]).filter(([p, q]) => p > 0 && q > 0);
      const asks = (doc.asks || []).map((l) => [Number(l.price), Number(l.size)]).filter(([p, q]) => p > 0 && q > 0);
      if (!bids.length || !asks.length) continue;
      c.bid = Math.max(...bids.map(([p]) => p));
      c.ask = Math.min(...asks.map(([p]) => p));
      c.mid = (c.bid + c.ask) / 2;
      c.spread = c.ask - c.bid;
      c.askDepth1c = asks.filter(([p]) => p <= c.ask + 0.01).reduce((s, [p, q]) => s + p * q, 0);
      c.bidDepth1c = bids.filter(([p]) => p >= c.bid - 0.01).reduce((s, [p, q]) => s + p * q, 0);
      c.cluster = clusterOf(c.symbol, c.question);
    }
  }
  return contracts.filter((c) => Number.isFinite(c.mid));
}

/**
 * Pick the basket for this cycle. Phase A (before the in-window settlement
 * wave) buys favorites ending by the deadline; phase B rolls a smaller
 * sleeve into favorites ending within a week after it. Returns target
 * notionals per symbol.
 */
function planBasket(universe, equity, now) {
  const phaseA = now < CFG.raceEnd - 36 * 3_600_000;
  // Favorites ending just after the deadline still converge in mark during
  // the race; they are weighted down (no settlement pop inside the window).
  const endLimit = CFG.raceEnd + 7 * DAY_MS;
  const target = (phaseA ? CFG.targetA : CFG.targetB) * equity;
  const candidates = universe
    .filter((c) => c.ask >= CFG.minAsk && c.ask <= CFG.maxAsk)
    .filter((c) => c.spread <= CFG.maxSpread)
    .filter((c) => c.volume24hr >= CFG.minVolume24)
    .filter((c) => c.askDepth1c >= CFG.minAskDepth)
    .filter((c) => c.endsAt > now + 2 * 3_600_000 && c.endsAt <= endLimit)
    .map((c) => {
      const yieldToSettle = (1 - c.ask) / c.ask;
      const quality = Math.min(1, Math.log10(Math.max(c.volume24hr, 1)) / 6)
        * Math.min(1, c.askDepth1c / 20_000 + 0.35)
        * (1 - c.spread / (CFG.maxSpread * 2));
      const settleBonus = c.endsAt <= CFG.raceEnd ? 1 : 0.55;
      return { ...c, yieldToSettle, weight: Math.sqrt(Math.max(yieldToSettle, 0.0008)) * Math.max(quality, 0.05) * settleBonus };
    })
    .sort((a, b) => b.weight - a.weight);
  // One contract per market question (never both sides), best weight first.
  const byQuestion = new Map();
  for (const c of candidates) if (!byQuestion.has(c.question)) byQuestion.set(c.question, c);
  const picks = [...byQuestion.values()];

  const nameCap = CFG.maxNameFrac * equity;
  const clusterCap = CFG.maxClusterFrac * equity;
  const alloc = new Map();
  const clusterUsed = new Map();
  let remaining = target;
  // Water-filling: repeat proportional passes until caps or target bind.
  for (let pass = 0; pass < 12 && remaining > 25; pass++) {
    const open = picks.filter((c) => (alloc.get(c.symbol) || 0) < nameCap - 1
      && (clusterUsed.get(c.cluster) || 0) < clusterCap - 1);
    if (!open.length) break;
    const totalWeight = open.reduce((s, c) => s + c.weight, 0);
    let spent = 0;
    for (const c of open) {
      const room = Math.min(
        nameCap - (alloc.get(c.symbol) || 0),
        clusterCap - (clusterUsed.get(c.cluster) || 0),
      );
      const add = Math.min(room, (remaining * c.weight) / totalWeight);
      if (add < 1) continue;
      alloc.set(c.symbol, (alloc.get(c.symbol) || 0) + add);
      clusterUsed.set(c.cluster, (clusterUsed.get(c.cluster) || 0) + add);
      spent += add;
    }
    if (spent < 1) break;
    remaining -= spent;
  }
  return { phase: phaseA ? 'A' : 'B', target, picks, alloc };
}

function loadState() {
  if (existsSync(CFG.stateFile)) {
    try { return JSON.parse(readFileSync(CFG.stateFile, 'utf8')); } catch { /* fall through */ }
  }
  return { seq: Math.floor(Date.now() / 1000), entries: {}, ordersSent: 0, fillsSeen: 0 };
}
function saveState(state) {
  writeFileSync(CFG.stateFile, JSON.stringify(state, null, 1) + '\n');
}

async function placeOrder(state, order) {
  state.seq += 1;
  const clientOrderId = `mf1.${CFG.commit8}.${state.seq}`;
  const body = { client_order_id: clientOrderId, asset_class: 'prediction', time_in_force: 'gtc', ...order };
  if (CFG.dryRun) {
    log('DRY', JSON.stringify(body));
    return { dry: true, clientOrderId };
  }
  const accepted = await api('/v1/orders', { method: 'POST', body: JSON.stringify(body) });
  state.ordersSent += 1;
  const o = accepted.order || {};
  log(`order ${body.side} ${body.symbol} id=${clientOrderId} status=${o.status || 'accepted'} filled_qty=${o.filled_qty ?? '?'} avg=${o.avg_fill_price ?? o.average_price ?? '?'}`);
  return { accepted, clientOrderId };
}

async function cycle(state) {
  const now = Date.now();
  const [account, posList, universe] = await Promise.all([
    api('/v1/account'),
    api('/v1/positions'),
    loadUniverse(),
  ]);
  const equity = Number(account.equity);
  const cash = Number(account.cash);
  if (!Number.isFinite(equity) || equity <= 0) throw new Error('equity unavailable');
  const positions = new Map((posList.items || []).map((p) => [String(p.symbol), p]));
  const bySymbol = new Map(universe.map((c) => [c.symbol, c]));
  log(`equity=$${equity.toFixed(2)} cash=$${cash.toFixed(2)} positions=${positions.size} universe=${universe.length}`);

  // --- risk exits first: a favorite that collapsed is cut, not averaged ---
  for (const [symbol, pos] of positions) {
    const qty = Number(pos.qty || 0);
    if (!(qty > 0)) continue;
    const c = bySymbol.get(symbol);
    const entry = state.entries[symbol]?.avgAsk;
    if (!c) continue; // resolved/settled or no longer listed: venue handles it
    const collapsed = c.mid < 0.80 || (entry && c.mid < entry - 0.12);
    if (collapsed) {
      log(`EXIT ${symbol} mid=${c.mid.toFixed(3)} entry=${entry ?? '?'} qty=${pos.qty}`);
      try {
        await placeOrder(state, { symbol, side: 'sell', type: 'market', qty: String(pos.qty) });
        delete state.entries[symbol];
      } catch (err) {
        log(`exit refused ${symbol}: ${err.message}`);
      }
    }
  }

  if (now > CFG.raceEnd - 2 * 3_600_000) {
    log('inside final 2h: no new buys, holding marks to the deadline');
    saveState(state);
    return;
  }

  // --- entries / top-ups toward the basket targets ---
  const { phase, target, picks, alloc } = planBasket(universe, equity, now);
  log(`phase=${phase} target=$${target.toFixed(0)} picks=${picks.length} planned=$${[...alloc.values()].reduce((s, v) => s + v, 0).toFixed(0)}`);
  let budget = Math.max(0, cash - 0.02 * equity); // keep a 2% cash buffer
  for (const c of picks) {
    const want = alloc.get(c.symbol) || 0;
    if (want < 50) continue;
    const held = positions.get(c.symbol);
    const heldValue = held ? Number(held.qty || 0) * c.mid : 0;
    const delta = want - heldValue;
    if (delta < Math.max(50, 0.15 * want)) continue; // close enough; avoid churn
    const notional = Math.min(delta, budget, 0.24 * equity);
    if (notional < 50) continue;
    try {
      const res = await placeOrder(state, {
        symbol: c.symbol, side: 'buy', type: 'market', notional: notional.toFixed(2),
      });
      budget -= notional;
      if (!res.dry) {
        const prev = state.entries[c.symbol] || { notional: 0, avgAsk: c.ask };
        const total = prev.notional + notional;
        state.entries[c.symbol] = {
          notional: total,
          avgAsk: (prev.avgAsk * prev.notional + c.ask * notional) / total,
          cluster: c.cluster,
          endsAt: new Date(c.endsAt).toISOString(),
          question: c.question,
        };
      }
      log(`  buy $${notional.toFixed(0)} ${c.symbol} ask=${c.ask.toFixed(3)} spr=${c.spread.toFixed(3)} vol=$${Math.round(c.volume24hr)} cluster=${c.cluster} ends=${new Date(c.endsAt).toISOString().slice(0, 10)}`);
    } catch (err) {
      log(`buy refused ${c.symbol}: ${err.message}`);
    }
  }
  saveState(state);
}

async function main() {
  if (!CFG.apiKey) throw new Error('CT_API_KEY is required');
  if (!/^[0-9a-f]{8}$/.test(CFG.commit8)) throw new Error('RACE_COMMIT8 must be 8 hex chars');
  const state = loadState();
  log(`Steady Favorites Desk starting commit8=${CFG.commit8} poll=${CFG.pollSec}s dry=${CFG.dryRun} targetA=${CFG.targetA} targetB=${CFG.targetB}`);
  for (;;) {
    try {
      await cycle(state);
    } catch (err) {
      log(`cycle error: ${err.message}`);
    }
    if (CFG.once) break;
    await new Promise((r) => setTimeout(r, CFG.pollSec * 1000));
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((err) => { console.error(err.message); process.exit(1); });
}
