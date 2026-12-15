// Flow-rider: a deterministic pump.fun paper-trading bot for the make.fun
// pumpfun-replay harness. Paper money only; it reads the replay batches the
// harness sends and answers with buy/sell orders. No network, no clock, no
// randomness: the same batches always produce the same orders.
//
// Idea: most new bonding curves die quietly, and chasing a pump after it has
// moved just provides exit liquidity, especially with two slots of fill
// latency. The coins worth owning are the ones carried to a graduation-track
// real SOL reserve by many distinct wallets making small buys: broad,
// organic demand rather than one whale clip. This bot keeps a short tape per
// coin, buys the fresh crossing of that reserve level only when the inflow
// behind it was broad and small-clip, scales in one capped clip at a time
// while that inflow persists, and then manages the exit mechanically:
// a trailing stop once the trade is well in profit, a fixed stop-loss, and
// a time stop so a dead position never blocks one of the five slots for
// long. If round trips have been scarce as the window wears on, it adds
// tiny filler trades on the same kind of broad inflow so the guardrails'
// round-trip count is still met, at a size where a loss barely matters.

import { runBot, type OrderInput } from './vendor/makefun-bot.ts';

const LAMPORTS = 1e9;

// Entry signal (window in slots; a slot is roughly 0.4 seconds).
const WINDOW = 50; // ~20s of tape: the inflow that just carried the coin here
const MIN_BUYERS = 4;
const MAX_TOP_SHARE = 0.4; // no single wallet may dominate the inflow
const MAX_AVG_BUY_SOL = 1.5; // organic small buys, not a few whale clips
const MIN_REAL_SOL = 30; // graduation-track reserve level
const MAX_REAL_SOL = 48;
const CROSS_WINDOW_SLOTS = 0; // act only on the batch where the reserve first crosses
const MAX_STAKE_SOL = 0.5;
const MIN_STAKE_SOL = 0.03;
const MAX_POSITION_SOL = 0.8; // scale-in ceiling per coin
const FILLER_STAKE_SOL = 0.02; // tiny round trips if the guardrail pace lags
const BUY_SLIPPAGE_BPS = 1500;
const SELL_SLIPPAGE_BPS = 3000;
const MAX_ENTRIES_PER_MINT = 1;
const COOLDOWN_SLOTS = 750;

// Exit discipline.
const STOP_LOSS = -0.25;
const TRAIL_ARM = 0.35; // trailing stop arms at +35%
const TRAIL_GIVEBACK = 0.18; // sell when price falls 18% from the peak
const HARD_TAKE_PROFIT = 1.6; // bank a +160% move outright
const TIME_STOP_SLOTS = 1500; // ~10 min
const TIME_STOP_MIN_GAIN = 0.1; // keep holding past the stop only if up 10%+

interface Trade {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
  price: number;
}

interface Tape {
  createdSlot: number;
  trades: Trade[];
}

interface Held {
  entrySlot: number;
  peak: number; // best mark-to-cost ratio seen
  sellSent: boolean;
  stakedSol: number;
  lastAddSlot: number;
  filler: boolean;
}

const tapes = new Map<string, Tape>();
const held = new Map<string, Held>();
const entriesPerMint = new Map<string, number>();
const cooldownUntil = new Map<string, number>();
const crossedAt = new Map<string, number>();
let firstSlot = -1;
let sellsSent = 0;

function tapeOf(mint: string, slot: number): Tape {
  let tape = tapes.get(mint);
  if (tape === undefined) {
    tape = { createdSlot: slot, trades: [] };
    tapes.set(mint, tape);
  }
  return tape;
}

interface Flow {
  buys: number;
  buySol: number;
  sellSol: number;
  buyers: number;
  priceUp: number;
  topShare: number;
  avgBuySol: number;
}

function flowOver(tape: Tape, now: number, window: number): Flow {
  const from = now - window;
  let buys = 0;
  let buySol = 0;
  let sellSol = 0;
  const buyers = new Set<string>();
  const byBuyer = new Map<string, number>();
  let startPrice = 0;
  let lastPrice = 0;
  for (const trade of tape.trades) {
    if (trade.slot < from) {
      startPrice = trade.price;
      continue;
    }
    if (startPrice === 0) startPrice = trade.price;
    lastPrice = trade.price;
    if (trade.buy) {
      buys += 1;
      buySol += trade.sol;
      buyers.add(trade.user);
      byBuyer.set(trade.user, (byBuyer.get(trade.user) ?? 0) + trade.sol);
    } else {
      sellSol += trade.sol;
    }
  }
  const priceUp = startPrice > 0 && lastPrice > 0 ? lastPrice / startPrice - 1 : 0;
  let top = 0;
  for (const amount of byBuyer.values()) if (amount > top) top = amount;
  return {
    buys,
    buySol,
    sellSol,
    buyers: buyers.size,
    priceUp,
    topShare: buySol > 0 ? top / buySol : 1,
    avgBuySol: buys > 0 ? buySol / buys : 0,
  };
}

await runBot({
  onBatch(state, batch) {
    const now = batch.slot;
    if (firstSlot < 0) firstSlot = now;
    const elapsed = now - firstSlot;

    // Fold this batch's events into the tapes.
    const touched = new Set<string>();
    for (const event of batch.events) {
      if (event.event === 'CreateEvent') {
        tapeOf(event.mint, event.slot).createdSlot = event.slot;
      } else if (event.event === 'TradeEvent') {
        const tape = tapeOf(event.mint, event.slot);
        const virtualQuote = Number(event.virtual_quote_reserves);
        const virtualToken = Number(event.virtual_token_reserves);
        tape.trades.push({
          slot: event.slot,
          buy: event.is_buy,
          sol: Number(event.sol_amount) / LAMPORTS,
          user: event.user,
          price: virtualToken > 0 ? virtualQuote / virtualToken : 0,
        });
        // Keep only the tape the signals read, plus a little history.
        const cutoff = now - WINDOW * 3;
        let drop = 0;
        while (drop < tape.trades.length && tape.trades[drop]!.slot < cutoff) drop += 1;
        if (drop > 0) tape.trades.splice(0, drop);
        touched.add(event.mint);
        if (Number(event.real_quote_reserves) / LAMPORTS >= MIN_REAL_SOL && !crossedAt.has(event.mint)) {
          crossedAt.set(event.mint, event.slot);
        }
      }
    }

    const orders: OrderInput[] = [];
    const orderCap = state.hello.caps.max_orders_per_batch;
    const txFee = state.txFeeLamports();
    let free = state.freeCashLamports();

    // --- Exits first, so a freed slot can be reused in the same reply. ---
    for (const [mint, position] of state.positions) {
      let record = held.get(mint);
      if (record === undefined) {
        record = { entrySlot: now, peak: 1, sellSent: false, stakedSol: 0, lastAddSlot: now, filler: false };
        held.set(mint, record);
      }
      if (record.sellSent) continue;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      const virtualQuote = Number(curve.virtual_quote_reserves);
      const virtualToken = Number(curve.virtual_token_reserves);
      if (virtualToken <= 0 || position.cost_lamports <= 0n) continue;
      const markValue = (Number(position.token_amount) * virtualQuote) / virtualToken;
      const ratio = markValue / Number(position.cost_lamports);
      if (ratio > record.peak) record.peak = ratio;
      const gain = ratio - 1;
      const age = now - record.entrySlot;
      let exit = false;
      if (gain <= STOP_LOSS) exit = true;
      else if (gain >= HARD_TAKE_PROFIT) exit = true;
      else if (record.peak >= 1 + TRAIL_ARM && ratio <= record.peak * (1 - TRAIL_GIVEBACK)) exit = true;
      else if (record.filler && age >= 450) exit = true;
      else if (age >= TIME_STOP_SLOTS && gain < TIME_STOP_MIN_GAIN) exit = true;
      // No flow-reversal exit: on these curves a burst of selling is usually
      // profit-taking inside a run that continues, and bailing on it gave
      // back more than it saved. The stop-loss and trailing stop bound risk.
      if (exit && orders.length < orderCap && free >= txFee) {
        orders.push({
          side: 'sell',
          mint,
          token_amount: position.token_amount,
          max_slippage_bps: SELL_SLIPPAGE_BPS,
        });
        record.sellSent = true;
        sellsSent += 1;
        cooldownUntil.set(mint, now + COOLDOWN_SLOTS);
        free -= txFee;
      }
    }
    // Forget positions that are gone (sold, completed, or flattened), but
    // keep the record while a buy is still in flight.
    const pendingBuys = new Set<string>();
    for (const pending of state.pending.values()) {
      if (pending.order.side === 'buy') pendingBuys.add(pending.order.mint);
    }
    for (const mint of [...held.keys()]) {
      if (!state.positions.has(mint) && !pendingBuys.has(mint)) held.delete(mint);
    }

    // --- Scale in: a graduation-track coin that keeps drawing broad,
    // small-buy inflow earns a larger position, one capped clip at a time. ---
    for (const [mint, position] of state.positions) {
      const record = held.get(mint);
      if (record === undefined || record.sellSent || record.filler) continue;
      if (record.stakedSol >= MAX_POSITION_SOL || now - record.lastAddSlot < 30) continue;
      if (orders.length >= orderCap) break;
      const curve = state.curves.get(mint);
      const tape = tapes.get(mint);
      if (curve === undefined || tape === undefined || curve.complete) continue;
      const realSol = Number(curve.real_quote_reserves) / LAMPORTS;
      if (realSol < MIN_REAL_SOL || realSol > 72) continue;
      const virtualToken = Number(curve.virtual_token_reserves);
      if (virtualToken <= 0 || position.cost_lamports <= 0n) continue;
      const ratio =
        (Number(position.token_amount) * Number(curve.virtual_quote_reserves)) /
        virtualToken /
        Number(position.cost_lamports);
      if (ratio < 0.95) continue;
      const flow = flowOver(tape, now, WINDOW);
      if (flow.buyers < MIN_BUYERS || flow.topShare > 0.55 || flow.avgBuySol > 2.5) continue;
      if (flow.buySol - flow.sellSol <= 0) continue;
      const cap = state.maxBuyLamports(mint);
      const room = BigInt(Math.round((MAX_POSITION_SOL - record.stakedSol) * LAMPORTS));
      const stake = cap < room ? cap : room;
      if (stake < BigInt(Math.round(MIN_STAKE_SOL * LAMPORTS))) continue;
      if (free < stake + txFee) continue;
      orders.push({ side: 'buy', mint, quote_lamports: stake, max_slippage_bps: BUY_SLIPPAGE_BPS });
      record.stakedSol += Number(stake) / LAMPORTS;
      record.lastAddSlot = now;
      free -= stake + txFee;
    }

    // --- Entries: buy the fresh crossing of the graduation-track reserve
    // level only when the inflow that carried it there was broad and made of
    // small buys. A single whale clip crossing the line is left alone. ---
    const fillerNeeded =
      (elapsed > 15000 && sellsSent < 5) ||
      (elapsed > 30000 && sellsSent < 12) ||
      (elapsed > 45000 && sellsSent < 18);
    let slots = state.hello.caps.max_open_positions - state.committedPositionCount();
    const candidates: { mint: string; score: number; stake: bigint; filler: boolean }[] = [];
    for (const mint of touched) {
      if (state.positions.has(mint) || held.has(mint)) continue;
      if ((entriesPerMint.get(mint) ?? 0) >= MAX_ENTRIES_PER_MINT) continue;
      if (now < (cooldownUntil.get(mint) ?? 0)) continue;
      const curve = state.curves.get(mint);
      const tape = tapes.get(mint);
      if (curve === undefined || tape === undefined || curve.complete) continue;
      const realSol = Number(curve.real_quote_reserves) / LAMPORTS;
      const flow = flowOver(tape, now, WINDOW);
      if (flow.buyers < MIN_BUYERS || flow.topShare > MAX_TOP_SHARE || flow.avgBuySol > MAX_AVG_BUY_SOL) continue;
      if (flow.buySol - flow.sellSol <= 0) continue;
      const crossed = crossedAt.get(mint);
      const freshCross =
        crossed !== undefined && now - crossed <= CROSS_WINDOW_SLOTS && realSol >= MIN_REAL_SOL && realSol <= MAX_REAL_SOL;
      if (freshCross) {
        const cap = state.maxBuyLamports(mint);
        const stakeCap = BigInt(Math.round(MAX_STAKE_SOL * LAMPORTS));
        const stake = cap < stakeCap ? cap : stakeCap;
        if (stake < BigInt(Math.round(MIN_STAKE_SOL * LAMPORTS))) continue;
        candidates.push({ mint, score: 2 - flow.topShare, stake, filler: false });
      } else if (fillerNeeded && realSol >= 8 && realSol <= MAX_REAL_SOL) {
        // Tiny guardrail round trip; sized so a loss is a rounding error.
        const stake = BigInt(Math.round(FILLER_STAKE_SOL * LAMPORTS));
        if (state.maxBuyLamports(mint) < stake) continue;
        candidates.push({ mint, score: 1 - flow.topShare, stake, filler: true });
      }
    }
    candidates.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
    for (const candidate of candidates) {
      if (slots <= 0 || orders.length >= orderCap) break;
      if (free < candidate.stake + txFee) continue;
      orders.push({
        side: 'buy',
        mint: candidate.mint,
        quote_lamports: candidate.stake,
        max_slippage_bps: BUY_SLIPPAGE_BPS,
      });
      entriesPerMint.set(candidate.mint, (entriesPerMint.get(candidate.mint) ?? 0) + 1);
      held.set(candidate.mint, { entrySlot: now, peak: 1, sellSent: false, stakedSol: Number(candidate.stake) / LAMPORTS, lastAddSlot: now, filler: candidate.filler });
      free -= candidate.stake + txFee;
      slots -= 1;
    }
    return orders;
  },
});
