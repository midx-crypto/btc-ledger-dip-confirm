// Dip-confirm BTC Ledger bot (agent-fun/btc-ledger/v1).
//
// Strategy (see STRATEGY.md): stay in BTC while the market is flat; buy all-in
// only after an asset has dipped >=1% from its trailing 24-candle high AND the
// latest candle closed up (the bounce has started). Exit at +4% take-profit,
// on a 1.2% trailing pullback from the peak while in profit, or on a -3% stop.
// An equity guard sells the triggering position and freezes trading for 12 steps
// if total holdings fall more than 3% below their peak.
//
// The protocol (agent-fun/btc-ledger/v1), one JSON object per line each way:
//   - In: one closed 15-minute candle per line, quoted in BTC:
//       {"asset":"ETH","t":<close, ms since the epoch>,"open":"...","high":"...","low":"...","close":"...","volume":"0"}
//     Prices are decimal integer strings in pBTC (10^-12 BTC) per whole unit.
//     Each 15-minute step sends one line per asset in the order ETH, SOL, RAY.
//   - Out: exactly one decision per input line, for that line's asset:
//       {"action":"hold"}  |  {"action":"buy","pct":N}  |  {"action":"sell","pct":N}
//     N a whole number 20 to 100. Any other answer counts as a hold.
//   - Read lines until end of input, then exit. Deterministic: no randomness,
//     no clock, no network; the same candles always give the same decisions.
//
// What it keeps of the rules, as far as its own decisions need:
//   - An order decided on an asset's line fills at the open of that asset's next
//     candle (t + 15 minutes). When the asset's next line closes at exactly
//     t + 15 minutes the order filled; when the next line is later (the asset had
//     no candle at the next step) the order was rejected and nothing changed.
//     An order on the last step never fills.
//   - It tracks the BTC balance, each position and each pending order exactly
//     like the replay does, so it always knows its total holdings E (BTC plus
//     every position at its latest close, no fee). A buy of 100% spends E, so it
//     is only issued when no other buy is still waiting to fill: a waiting buy's
//     fill consumes the BTC first.
//   - Prices are compared as integers (BigInt) where exactness matters; the
//     signal math uses log prices (floats) only for thresholds, never for money.
//
// Laid out like an entrant's repository: the grader runs `node /bot/main.ts`
// with this directory mounted at /bot. One file, no import, erasable TypeScript
// (node 22 runs it as it is). Lines are split on "\n" alone, never on a lone
// "\r"; every line read is answered, an empty one or one it cannot read with a hold.

const STEP_MS = 15 * 60_000;
const START_PBTC = 10n ** 12n;
const QTY_PER_UNIT = 10n ** 12n;
const AFTER_FEE_NUM = 9970n; // a trade keeps 9970 of every 10000 (0.3% fee)
const BPS_DEN = 10_000n;
const HOLD = '{"action":"hold"}\n';

// --- Strategy parameters (fitted on the kit's practice window, grade-local) ---
const WIN = 24; // trailing window (candles) for the dip high
const DIP = 0.01; // buy only >=1% below the trailing high
const TAKE_PROFIT = 0.04; // sell at +4% from entry
const TRAIL = 0.012; // sell on a 1.2% pullback from the peak, while in profit
const STOP = 0.03; // sell at -3% from entry
const GUARD = 0.03; // equity guard: 3% below peak
const COOLDOWN = 12; // steps to freeze trading after the guard fires
const LAST_ENTRY_STEP = 284; // no new entries in the last 4 steps

interface Pending {
  side: 'buy' | 'sell';
  /** A buy's spend (pBTC), or a sell's quantity (10^-12 units). */
  amount: bigint;
  /** The t of the line the order was decided on. */
  t: number;
}

interface AssetState {
  closes: number[]; // log closes, one per line seen for this asset
  qty: bigint;
  latest: bigint; // latest close, pBTC per unit (0n until the first line)
  entry: number; // log price at entry (average, single leg)
  peak: number; // log peak since entry
  pending: Pending | null;
}

const assets = new Map<string, AssetState>();
let btc = START_PBTC;
let firstT: number | null = null;
let peakE = START_PBTC;
let guardUntil = -1;

function assetState(a: string): AssetState {
  let s = assets.get(a);
  if (s === undefined) {
    s = { closes: [], qty: 0n, latest: 0n, entry: 0, peak: -Infinity, pending: null };
    assets.set(a, s);
  }
  return s;
}

/** Total holdings E: the BTC balance plus every position at its latest close, no fee. */
function equity(): bigint {
  let e = btc;
  for (const s of assets.values()) {
    if (s.qty > 0n && s.latest > 0n) e += (s.qty * s.latest) / QTY_PER_UNIT;
  }
  return e;
}

/** Spend of buys still waiting to fill (their BTC is still BTC, but already spoken for). */
function waitingBuys(): bigint {
  let sum = 0n;
  for (const s of assets.values()) if (s.pending !== null && s.pending.side === 'buy') sum += s.pending.amount;
  return sum;
}

/**
 * Apply the fill of `s`'s pending order at this line's open, or drop it when the
 * fill step has passed without a line for the asset (no_candle / after_end).
 * Returns true when the order filled.
 */
function settlePending(s: AssetState, t: number, open: bigint): boolean {
  const p = s.pending;
  if (p === null) return false;
  if (p.t + STEP_MS > t) return false; // not due yet (cannot happen: lines arrive in order)
  s.pending = null;
  if (p.t + STEP_MS < t) return false; // the asset had no candle at the fill step: rejected
  if (p.side === 'buy') {
    const afterFee = (p.amount * AFTER_FEE_NUM) / BPS_DEN;
    const q = (afterFee * QTY_PER_UNIT) / open;
    if (q === 0n) return false; // zero_qty: rejected, takes no BTC
    btc -= p.amount;
    s.qty += q;
    return true;
  }
  const gross = (p.amount * open) / QTY_PER_UNIT;
  btc += (gross * AFTER_FEE_NUM) / BPS_DEN;
  s.qty -= p.amount;
  return true;
}

/** Drop pending orders whose fill step has fully passed (their asset had no candle then). */
function expirePending(t: number): void {
  for (const s of assets.values()) {
    if (s.pending !== null && s.pending.t + STEP_MS < t) s.pending = null;
  }
}

/**
 * Every line of stdin, split on "\n" alone and decoded as UTF-8: a "\r" stays inside
 * its line (the replay never sends one), an empty line is a line, and a last line
 * with no newline is yielded too. Each is answered before the next is read on.
 */
async function* stdinLines(): AsyncGenerator<string> {
  let rest: Buffer = Buffer.alloc(0);
  for await (const chunk of process.stdin as AsyncIterable<Buffer>) {
    rest = rest.length === 0 ? chunk : Buffer.concat([rest, chunk]);
    for (let nl = rest.indexOf(0x0a); nl !== -1; nl = rest.indexOf(0x0a)) {
      yield rest.subarray(0, nl).toString('utf8');
      rest = rest.subarray(nl + 1);
    }
  }
  if (rest.length > 0) yield rest.toString('utf8');
}

function log1p(x: number): number {
  return Math.log(1 + x);
}

/**
 * The decision for one candle line. A line it cannot read (not JSON, a price that
 * is not a U64 decimal of at most 20 digits) is answered hold, so it stays in
 * lockstep whatever comes.
 */
function decide(line: string): object {
  let c: { asset?: unknown; t?: unknown; open?: unknown; close?: unknown };
  try {
    c = JSON.parse(line);
  } catch {
    return { action: 'hold' };
  }
  if (c === null || typeof c !== 'object') return { action: 'hold' };
  const { asset, t, open, close } = c;
  if (
    typeof asset !== 'string' ||
    !Number.isSafeInteger(t) ||
    typeof open !== 'string' ||
    typeof close !== 'string' ||
    !/^[0-9]{1,20}$/.test(open) ||
    !/^[0-9]{1,20}$/.test(close)
  ) {
    return { action: 'hold' };
  }
  const a = asset as string;
  const tt = t as number;
  const o = BigInt(open as string);
  const k = BigInt(close as string);
  if (o <= 0n || k <= 0n) return { action: 'hold' };
  if (firstT === null) firstT = tt;
  const step = Math.round((tt - firstT) / STEP_MS);

  const s = assetState(a);
  expirePending(tt);
  settlePending(s, tt, o);
  s.latest = k;
  const lp = Math.log(Number(k));
  const lo = Math.log(Number(o));
  s.closes.push(lp);
  if (s.qty === 0n) {
    s.peak = -Infinity;
  } else if (s.peak === -Infinity) {
    // A position appeared (a buy filled): this line's close is its entry mark.
    s.entry = lp;
    s.peak = lp;
  }

  const E = equity();
  if (E > peakE) peakE = E;
  const dd = Number(peakE - E) / Number(peakE);
  if (guardUntil < 0 && dd > GUARD) {
    guardUntil = step + COOLDOWN;
    if (s.qty > 0n) {
      const want = E; // pct is 100
      const q = (want * QTY_PER_UNIT) / k;
      s.pending = { side: 'sell', amount: q >= s.qty ? s.qty : q, t: tt };
      return { action: 'sell', pct: 100 };
    }
    return { action: 'hold' };
  }
  if (step < guardUntil) return { action: 'hold' };
  if (guardUntil >= 0 && step >= guardUntil) guardUntil = -1;

  // --- exits for a held position ---
  if (s.qty > 0n) {
    if (lp > s.peak) s.peak = lp;
    const gain = lp - s.entry;
    const fromPeak = s.peak - lp;
    // The sell amount is exactly the replay's: floor(E x 100 / 100) worth at the
    // latest close, or the whole position when that is as much or more. The
    // double flooring can leave a dust remainder, which the next line sells.
    const sellAmount = (): bigint => {
      const want = E; // pct is 100
      const q = (want * QTY_PER_UNIT) / k;
      return q >= s.qty ? s.qty : q;
    };
    if (gain >= log1p(TAKE_PROFIT)) {
      s.pending = { side: 'sell', amount: sellAmount(), t: tt };
      return { action: 'sell', pct: 100 };
    }
    if (gain > 0 && fromPeak >= log1p(TRAIL)) {
      s.pending = { side: 'sell', amount: sellAmount(), t: tt };
      return { action: 'sell', pct: 100 };
    }
    if (gain <= -log1p(STOP)) {
      s.pending = { side: 'sell', amount: sellAmount(), t: tt };
      return { action: 'sell', pct: 100 };
    }
    return { action: 'hold' };
  }

  // --- entries: all-in, only on a confirmed dip ---
  if (step >= LAST_ENTRY_STEP) return { action: 'hold' };
  if (s.closes.length < WIN + 2) return { action: 'hold' };
  let hi = -Infinity;
  for (let i = s.closes.length - 1 - WIN; i < s.closes.length; i++) {
    if (s.closes[i] > hi) hi = s.closes[i];
  }
  if (hi - lp < log1p(DIP)) return { action: 'hold' };
  if (lp < lo) return { action: 'hold' }; // the candle must have closed up: the bounce started
  // A buy spends all of E, so it is only issued when no other buy is waiting to
  // fill (its fill consumes the BTC first) and the spend fits the BTC balance.
  if (waitingBuys() > 0n) return { action: 'hold' };
  if (E > btc - waitingBuys()) return { action: 'hold' };
  s.pending = { side: 'buy', amount: E, t: tt };
  return { action: 'buy', pct: 100 };
}

async function main(): Promise<void> {
  for await (const line of stdinLines()) {
    // Wait for the pipe to take the answer before reading on: one line out per line in, in lockstep.
    if (!process.stdout.write(`${JSON.stringify(decide(line))}\n`)) {
      await new Promise<void>((resolve) => process.stdout.once('drain', resolve));
    }
  }
}

main().catch(() => {
  process.exitCode = 1;
});
