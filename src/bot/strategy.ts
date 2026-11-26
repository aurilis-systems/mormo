// Entry and exit signals for the bot, kept apart from the engine so another strategy can be
// dropped in. The engine owns money and risk (sizing, stop-loss, take-profit, limits); a
// strategy only looks at closed candles and says buy, sell or hold.

export interface Candle {
  /** Open time, ms. */
  t: number;
  open: number;
  high: number;
  low: number;
  close: number;
}

export type Signal = "buy" | "sell" | "hold";

export interface Strategy {
  name: string;
  /** Candles needed before it says anything. */
  warmup: number;
  stopLoss: number;
  takeProfit: number;
  /** Closed candles, oldest first; `long` is whether a position is open. */
  signal(candles: Candle[], long: boolean): Signal;
}

export function ema(values: number[], period: number): number[] {
  const k = 2 / (period + 1);
  const out: number[] = [];
  values.forEach((v, i) => out.push(i === 0 ? v : v * k + out[i - 1]! * (1 - k)));
  return out;
}

/** Wilder's RSI; NaN until there are `period` changes. */
export function rsi(values: number[], period = 14): number[] {
  const out: number[] = Array(values.length).fill(NaN);
  let gain = 0, loss = 0;
  for (let i = 1; i < values.length; i++) {
    const d = values[i]! - values[i - 1]!;
    const g = Math.max(d, 0), l = Math.max(-d, 0);
    if (i <= period) {
      gain += g / period;
      loss += l / period;
    } else {
      gain = (gain * (period - 1) + g) / period;
      loss = (loss * (period - 1) + l) / period;
    }
    if (i >= period) out[i] = loss === 0 ? 100 : 100 - 100 / (1 + gain / loss);
  }
  return out;
}

/**
 * EMA 9/21 cross with an RSI(14) filter: buy when the fast EMA crosses above the slow one and
 * RSI isn't already overbought (< 70); sell when it crosses back below. Stops are the engine's.
 */
export const emaRsi: Strategy = {
  name: "ema9/21+rsi14",
  warmup: 60,
  stopLoss: 0.02,
  takeProfit: 0.04,
  signal(candles, long) {
    if (candles.length < this.warmup) return "hold";
    const closes = candles.map((c) => c.close);
    const fast = ema(closes, 9), slow = ema(closes, 21), r = rsi(closes, 14);
    const n = closes.length - 1;
    const crossUp = fast[n - 1]! <= slow[n - 1]! && fast[n]! > slow[n]!;
    const crossDown = fast[n - 1]! >= slow[n - 1]! && fast[n]! < slow[n]!;
    if (!long && crossUp && r[n]! < 70) return "buy";
    if (long && crossDown) return "sell";
    return "hold";
  },
};

export const STRATEGIES: Record<string, Strategy> = { [emaRsi.name]: emaRsi };
