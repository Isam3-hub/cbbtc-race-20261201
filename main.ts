// Placing hunter: buy once with all the cash on a 0.6% fall from the running 24-hour high, or at
// bar 720 if none came; bank the run once selling would leave +26 USDC, otherwise hold to the end.
import { runBars, type Batch, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';
const WINDOW = 1440; // closes the rolling high and low look back over
const WARMUP = 30; // closes seen before the first entry may be decided
const LAST_ENTRY = 1380; // no new position in the final hour
const PPM = 1_000_000n;
const DIP_PPM = 6_000n; // the low must be this far under the high
const STILL_LOW_PPM = 3_000n; // and the latest close at least this far under it
const FALLBACK_SEQ = 720; // no dip by here: buy anyway, an entry with no trade cannot place
const GOAL_UNITS = 26_000_000n; // bank the run at this net profit, in micro-USDC
const MAX_ENTRIES = 1;
const MAX_IMPACT_BPS = 40n; // no buy that would move the pool more than this
const BUY_SLIP_BPS = 150;
const SELL_SLIP_BPS = 200;

const closes: bigint[] = [];
let seen = 0;
let entries = 0;
let pending: string | null = null; // client id sent on the previous batch
let nextId = 1;

function onFills(batch: Batch): void {
  for (const f of batch.fills) {
    if (f.client_id !== pending) continue;
    // A rejection changes nothing: the next close decides afresh.
    if (f.status === 'filled' && f.side === 'buy') entries++;
  }
  // Every order is answered in the very next batch, so nothing stays in flight past it: were a report
  // ever missing, the account says what is held and the next close decides from that.
  pending = null;
}

function dipEntry(close: bigint): boolean {
  let hi = 0;
  let lo = 0;
  for (let i = 1; i < closes.length; i++) {
    if (closes[i]! >= closes[hi]!) hi = i; // latest highest close
    if (closes[i]! <= closes[lo]!) lo = i; // latest lowest close
  }
  const high = closes[hi]!;
  const low = closes[lo]!;
  if (lo < hi) return false; // the high came after the low: not a dip
  return low * PPM <= high * (PPM - DIP_PPM) && close * PPM <= high * (PPM - STILL_LOW_PPM);
}

/** Cash a sale of qty would leave at the latest close: after slippage, the pool's impact and the fee. */
function proceeds(state: BarsState, qty: bigint): bigint {
  const depth = state.depthAt(SYMBOL)?.[0] ?? 0n;
  if (depth === 0n) return 0n;
  const value = state.value(SYMBOL, qty);
  const slipped = (value * BigInt(10_000 - state.hello.fees.slippage_bps)) / 10_000n;
  const moved = (slipped * depth) / (depth + value);
  return (moved * BigInt(10_000 - state.hello.fees.fee_bps)) / 10_000n;
}

function send(order: { side: 'buy'; spend: bigint } | { side: 'sell'; qty: bigint }): OrderInput[] {
  const id = `dip${nextId++}`;
  pending = id;
  if (order.side === 'buy') {
    return [{ side: 'buy', client_id: id, symbol: SYMBOL, notional_quote_units: order.spend, max_slippage_bps: BUY_SLIP_BPS }];
  }
  return [{ side: 'sell', client_id: id, symbol: SYMBOL, qty: order.qty, max_slippage_bps: SELL_SLIP_BPS }];
}

function onBatch(state: BarsState, batch: Batch): OrderInput[] {
  onFills(batch);
  const bar = batch.bars.find((b) => b.symbol === SYMBOL);
  if (bar === undefined) return []; // a minute with no bar decides nothing
  const close = BigInt(bar.c);
  seen++;
  closes.push(close);
  if (closes.length > WINDOW) closes.shift();

  const held = state.positions.get(SYMBOL)?.qty ?? 0n;
  if (held > 0n) {
    const start = BigInt(state.hello.capital.quote_units);
    return state.cash + proceeds(state, held) >= start + GOAL_UNITS ? send({ side: 'sell', qty: held }) : [];
  }
  if (seen <= WARMUP || batch.seq > LAST_ENTRY || entries >= MAX_ENTRIES) return [];
  if (state.cash < BigInt(state.hello.fees.min_notional_quote_units)) return [];
  if (batch.seq < FALLBACK_SEQ && !dipEntry(close)) return [];
  // A drained pool would eat the whole target: wait for depth to come back.
  const impact = state.impactBps(SYMBOL, state.cash);
  if (impact === null || impact > MAX_IMPACT_BPS) return [];
  return send({ side: 'buy', spend: state.cash });
}

await runBars({ onBatch });
