// Calm scalper for the pump.fun Sharpe sprint.
//
// The ranking metric is hourly Sharpe, so this bot prefers many small,
// short, similar trades over a few large swings: smooth hourly returns
// beat one lucky moonshot. Each batch it refreshes per-mint trade flow
// from the events since the last slot, buys only coins whose recent flow
// is clearly buy-heavy with a rising price, and exits every position
// quickly on a take-profit, a stop-loss, a trailing give-back, or a time
// stop. The stake is fixed and small, so at most five open positions put
// only a fraction of the 10 SOL capital at risk and drawdown stays far
// under the 50% guardrail. Breadth comes from rotation: one entry per
// mint at first, so round trips spread across many coins, with looser
// entries late in the window if the 20-mint round-trip bar lags.
//
// Deterministic: decisions use only the hello constants and the batch
// stream (slot, events, fills, orders state) — no clock, no randomness.

import { LAMPORTS_PER_SOL, runBot, type OrderInput } from './vendor/makefun-bot.ts';

const STAKE = LAMPORTS_PER_SOL / 20n; // equal 0.05 SOL stake per entry
const MIN_BUY = LAMPORTS_PER_SOL / 100n; // 0.01 SOL guardrail round-trip floor
const MIN_NET_FLOW = (LAMPORTS_PER_SOL * 3n) / 10n; // >= 0.3 SOL net buying in the window
const MIN_RESERVE = LAMPORTS_PER_SOL * 2n; // skip curves under 2 SOL of real reserves
const BUY_SLIPPAGE_BPS = 800;
const SELL_SLIPPAGE_BPS = 1200;
const TAKE_PROFIT = 1.15; // sell once value reaches +15% over cost
const STOP_LOSS = 0.93; // sell once value falls to -7% under cost
const TRAIL_ARM = 1.08; // trailing exit arms after +8%
const TRAIL_GIVEBACK = 0.95; // then sell on a 5% fall from the peak value
const TIME_STOP_SLOTS = 1800; // about 12 minutes at 0.4s slots
const FLOW_WINDOW_SLOTS = 900; // buy-flow lookback, about 6 minutes
const COOLDOWN_SLOTS = 1800; // no re-entry on a mint for about 12 minutes after an exit
const RELAX_AFTER_SLOTS = 36000; // about 4 hours in, loosen entries if breadth lags

interface Flow {
  buySol: bigint;
  sellSol: bigint;
  buys: number;
  sells: number;
  firstPrice: number;
  lastPrice: number;
  lastSlot: number;
}

interface Held {
  entrySlot: number;
  peakValue: number;
}

const flows = new Map<string, Flow>();
const held = new Map<string, Held>();
const entriesPerMint = new Map<string, number>();
const lastExitSlot = new Map<string, number>();
const roundTripped = new Set<string>();
let firstSlot = -1;

function priceOf(virtualQuote: bigint, virtualToken: bigint): number {
  if (virtualToken === 0n) return 0;
  return Number(virtualQuote) / Number(virtualToken);
}

await runBot({
  onBatch(state, batch) {
    if (firstSlot < 0) firstSlot = batch.slot;
    const orders: OrderInput[] = [];
    const caps = state.hello.caps;
    const txFee = state.txFeeLamports();

    // Fold this batch's trades into the per-mint flow window.
    for (const e of batch.events) {
      if (e.event !== 'TradeEvent') continue;
      const price = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
      let f = flows.get(e.mint);
      if (f === undefined || batch.slot - f.lastSlot > FLOW_WINDOW_SLOTS) {
        f = { buySol: 0n, sellSol: 0n, buys: 0, sells: 0, firstPrice: price, lastPrice: price, lastSlot: batch.slot };
        flows.set(e.mint, f);
      }
      if (e.is_buy) {
        f.buySol += BigInt(e.quote_amount);
        f.buys += 1;
      } else {
        f.sellSol += BigInt(e.quote_amount);
        f.sells += 1;
      }
      f.lastPrice = price;
      f.lastSlot = batch.slot;
    }

    // Bookkeeping: completed round trips, exit slots, held positions.
    for (const fill of batch.fills) {
      if (fill.side === 'sell' && fill.status === 'filled') {
        roundTripped.add(fill.mint);
        lastExitSlot.set(fill.mint, batch.slot);
      }
    }
    for (const mint of [...held.keys()]) {
      if (!state.positions.has(mint)) held.delete(mint);
    }
    for (const mint of state.positions.keys()) {
      if (!held.has(mint)) held.set(mint, { entrySlot: batch.slot, peakValue: 0 });
    }

    // Exits first, so a closing position frees its slot for a new entry.
    const selling = new Set<string>();
    for (const p of state.pending.values()) if (p.order.side === 'sell') selling.add(p.order.mint);
    for (const [mint, h] of held) {
      if (selling.has(mint)) continue;
      const pos = state.positions.get(mint);
      const curve = state.curves.get(mint);
      if (pos === undefined || curve === undefined || curve.complete) continue;
      const gross = Number(pos.token_amount) * priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      const value = gross * 0.9875; // rough sell-side curve fees
      const cost = Number(pos.cost_lamports);
      if (cost <= 0) continue;
      if (value > h.peakValue) h.peakValue = value;
      const ratio = value / cost;
      const aged = batch.slot - h.entrySlot >= TIME_STOP_SLOTS;
      const trailed = h.peakValue >= cost * TRAIL_ARM && value <= h.peakValue * TRAIL_GIVEBACK;
      if (ratio >= TAKE_PROFIT || ratio <= STOP_LOSS || trailed || aged) {
        if (orders.length < caps.max_orders_per_batch) {
          orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: SELL_SLIPPAGE_BPS });
          selling.add(mint);
        }
      }
    }

    // Entries: fresh, buy-heavy flow and a rising (not yet extended) price.
    // Two breadth stages guard the 20-mint round-trip bar: after about 4
    // hours the filters loosen if round trips lag, and in the last hour
    // they loosen further while skipping mints that already round-tripped,
    // so late orders add new coins instead of repeats.
    const elapsed = batch.slot - firstSlot;
    const relaxed = elapsed >= RELAX_AFTER_SLOTS && roundTripped.size < 24;
    const late = elapsed >= 45000 && roundTripped.size < 20;
    let free = state.freeCashLamports();
    let slots = caps.max_open_positions - state.committedPositionCount() + selling.size;
    for (const [mint, f] of flows) {
      if (orders.length >= caps.max_orders_per_batch || slots <= 0) break;
      if (state.positions.has(mint) || selling.has(mint)) continue;
      if (late && roundTripped.has(mint)) continue;
      if ((entriesPerMint.get(mint) ?? 0) >= (relaxed || late ? 2 : 1)) continue;
      if (batch.slot - (lastExitSlot.get(mint) ?? -COOLDOWN_SLOTS) < COOLDOWN_SLOTS) continue;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      if (curve.real_quote_reserves < MIN_RESERVE) continue;
      if (batch.slot - f.lastSlot > 120) continue; // flow must be fresh
      const trades = f.buys + f.sells;
      const buyShare = trades === 0 ? 0 : f.buys / trades;
      const rise = f.firstPrice > 0 ? f.lastPrice / f.firstPrice : 0;
      const rising = rise >= (late ? 0.99 : relaxed ? 1.0 : 1.04) && rise <= 1.3;
      const strong = late ? f.buySol * 2n >= 3n * (f.sellSol + 1n) : f.buySol >= (relaxed ? 2n : 3n) * (f.sellSol + 1n);
      const deep = f.buys >= (late ? 2 : relaxed ? 3 : 6) && trades >= (late ? 3 : relaxed ? 5 : 8);
      if (!rising || !strong || !deep || buyShare < (late ? 0.5 : relaxed ? 0.55 : 0.7)) continue;
      if (f.buySol - f.sellSol < (late ? MIN_NET_FLOW / 10n : relaxed ? MIN_NET_FLOW / 3n : MIN_NET_FLOW)) continue;
      const cap = state.maxBuyLamports(mint);
      if (cap < MIN_BUY) continue;
      const amount = cap < STAKE ? cap : STAKE;
      if (free < amount + txFee) continue;
      orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: BUY_SLIPPAGE_BPS });
      entriesPerMint.set(mint, (entriesPerMint.get(mint) ?? 0) + 1);
      free -= amount + txFee;
      slots -= 1;
    }
    return orders;
  },
});
