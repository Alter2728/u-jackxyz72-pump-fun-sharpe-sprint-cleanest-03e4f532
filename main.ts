// Steady Sharpe paper bot for the pump.fun replay (agent-fun/replay/v2).
//
// Wire shape: the harness opens with one hello line, then sends one batch per slot, and
// this bot answers every batch with the orders it wants filled for that slot. Ranking is
// the hourly Sharpe ratio over a 6-hour window, so the orders favour many small,
// equal-sized round trips with tight exits over a few large bets. A curve earns an order
// only when its recent tape shows broad, accelerating buy pressure on a mature, liquid
// curve that has not already run too far. Tiny probe orders keep the distinct-mint
// guardrail on pace. All decisions are deterministic: only the hello constants and the
// batch stream matter, never the clock or Math.random.

import { LAMPORTS_PER_SOL, runBot, type OrderInput } from './vendor/makefun-bot.ts';

const LAMPORTS = 1e9;

// Entry shape, read off the tape of the last WINDOW_SLOTS slots before the current slot.
const MIN_AGE_SLOTS = 400;
const WINDOW_SLOTS = 60;
const RECENT_SLOTS = 20;
const MIN_TRADES = 8;
const MIN_BUYERS = 6;
const MIN_NET_INFLOW_SOL = 1.5;
const MIN_BUY_SHARE = 0.65;
const MAX_TOP_BUYER_SHARE = 0.5;
const MIN_RISE = 0.05;
const MAX_RISE = 0.4;
const NEAR_HIGH_SHARE = 0.95;
const MIN_RESERVE_SOL = 5;
const MAX_RESERVE_SOL = 50;

// Sizing: one flat stake per main position, total exposure capped far below the 10 SOL
// paper capital so a bad hour stays shallow in the hourly returns.
const STAKE_SOL = 0.1;
const MIN_BUY_SOL = 0.02;
const MAX_MAIN_POSITIONS = 4;
const MAX_EXPOSURE_SOL = 0.5;
const BUY_SLIPPAGE_BPS = 600;

// Exits: bank modest wins, cut losses fast, trail winners, leave on fading flow, on a
// single big sell, or when the position goes stale.
const TAKE_PROFIT = 0.08;
const STOP_LOSS = 0.04;
const TRAIL_ARM = 0.04;
const TRAIL_DROP = 0.03;
const MAX_HOLD_SLOTS = 400;
const FADE_OUTFLOW_SOL = 0.3;
const BIG_SELL_SOL = 1.0;
const COOLDOWN_SLOTS = 600;

// Guardrail pacing: round trips of at least 0.01 SOL on at least 20 distinct mints.
const TARGET_DISTINCT = 24;
const PROBE_SOL = 0.012;
const WINDOW_SECONDS = 6 * 3600;
const LATE_ENTRY_CUTOFF_SEC = 5 * 3600;
const FLATTEN_SEC = 5.5 * 3600;

// Portfolio brakes: a marked-equity dip halves new stakes, a deeper dip pauses entries,
// and an hourly entry budget stops fee churn when many curves flash in one slot range.
const BRAKE_HALF_DRAWDOWN = 0.025;
const BRAKE_PAUSE_DRAWDOWN = 0.05;
const BRAKE_PAUSE_SLOTS = 1200;
const MAX_ENTRIES_PER_HOUR = 3;
const HOUR_SLOTS = 9000;

interface TapeTrade {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
  price: number;
}

interface Tape {
  createdSlot: number | null;
  trades: TapeTrade[];
  entries: number;
  lastExitSlot: number;
}

interface Held {
  openedSlot: number;
  peakValueSol: number;
  exiting: boolean;
}

const tapes = new Map<string, Tape>();
const held = new Map<string, Held>();
const probeSelling = new Set<string>();
const roundTripped = new Set<string>();
const boughtMints = new Set<string>();
const entrySlots: number[] = [];
let firstBlockTime: number | null = null;
let lastBlockTime: number | null = null;
let firstSlot: number | null = null;
let peakEquitySol = 0;
let pauseUntilSlot = -1;

function tapeOf(mint: string): Tape {
  let tape = tapes.get(mint);
  if (tape === undefined) {
    tape = { createdSlot: null, trades: [], entries: 0, lastExitSlot: -1_000_000_000 };
    tapes.set(mint, tape);
  }
  return tape;
}

function elapsedSeconds(slot: number): number {
  if (firstBlockTime !== null && lastBlockTime !== null) return Math.max(0, lastBlockTime - firstBlockTime);
  if (firstSlot !== null) return Math.max(0, (slot - firstSlot) * 0.4);
  return 0;
}

function netFlowSol(tape: Tape, nowSlot: number, windowSlots: number): number {
  let net = 0;
  for (let i = tape.trades.length - 1; i >= 0; i--) {
    const trade = tape.trades[i]!;
    if (trade.slot <= nowSlot - windowSlots) break;
    net += trade.buy ? trade.sol : -trade.sol;
  }
  return net;
}

function scoreEntry(tape: Tape, nowSlot: number, reserveSol: number): number {
  if (reserveSol < MIN_RESERVE_SOL || reserveSol > MAX_RESERVE_SOL) return -1;
  if (tape.createdSlot === null || nowSlot - tape.createdSlot < MIN_AGE_SLOTS) return -1;
  const fromSlot = nowSlot - WINDOW_SLOTS;
  let buySol = 0;
  let sellSol = 0;
  let tradeCount = 0;
  let startPrice = -1;
  let highPrice = 0;
  let lastPrice = 0;
  const byBuyer = new Map<string, number>();
  for (const trade of tape.trades) {
    if (trade.slot <= fromSlot) {
      startPrice = trade.price;
      continue;
    }
    if (startPrice < 0) startPrice = trade.price;
    tradeCount++;
    if (trade.buy) {
      buySol += trade.sol;
      byBuyer.set(trade.user, (byBuyer.get(trade.user) ?? 0) + trade.sol);
    } else {
      sellSol += trade.sol;
    }
    if (trade.price > highPrice) highPrice = trade.price;
    lastPrice = trade.price;
  }
  if (tradeCount < MIN_TRADES || byBuyer.size < MIN_BUYERS) return -1;
  const net = buySol - sellSol;
  if (net < MIN_NET_INFLOW_SOL) return -1;
  const gross = buySol + sellSol;
  if (gross <= 0 || buySol / gross < MIN_BUY_SHARE) return -1;
  let topBuyer = 0;
  for (const amount of byBuyer.values()) if (amount > topBuyer) topBuyer = amount;
  if (buySol <= 0 || topBuyer / buySol > MAX_TOP_BUYER_SHARE) return -1;
  if (startPrice <= 0 || lastPrice <= 0) return -1;
  const rise = lastPrice / startPrice - 1;
  if (rise < MIN_RISE || rise > MAX_RISE) return -1;
  if (lastPrice < highPrice * NEAR_HIGH_SHARE) return -1;
  if (netFlowSol(tape, nowSlot, RECENT_SLOTS) <= 0) return -1;
  return net / Math.max(1, reserveSol) + rise * 0.5 + byBuyer.size * 0.01;
}

await runBot({
  onBatch(state, batch) {
    const nowSlot = batch.slot;
    if (firstSlot === null) firstSlot = nowSlot;
    const orders: OrderInput[] = [];
    const orderCap = state.hello.caps.max_orders_per_batch;
    const txSol = Number(state.txFeeLamports()) / LAMPORTS;
    const curveFeeShare = (state.hello.fees.protocol_bps_fallback + state.hello.fees.creator_bps_fallback) / 10_000;
    const bigSellMints = new Set<string>();
    const tradedMints: string[] = [];
    const tradedSeen = new Set<string>();

    for (const fill of batch.fills) {
      if (fill.status !== 'filled') continue;
      if (fill.side === 'buy' && BigInt(fill.quote_lamports) >= LAMPORTS_PER_SOL / 100n) {
        boughtMints.add(fill.mint);
      }
      if (fill.side === 'sell' && boughtMints.has(fill.mint)) {
        roundTripped.add(fill.mint);
      }
    }

    for (const event of batch.events) {
      if (event.block_time !== null) {
        if (firstBlockTime === null) firstBlockTime = event.block_time;
        if (lastBlockTime === null || event.block_time > lastBlockTime) lastBlockTime = event.block_time;
      }
      if (event.event === 'CreateEvent') {
        tapeOf(event.mint).createdSlot = event.slot;
      } else if (event.event === 'TradeEvent') {
        const tape = tapeOf(event.mint);
        const sol = Number(event.sol_amount) / LAMPORTS;
        tape.trades.push({
          slot: event.slot,
          buy: event.is_buy,
          sol,
          user: event.user,
          price: Number(event.virtual_quote_reserves) / Math.max(1, Number(event.virtual_token_reserves)),
        });
        if (!tradedSeen.has(event.mint)) {
          tradedSeen.add(event.mint);
          tradedMints.push(event.mint);
        }
        if (!event.is_buy && sol >= BIG_SELL_SOL) bigSellMints.add(event.mint);
      }
    }

    for (const mint of tradedMints) {
      const tape = tapes.get(mint)!;
      let cut = 0;
      while (cut < tape.trades.length && tape.trades[cut]!.slot <= nowSlot - WINDOW_SLOTS - 5) cut++;
      if (cut > 0) tape.trades.splice(0, cut);
    }

    const pendingByMint = new Map<string, number>();
    for (const pending of state.pending.values()) {
      pendingByMint.set(pending.order.mint, (pendingByMint.get(pending.order.mint) ?? 0) + 1);
    }
    const marksByMint = new Map(batch.marks.map((mark) => [mark.mint, mark] as const));
    const elapsed = elapsedSeconds(nowSlot);
    const flattening = elapsed >= FLATTEN_SEC;

    let equitySol = Number(state.cash) / LAMPORTS;
    for (const [mint, holding] of state.positions) {
      const curve = state.curves.get(mint);
      if (curve === undefined) continue;
      const mark = marksByMint.get(mint);
      const virtualQuote = mark ? Number(mark.virtual_quote_reserves) : Number(curve.virtual_quote_reserves);
      const virtualToken = mark ? Number(mark.virtual_token_reserves) : Number(curve.virtual_token_reserves);
      const tokens = Number(holding.token_amount);
      equitySol += ((tokens * virtualQuote) / Math.max(1, virtualToken + tokens) / LAMPORTS) * (1 - curveFeeShare);
    }
    if (equitySol > peakEquitySol) peakEquitySol = equitySol;
    const drawdown = peakEquitySol > 0 ? 1 - equitySol / peakEquitySol : 0;
    if (drawdown >= BRAKE_PAUSE_DRAWDOWN && nowSlot >= pauseUntilSlot) {
      pauseUntilSlot = nowSlot + BRAKE_PAUSE_SLOTS;
    }
    const stakeScale = drawdown >= BRAKE_HALF_DRAWDOWN ? 0.5 : 1;
    while (entrySlots.length > 0 && entrySlots[0]! <= nowSlot - HOUR_SLOTS) entrySlots.shift();

    // Exits first: every held position leaves on profit, loss, trailing drop, fading
    // flow, a big sell, staleness, or the late-window flatten, whichever comes first.
    for (const [mint, position] of held) {
      const holding = state.positions.get(mint);
      const curve = state.curves.get(mint);
      if (holding === undefined) {
        if (!pendingByMint.has(mint)) {
          held.delete(mint);
          tapeOf(mint).lastExitSlot = nowSlot;
        }
        continue;
      }
      if (curve === undefined || curve.complete) continue;
      const mark = marksByMint.get(mint);
      const virtualQuote = mark ? Number(mark.virtual_quote_reserves) : Number(curve.virtual_quote_reserves);
      const virtualToken = mark ? Number(mark.virtual_token_reserves) : Number(curve.virtual_token_reserves);
      const tokens = Number(holding.token_amount);
      const valueSol = ((tokens * virtualQuote) / Math.max(1, virtualToken + tokens) / LAMPORTS) * (1 - curveFeeShare) - txSol;
      const costSol = Number(holding.cost_lamports) / LAMPORTS;
      if (valueSol > position.peakValueSol) position.peakValueSol = valueSol;
      let exit = position.exiting || flattening;
      if (!exit && costSol > 0 && valueSol >= costSol * (1 + TAKE_PROFIT)) exit = true;
      if (!exit && costSol > 0 && valueSol <= costSol * (1 - STOP_LOSS)) exit = true;
      if (!exit && position.peakValueSol >= costSol * (1 + TRAIL_ARM) && valueSol <= position.peakValueSol * (1 - TRAIL_DROP)) exit = true;
      if (!exit && netFlowSol(tapeOf(mint), nowSlot, RECENT_SLOTS) < -FADE_OUTFLOW_SOL) exit = true;
      if (!exit && bigSellMints.has(mint)) exit = true;
      if (!exit && nowSlot - position.openedSlot > MAX_HOLD_SLOTS) exit = true;
      if (!exit) continue;
      position.exiting = true;
      let sellPending = false;
      for (const pending of state.pending.values()) {
        if (pending.order.mint === mint && pending.order.side === 'sell') sellPending = true;
      }
      if (sellPending) continue;
      if (orders.length >= orderCap) break;
      orders.push({ side: 'sell', mint, token_amount: holding.token_amount, max_slippage_bps: 10_000 });
    }

    // Probes sell as soon as their buy has landed in a later batch.
    for (const mint of [...probeSelling]) {
      const holding = state.positions.get(mint);
      const curve = state.curves.get(mint);
      if (holding === undefined) {
        if (!pendingByMint.has(mint)) probeSelling.delete(mint);
        continue;
      }
      if (curve === undefined || curve.complete || pendingByMint.has(mint) || held.has(mint)) continue;
      if (orders.length >= orderCap) break;
      orders.push({ side: 'sell', mint, token_amount: holding.token_amount, max_slippage_bps: 10_000 });
    }

    // Entries: rank this slot's traded curves by signal strength, take the best while a
    // position slot, the exposure cap and the cash buffer all allow the order.
    let freeSol = Number(state.freeCashLamports()) / LAMPORTS;
    let exposureSol = 0;
    for (const [mint] of held) {
      const holding = state.positions.get(mint);
      if (holding !== undefined) exposureSol += Number(holding.cost_lamports) / LAMPORTS;
    }
    let slotsLeft = state.hello.caps.max_open_positions - state.committedPositionCount();
    let mainLeft = MAX_MAIN_POSITIONS - held.size;

    if (!flattening && elapsed < LATE_ENTRY_CUTOFF_SEC && nowSlot >= pauseUntilSlot && entrySlots.length < MAX_ENTRIES_PER_HOUR) {
      const candidates: { mint: string; score: number }[] = [];
      for (const mint of tradedMints) {
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        if (held.has(mint) || probeSelling.has(mint) || pendingByMint.has(mint)) continue;
        const tape = tapes.get(mint)!;
        if (tape.entries >= 1) continue;
        if (nowSlot - tape.lastExitSlot < COOLDOWN_SLOTS) continue;
        const reserveSol = Number(curve.real_quote_reserves) / LAMPORTS;
        const score = scoreEntry(tape, nowSlot, reserveSol);
        if (score < 0) continue;
        candidates.push({ mint, score: score + (roundTripped.has(mint) ? 0 : 0.05) });
      }
      candidates.sort((a, b) => (b.score - a.score) || (a.mint < b.mint ? -1 : a.mint > b.mint ? 1 : 0));
      for (const candidate of candidates) {
        if (orders.length >= orderCap || slotsLeft <= 0 || mainLeft <= 0) break;
        if (entrySlots.length >= MAX_ENTRIES_PER_HOUR) break;
        const capSol = Number(state.maxBuyLamports(candidate.mint)) / LAMPORTS;
        let amountSol = Math.min(STAKE_SOL * stakeScale, capSol, MAX_EXPOSURE_SOL - exposureSol);
        if (amountSol > freeSol - txSol) amountSol = freeSol - txSol;
        if (amountSol < MIN_BUY_SOL) continue;
        const lamports = BigInt(Math.floor(amountSol * LAMPORTS));
        if (lamports < LAMPORTS_PER_SOL / 100n) continue;
        orders.push({ side: 'buy', mint: candidate.mint, quote_lamports: lamports, max_slippage_bps: BUY_SLIPPAGE_BPS });
        freeSol -= amountSol + txSol;
        exposureSol += amountSol;
        slotsLeft -= 1;
        mainLeft -= 1;
        held.set(candidate.mint, { openedSlot: nowSlot, peakValueSol: 0, exiting: false });
        tapes.get(candidate.mint)!.entries += 1;
        entrySlots.push(nowSlot);
      }
    }

    // Guardrail pacing: when distinct round trips lag the linear pace toward the
    // target, open one tiny probe order on a liquid curve not yet round-tripped.
    const paceShare = Math.min(1, elapsed / (WINDOW_SECONDS - 1800));
    const neededDistinct = Math.ceil(TARGET_DISTINCT * paceShare);
    if (
      !flattening &&
      roundTripped.size < neededDistinct &&
      probeSelling.size === 0 &&
      slotsLeft > 0 &&
      orders.length < orderCap &&
      freeSol >= PROBE_SOL + 2 * txSol
    ) {
      let probeMint: string | null = null;
      let probeReserve = -1;
      for (const mint of tradedMints) {
        if (held.has(mint) || probeSelling.has(mint) || pendingByMint.has(mint)) continue;
        if (roundTripped.has(mint) || state.positions.has(mint)) continue;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        const capSol = Number(state.maxBuyLamports(mint)) / LAMPORTS;
        if (capSol < PROBE_SOL) continue;
        const reserveSol = Number(curve.real_quote_reserves) / LAMPORTS;
        if (reserveSol > probeReserve) {
          probeReserve = reserveSol;
          probeMint = mint;
        }
      }
      if (probeMint !== null) {
        orders.push({
          side: 'buy',
          mint: probeMint,
          quote_lamports: BigInt(Math.floor(PROBE_SOL * LAMPORTS)),
          max_slippage_bps: BUY_SLIPPAGE_BPS,
        });
        probeSelling.add(probeMint);
      }
    }

    return orders;
  },
});
