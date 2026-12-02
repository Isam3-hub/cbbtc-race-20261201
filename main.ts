// Dip rider: wait for cbBTC to fall 1.25% from its 4-hour high, buy once with all the cash,
// bank a 2.25% gain, otherwise carry the position to the end of the window.
import { runBars, type Batch, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';
const WINDOW = 240; // closes the rolling high and low look back over
const WARMUP = 30; // closes seen before the first entry may be decided
const LAST_ENTRY = 1380; // no new position in the final hour
const PPM = 1_000_000n;
const DIP_PPM = 12_500n; // the low must be this far under the high
const STILL_LOW_PPM = 6_250n; // and the latest close at least this far under it
const TAKE_PROFIT_PPM = 22_500n; // sell when the close is this far over the average fill price
const MAX_ENTRIES = 1;
const MAX_IMPACT_BPS = 40n; // no buy that would move the pool more than this
const BUY_SLIP_BPS = 150;
const SELL_SLIP_BPS = 200;

const closes: bigint[] = [];
let seen = 0;
let entries = 0;
let pending: string | null = null; // client id sent on the previous batch
let nextId = 1;
let entryPrice = 0n; // price of the fill we hold, at the bar's price scale

function onFills(batch: Batch): void {
  for (const f of batch.fills) {
    if (f.client_id !== pending) continue;
    if (f.status !== 'filled') continue; // rejected: the next close decides afresh
    if (f.side === 'buy') {
      entries++;
      entryPrice = BigInt(f.price);
    }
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
    if (entryPrice === 0n) entryPrice = close; // a holding with no fill report: measure from here
    return close * PPM >= entryPrice * (PPM + TAKE_PROFIT_PPM) ? send({ side: 'sell', qty: held }) : [];
  }
  if (seen <= WARMUP || batch.seq > LAST_ENTRY || entries >= MAX_ENTRIES) return [];
  if (state.cash < BigInt(state.hello.fees.min_notional_quote_units)) return [];
  if (!dipEntry(close)) return [];
  // A drained pool would eat the whole target: wait for depth to come back.
  const impact = state.impactBps(SYMBOL, state.cash);
  if (impact === null || impact > MAX_IMPACT_BPS) return [];
  return send({ side: 'buy', spend: state.cash });
}

await runBars({ onBatch });
