// Hourly Solana trading bot (agent-fun/bars-replay/v1).
//
// Strategy: mean-reversion dip buying with momentum-aware risk control.
// On hourly bars these assets overreact: a name that has fallen far
// relative to its own volatility over 6-12 hours tends to snap back
// toward its path. The bot scores every symbol by that oversold stretch
// (volatility-normalised), buys the deepest dips (max 4 positions, each
// under the 25% weight cap, sized inversely to volatility), and exits on
// a take-profit, a hard stop, or a time stop. A market-regime gauge (the
// median 24h return across the board) scales total exposure down in a
// falling market so the bot holds cash instead of catching knives, and
// an equity-drawdown guard freezes trading after a deep slide. Entries
// are checked every second bar and orders respect a price-impact guard,
// keeping fee drag (10 bps + slippage + impact) small. If the window
// stays too quiet to reach the minimum trade count, the entry threshold
// eases late in the run. Fully deterministic: no clock, no randomness,
// no environment reads; decisions depend only on the bars received.

import { runBars, type Batch, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

const MAX_POSITIONS = 4;
const WEIGHT_CAP = 0.24;        // stay under the 25% harness cap
const ENTRY_Z = 0.55;           // oversold stretch needed to buy a dip
const TAKE_PROFIT = 0.045;
const STOP_LOSS = -0.07;
const TIME_STOP_BARS = 30;
const COOLDOWN_BARS = 4;
const DD_SOFT = 0.09;           // cap exposure past this drawdown
const DD_HARD = 0.14;           // go flat and freeze past this one
const FREEZE_BARS = 8;
const MIN_ORDER_USDC = 25;
const MAX_IMPACT_BPS = 50n;

const closes = new Map<string, number[]>();
const entrySeq = new Map<string, number>();
const cooldownUntil = new Map<string, number>();
let equityPeak = 0;
let freezeUntil = -1;
let ordersSent = 0;

function volatility(cs: number[]): number {
  const rets: number[] = [];
  for (let i = Math.max(1, cs.length - 24); i < cs.length; i++) {
    rets.push(Math.log(cs[i]! / cs[i - 1]!));
  }
  if (rets.length < 3) return 0.01;
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  const variance = rets.reduce((a, b) => a + (b - mean) ** 2, 0) / rets.length;
  return Math.max(0.002, Math.sqrt(variance));
}

function ret(cs: number[], hours: number): number | null {
  if (cs.length <= hours) return null;
  return Math.log(cs[cs.length - 1]! / cs[cs.length - 1 - hours]!);
}

/** Oversold stretch: positive when the symbol fell far vs its volatility. */
function oversoldZ(cs: number[], vol: number): number | null {
  const r12 = ret(cs, 12);
  if (r12 === null) return null;
  const r6 = ret(cs, 6) ?? 0;
  return -(0.65 * (r12 / (vol * Math.sqrt(12))) + 0.35 * (r6 / (vol * Math.sqrt(6))));
}

await runBars({
  onBatch(state: BarsState, batch: Batch): OrderInput[] {
    for (const bar of batch.bars) {
      const cs = closes.get(bar.symbol) ?? [];
      cs.push(Number(BigInt(bar.c)));
      if (cs.length > 200) cs.shift();
      closes.set(bar.symbol, cs);
    }
    if (state.warmingUp) return [];

    const equity = Number(state.equity) / 1e6; // USDC
    const cash = Number(state.cash) / 1e6;
    if (equity <= 0) return [];
    equityPeak = Math.max(equityPeak, equity);
    const drawdown = equityPeak > 0 ? 1 - equity / equityPeak : 0;
    const symbols = [...state.symbols.keys()];
    const orders: OrderInput[] = [];
    const sold = new Set<string>();
    const valueOf = (symbol: string): number => {
      const pos = state.positions.get(symbol);
      return pos ? Number(state.value(symbol, pos.qty)) / 1e6 : 0;
    };

    // ---- exits every bar: take-profit, stop-loss, time stop, freeze
    if (drawdown >= DD_HARD && state.seq > freezeUntil) {
      freezeUntil = state.seq + FREEZE_BARS;
    }
    const frozen = state.seq <= freezeUntil;
    for (const symbol of symbols) {
      const pos = state.positions.get(symbol);
      if (!pos || pos.qty <= 0n) continue;
      const cost = Number(pos.cost) / 1e6;
      const pnl = cost > 0 ? valueOf(symbol) / cost - 1 : 0;
      const held = state.seq - (entrySeq.get(symbol) ?? state.seq);
      if (frozen || pnl <= STOP_LOSS || pnl >= TAKE_PROFIT || held >= TIME_STOP_BARS) {
        orders.push({
          side: 'sell',
          symbol,
          qty: pos.qty,
          max_slippage_bps: frozen || pnl <= STOP_LOSS ? 600 : 300,
        });
        sold.add(symbol);
        cooldownUntil.set(symbol, state.seq + COOLDOWN_BARS);
        entrySeq.delete(symbol);
      }
    }
    if (frozen) {
      ordersSent += orders.length;
      return orders;
    }
    // Entries every second bar: hourly dips do not need tick-level chasing,
    // and halving decision points halves churn.
    if (state.seq % 2 !== 0) {
      ordersSent += orders.length;
      return orders;
    }

    // ---- market regime: median trailing return across the board
    const trailing: number[] = [];
    for (const symbol of symbols) {
      const cs = closes.get(symbol) ?? [];
      const r = ret(cs, 24) ?? ret(cs, 12);
      if (r !== null) trailing.push(r);
    }
    trailing.sort((a, b) => a - b);
    const medianRet = trailing.length ? trailing[Math.floor(trailing.length / 2)]! : 0;
    let totalCap = medianRet > -0.02 ? 0.92 : medianRet > -0.05 ? 0.55 : 0.3;
    if (drawdown >= DD_SOFT) totalCap = Math.min(totalCap, 0.45);

    // ---- dip candidates, deepest oversold first
    const candidates: Array<{ symbol: string; z: number; vol: number }> = [];
    for (const symbol of symbols) {
      const cs = closes.get(symbol) ?? [];
      const vol = volatility(cs);
      const z = oversoldZ(cs, vol);
      if (z !== null) candidates.push({ symbol, z, vol });
    }
    candidates.sort((a, b) => b.z - a.z || (a.symbol < b.symbol ? -1 : 1));

    const held = symbols.filter(
      (s) => (state.positions.get(s)?.qty ?? 0n) > 0n && !sold.has(s),
    );
    const heldValue = held.reduce((acc, s) => acc + valueOf(s), 0);
    let budget = Math.max(0, totalCap * equity - heldValue);
    let slots = MAX_POSITIONS - held.length;
    let cashLeft = cash;

    // Quiet-window fallback: ease the entry bar late so the minimum
    // trade count stays reachable even if no deep dip ever prints.
    const tradedBars = state.seq - state.warmupBars;
    let entryZ = ENTRY_Z;
    if (tradedBars > 56 && ordersSent < 6) entryZ = 0.1;
    else if (tradedBars > 40 && ordersSent < 6) entryZ = 0.3;

    for (const cand of candidates) {
      if (slots <= 0 || budget <= MIN_ORDER_USDC) break;
      if (cand.z < entryZ) break;
      if (held.includes(cand.symbol) || sold.has(cand.symbol)) continue;
      if (state.seq <= (cooldownUntil.get(cand.symbol) ?? -1)) continue;
      // Volatility sizing: calmer names get more, wild names less.
      let notional = Math.min(
        WEIGHT_CAP * equity,
        budget / Math.max(1, slots),
        (0.16 * equity) / Math.max(0.6, cand.vol / 0.01),
        cashLeft * 0.98,
        Number(state.weightRoom(cand.symbol)) / 1e6,
      );
      // Keep price impact small: shrink until the modelled impact is tame.
      for (let i = 0; i < 3 && notional > MIN_ORDER_USDC; i++) {
        const impact = state.impactBps(cand.symbol, BigInt(Math.floor(notional * 1e6)));
        if (impact === null || impact <= MAX_IMPACT_BPS) break;
        notional /= 2;
      }
      if (notional <= MIN_ORDER_USDC) continue;
      orders.push({
        side: 'buy',
        symbol: cand.symbol,
        notional_quote_units: BigInt(Math.floor(notional * 1e6)),
        max_slippage_bps: 300,
      });
      cashLeft -= notional;
      budget -= notional;
      slots--;
      entrySeq.set(cand.symbol, state.seq);
    }

    ordersSent += orders.length;
    return orders.slice(0, state.hello.caps.max_orders_per_bar);
  },
});
