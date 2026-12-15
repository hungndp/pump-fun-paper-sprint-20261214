// Pump.fun 6H Paper Sprint bot — proven-runner pullback scalp + scout tier
// + guardrail pacer. Self-contained: speaks agent-fun/replay/v2 directly on
// stdin/stdout (hello -> batch -> reply orders -> done). Deterministic: no
// clock, no environment, no randomness; every decision is a pure function
// of the batches seen so far, so two executions produce identical orders.
//
// Strategy sketch:
//  - Core: coins that already ran >=2.5x from create, pulled back 12-35%
//    from a recent peak, still >=1.8x, with buy flow in control and the
//    creator not sold. Half out at +10%, remainder rides to a -7% stop
//    (widened from -6%: measured 2026-12-15, the tighter stop whipsawed
//    out of pullback entries that then recovered), a 450-slot hard exit,
//    a 60-slot stall exit, or a creator dump.
//  - Scout: smaller stake on >=1.8x runners dipping 12-40%, +5%/-6%.
//  - Pacer: tiny quick flips, only when committed round trips fall behind
//    the pace needed to clear the >=20-coin guardrail inside a 6h final.

import { createInterface } from 'node:readline';

const LAMPORTS = 1_000_000_000;

// ---- tunable parameters (measured on the kit dev window; see BUILD-NOTES)
const CORE_STAKE_SOL = 0.5; // further capped at 1% of real reserve by caps
const SCOUT_STAKE_SOL = 0.03;
const PACER_STAKE_SOL = 0.011;
const EQUITY_FLOOR_SOL = 9.5; // below this, only the pacer keeps trading
const MAX_NEW_PER_BATCH = 2;
const PACER_START_SLOT = 4000; // slots after the first batch
const PACER_INTERVAL_SLOTS = 1500; // one committed trip per this many slots
const PACER_TARGET_CAP = 30; // a 6h final (~54k slots) paces to 30 committed
// trips, not 24: the >=20-coin guardrail keeps a real margin even if the
// core/scout tiers find nothing (dev-neutral, measured 2026-12-15)

// ---- harness / bookkeeping constants (values unchanged from first draft)
const MAX_OPEN_POSITIONS = 5;
const MAX_ORDERS_PER_BATCH = 16;
const BUY_SLIPPAGE_BPS = 1500;
const SELL_SLIPPAGE_BPS = 2500;
const MIN_TRIP_SOL = 0.01; // guardrail counts round trips at/above this
const HISTORY_WINDOW_SLOTS = 240;
const FLOW_WINDOW_TRADES = 12;
const PEAK_MAX_AGE_SLOTS = 40;

type Tier = 'core' | 'scout' | 'pacer';

interface TradeMark {
  slot: number;
  price: number;
}

interface FlowMark {
  buy: boolean;
  sol: number;
}

interface Coin {
  mint: string;
  createdSlot: number | null;
  creator: string | null;
  createPrice: number;
  price: number;
  realSol: number;
  complete: boolean;
  creatorSold: boolean;
  history: TradeMark[]; // prices inside the last 240 slots
  flow: FlowMark[]; // last 12 trades
}

interface PositionMeta {
  tier: Tier;
  decidedSlot: number;
  tookProfit: boolean;
  exitSent: boolean;
}

interface PendingOrder {
  mint: string;
  side: 'buy' | 'sell';
  tier: Tier;
  lamports: number;
}

interface Order {
  side: 'buy' | 'sell';
  client_id: string;
  mint: string;
  quote_lamports?: string;
  token_amount?: string;
  max_slippage_bps: number;
}

const coins = new Map<string, Coin>();
const held = new Map<string, { tokens: bigint; costLamports: bigint }>();
const meta = new Map<string, PositionMeta>();
const pending = new Map<string, PendingOrder>();
const everBought = new Set<string>();

let cashLamports = 10 * LAMPORTS;
let firstSlot: number | null = null;
let orderSeq = 0;
let committedTrips = 0; // buys >= 0.01 SOL placed, minus dead ones

function coinFor(mint: string): Coin {
  let c = coins.get(mint);
  if (!c) {
    c = {
      mint,
      createdSlot: null,
      creator: null,
      createPrice: 0,
      price: 0,
      realSol: 0,
      complete: false,
      creatorSold: false,
      history: [],
      flow: [],
    };
    coins.set(mint, c);
  }
  return c;
}

function priceOf(virtualQuote: string, virtualToken: string): number {
  const vt = Number(virtualToken);
  if (!(vt > 0)) return 0;
  return Number(virtualQuote) / vt;
}

function flowStats(c: Coin): { buys: number; net: number; maxSell: number } {
  let buys = 0;
  let net = 0;
  let maxSell = 0;
  for (const f of c.flow) {
    if (f.buy) {
      buys += 1;
      net += f.sol;
    } else {
      net -= f.sol;
      if (f.sol > maxSell) maxSell = f.sol;
    }
  }
  return { buys, net, maxSell };
}

// Highest price inside the 240-slot lookback, and how old that peak is.
function recentPeak(c: Coin, slot: number): { peak: number; age: number } {
  let peak = 0;
  let peakSlot = -1;
  for (const h of c.history) {
    if (slot - h.slot > HISTORY_WINDOW_SLOTS) continue;
    if (h.price > peak) {
      peak = h.price;
      peakSlot = h.slot;
    }
  }
  return { peak, age: peakSlot < 0 ? Number.POSITIVE_INFINITY : slot - peakSlot };
}

function committedCount(): number {
  const mints = new Set<string>(held.keys());
  for (const p of pending.values()) if (p.side === 'buy') mints.add(p.mint);
  return mints.size;
}

function pendingBuyLamports(): number {
  let sum = 0;
  for (const p of pending.values()) if (p.side === 'buy') sum += p.lamports;
  return sum;
}

// True while a sell for this mint is still in flight.
function hasPendingSell(mint: string): boolean {
  for (const p of pending.values()) {
    if (p.mint === mint && p.side === 'sell') return true;
  }
  return false;
}

// True while a buy for this mint is still in flight.
function hasPendingBuy(mint: string): boolean {
  for (const p of pending.values()) {
    if (p.mint === mint && p.side === 'buy') return true;
  }
  return false;
}

// A placed buy counts toward the guardrail pace only at/above the
// round-trip floor; smaller dust buys never committed a trip.
function isCountedTrip(lamports: number): boolean {
  return lamports >= MIN_TRIP_SOL * LAMPORTS;
}

// Committed trips the pacer wants banked by a given elapsed slot count:
// nothing during the warm-up, then one per interval up to the cap.
function pacerTarget(elapsedSlots: number): number {
  if (elapsedSlots < PACER_START_SLOT) return 0;
  const paced = Math.floor(elapsedSlots / PACER_INTERVAL_SLOTS);
  return Math.min(PACER_TARGET_CAP, paced);
}

function markedEquitySol(): number {
  let equity = cashLamports / LAMPORTS;
  for (const [mint, pos] of held) {
    const c = coins.get(mint);
    if (c && c.price > 0) equity += (Number(pos.tokens) * c.price) / LAMPORTS;
  }
  return equity;
}

function nextId(): string {
  orderSeq += 1;
  return `o${orderSeq}`;
}

function placeBuy(orders: Order[], c: Coin, tier: Tier, stakeSol: number, slot: number): void {
  const capSol = c.realSol * 0.01; // harness cap: 1% of real reserve
  const stake = Math.min(stakeSol, capSol);
  const lamports = Math.floor(stake * LAMPORTS);
  const id = nextId();
  orders.push({
    side: 'buy',
    client_id: id,
    mint: c.mint,
    quote_lamports: String(lamports),
    max_slippage_bps: BUY_SLIPPAGE_BPS,
  });
  pending.set(id, { mint: c.mint, side: 'buy', tier, lamports });
  everBought.add(c.mint);
  meta.set(c.mint, { tier, decidedSlot: slot, tookProfit: false, exitSent: false });
  if (isCountedTrip(lamports)) committedTrips += 1;
}

function placeSell(orders: Order[], mint: string, tokens: bigint, tier: Tier): void {
  const id = nextId();
  orders.push({
    side: 'sell',
    client_id: id,
    mint,
    token_amount: tokens.toString(),
    max_slippage_bps: SELL_SLIPPAGE_BPS,
  });
  pending.set(id, { mint, side: 'sell', tier, lamports: 0 });
}

// ---- entry filters -------------------------------------------------------

// Shared guard for every tier: a known, still-trading coin whose creator
// has not sold. Pure predicate; tier filters add their own thresholds.
function tradableCoin(c: Coin): boolean {
  if (c.createdSlot === null) return false;
  if (c.createPrice <= 0 || c.price <= 0) return false;
  if (c.creatorSold || c.complete) return false;
  return true;
}

// Fraction the price has fallen from a peak (0 at the peak itself).
function pullbackFromPeak(c: Coin, peak: number): number {
  return 1 - c.price / peak;
}

// Buy flow in control over the recent-trade window, tier thresholds aside.
function flowInControl(c: Coin, minBuys: number, minNetSol: number): boolean {
  const f = flowStats(c);
  return f.buys >= minBuys && f.net >= minNetSol && f.maxSell < 2;
}

function coreSignal(c: Coin, slot: number): boolean {
  if (!tradableCoin(c) || c.createdSlot === null) return false;
  const age = slot - c.createdSlot;
  if (age < 40 || age > 1800) return false;
  if (c.realSol < 18 || c.realSol > 120) return false;
  const { peak, age: peakAge } = recentPeak(c, slot);
  if (peak < 2.5 * c.createPrice || peakAge > PEAK_MAX_AGE_SLOTS) return false;
  if (c.price < 1.8 * c.createPrice) return false;
  const pullback = pullbackFromPeak(c, peak);
  if (pullback < 0.12 || pullback > 0.35) return false;
  if (c.flow.length < FLOW_WINDOW_TRADES) return false;
  return flowInControl(c, 7, 0.3);
}

function scoutSignal(c: Coin, slot: number): boolean {
  if (!tradableCoin(c) || c.createdSlot === null) return false;
  const age = slot - c.createdSlot;
  if (age < 30 || age > 1800) return false;
  if (c.realSol < 12) return false;
  const { peak, age: peakAge } = recentPeak(c, slot);
  if (peak < 1.8 * c.createPrice || peakAge > PEAK_MAX_AGE_SLOTS) return false;
  if (c.price < 1.4 * c.createPrice) return false;
  const dip = pullbackFromPeak(c, peak);
  if (dip < 0.12 || dip > 0.4) return false;
  if (c.flow.length < FLOW_WINDOW_TRADES) return false;
  return flowInControl(c, 7, 0.2);
}

function pacerSignal(c: Coin, slot: number): boolean {
  if (!tradableCoin(c) || c.createdSlot === null) return false;
  if (slot - c.createdSlot < 100) return false;
  if (c.realSol < 4) return false;
  if (c.price < 1.5 * c.createPrice) return false;
  if (c.flow.length < 8) return false;
  const f = flowStats(c);
  return f.buys >= 5 && f.net > 0 && f.maxSell < 2;
}

// ---- exits ---------------------------------------------------------------

function exitOrders(orders: Order[], slot: number): void {
  for (const [mint, pos] of held) {
    const m = meta.get(mint);
    const c = coins.get(mint);
    if (!m || !c || m.exitSent || pos.tokens <= 0n) continue;
    // A sell already in flight for this mint: wait for its fill.
    if (hasPendingSell(mint)) continue;

    const valueSol = (Number(pos.tokens) * c.price) / LAMPORTS;
    const costSol = Number(pos.costLamports) / LAMPORTS;
    if (!(costSol > 0) || !(valueSol > 0)) continue;
    const ratio = valueSol / costSol;
    const heldSlots = slot - m.decidedSlot;

    if (m.tier === 'core') {
      if (!m.tookProfit && ratio >= 1.1) {
        // Bank half; the remainder rides with the stop below.
        m.tookProfit = true;
        placeSell(orders, mint, pos.tokens / 2n, m.tier);
        continue;
      }
      const stalled = !m.tookProfit && heldSlots >= 60 && ratio < 1.02;
      if (ratio <= 0.93 || heldSlots >= 450 || stalled || c.creatorSold) {
        m.exitSent = true;
        placeSell(orders, mint, pos.tokens, m.tier);
      }
    } else if (m.tier === 'scout') {
      if (ratio >= 1.05 || ratio <= 0.94 || heldSlots >= 90 || c.creatorSold) {
        m.exitSent = true;
        placeSell(orders, mint, pos.tokens, m.tier);
      }
    } else {
      if (ratio >= 1.03 || ratio <= 0.97 || heldSlots >= 25 || c.creatorSold) {
        m.exitSent = true;
        placeSell(orders, mint, pos.tokens, m.tier);
      }
    }
  }
}

// ---- batch handling ------------------------------------------------------

function applyFills(fills: any[]): void {
  for (const f of fills) {
    const p = pending.get(f.client_id);
    if (!p) continue;
    pending.delete(f.client_id);
    if (f.status !== 'filled' && p.side === 'buy') {
      // Dead buy: it never becomes a round trip, so the pacer pace and the
      // one-buy-per-coin rule both forget it.
      if (isCountedTrip(p.lamports)) committedTrips -= 1;
      everBought.delete(p.mint);
      if (!held.has(p.mint)) meta.delete(p.mint);
    }
  }
}

function applyAccount(account: any): void {
  cashLamports = Number(account.cash_lamports);
  held.clear();
  for (const p of account.positions) {
    const tokens = BigInt(p.token_amount);
    if (tokens > 0n) {
      held.set(p.mint, { tokens, costLamports: BigInt(p.cost_lamports) });
    }
  }
}

function applyEvents(events: any[], candidates: string[]): void {
  const seen = new Set<string>();
  for (const e of events) {
    if (e.event === 'CreateEvent') {
      const c = coinFor(e.mint);
      c.createdSlot = e.slot;
      c.creator = e.creator;
      c.createPrice = priceOf(e.virtual_quote_reserves, e.virtual_token_reserves);
      c.price = c.createPrice;
      c.realSol = 0;
    } else if (e.event === 'TradeEvent') {
      const c = coinFor(e.mint);
      c.price = priceOf(e.virtual_quote_reserves, e.virtual_token_reserves);
      c.realSol = Number(e.real_quote_reserves) / LAMPORTS;
      if (c.creator === null && typeof e.creator === 'string') c.creator = e.creator;
      if (!e.is_buy && c.creator !== null && e.user === c.creator) c.creatorSold = true;
      if (c.price > 0) {
        c.history.push({ slot: e.slot, price: c.price });
        while (c.history.length > 0 && e.slot - c.history[0].slot > HISTORY_WINDOW_SLOTS) {
          c.history.shift();
        }
      }
      c.flow.push({ buy: Boolean(e.is_buy), sol: Number(e.sol_amount) / LAMPORTS });
      if (c.flow.length > FLOW_WINDOW_TRADES) c.flow.shift();
      if (!seen.has(e.mint)) {
        seen.add(e.mint);
        candidates.push(e.mint);
      }
    } else if (e.event === 'CompleteEvent') {
      coinFor(e.mint).complete = true;
    }
  }
}

function applyMarks(marks: any[]): void {
  for (const mk of marks) {
    const c = coinFor(mk.mint);
    const p = priceOf(mk.virtual_quote_reserves, mk.virtual_token_reserves);
    if (p > 0) c.price = p;
    c.realSol = Number(mk.real_quote_reserves) / LAMPORTS;
  }
}

function decide(batch: any): Order[] {
  const slot: number = batch.slot;
  if (firstSlot === null) firstSlot = slot;
  applyFills(batch.fills ?? []);
  applyAccount(batch.account);
  applyMarks(batch.marks ?? []);
  const candidates: string[] = [];
  applyEvents(batch.events ?? [], candidates);

  const orders: Order[] = [];
  exitOrders(orders, slot);

  let fresh = 0;
  const room = () => committedCount() < MAX_OPEN_POSITIONS && fresh < MAX_NEW_PER_BATCH;
  const freeCashSol = () =>
    (cashLamports - pendingBuyLamports()) / LAMPORTS - 0.001 * pending.size;

  if (markedEquitySol() >= EQUITY_FLOOR_SOL) {
    // Core first, in the order coins traded this batch; then scouts.
    for (const mint of candidates) {
      if (!room()) break;
      if (everBought.has(mint) || held.has(mint)) continue;
      const c = coins.get(mint);
      if (c && coreSignal(c, slot) && freeCashSol() > 0.2) {
        placeBuy(orders, c, 'core', CORE_STAKE_SOL, slot);
        fresh += 1;
      }
    }
    for (const mint of candidates) {
      if (!room()) break;
      if (everBought.has(mint) || held.has(mint)) continue;
      const c = coins.get(mint);
      if (c && scoutSignal(c, slot) && freeCashSol() > 0.05) {
        placeBuy(orders, c, 'scout', SCOUT_STAKE_SOL, slot);
        fresh += 1;
      }
    }
  }

  // Guardrail pacer: top up committed round trips to the pace a 6h final
  // needs, one tiny flip at a time, even when the equity floor stopped
  // the real tiers.
  const elapsed = slot - firstSlot;
  const target = pacerTarget(elapsed);
  let pacerOpen = false;
  for (const [mint, m] of meta) {
    if (m.tier === 'pacer' && (held.has(mint) || hasPendingBuy(mint))) {
      pacerOpen = true;
    }
  }
  const pacerRoom = committedCount() < MAX_OPEN_POSITIONS && fresh < MAX_NEW_PER_BATCH;
  if (!pacerOpen && committedTrips < target && pacerRoom) {
    for (const mint of candidates) {
      if (everBought.has(mint) || held.has(mint)) continue;
      const c = coins.get(mint);
      if (c && pacerSignal(c, slot) && freeCashSol() > 0.02) {
        placeBuy(orders, c, 'pacer', PACER_STAKE_SOL, slot);
        break;
      }
    }
  }

  return orders.slice(0, MAX_ORDERS_PER_BATCH);
}

async function main(): Promise<void> {
  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
  for await (const line of rl) {
    if (!line.trim()) continue;
    const msg = JSON.parse(line);
    if (msg.type === 'hello') {
      cashLamports = Number(msg.capital?.lamports ?? cashLamports);
    } else if (msg.type === 'batch') {
      const orders = decide(msg);
      process.stdout.write(JSON.stringify({ type: 'reply', seq: msg.seq, orders }) + '\n');
    } else if (msg.type === 'done') {
      rl.close();
      return;
    }
  }
}

await main();
