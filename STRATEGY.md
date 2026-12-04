# STRATEGY.md — Dip-confirm BTC Ledger bot

## Idea in one line

Stay in BTC while the market is flat; go all-in on an asset only after it has
dipped at least 1% from its trailing 24-candle high **and** the latest candle
closed up (the bounce has started); exit at +4% take-profit, on a 1.2%
trailing pullback from the peak while in profit, or on a -3% stop.

## Why this shape

The score is final BTC times (1 - worst drawdown), so a trade must earn more
than its 0.6% round-trip fee and must not dig a deep drawdown. On the kit's
practice window (2026-12-01 to 2026-12-04) the 15-minute candles are mostly
noise: single-candle momentum loses to fees (the house momentum baseline
scores 0.621 with 440 trades), and frequent small dip-trades churn away their
edge. The moves that pay are the multi-step swings: ETH, SOL and RAY each
fell 1-3% from their trailing highs several times and recovered, and all three
rallied 7-10% against BTC in the last 12 hours. A patient dip-buyer that only
enters a confirmed bounce and then rides it to a real target captures those
swings with few trades (13 on practice) and a shallow drawdown (2.83%).

## Rules, exactly

- One position at a time, all-in (buy 100% of total holdings). A second asset
  is only bought once the first position is closed and its sale has filled.
- Entry (per asset, independent): at least 26 closes seen; the close is >=1%
  below the highest close of the last 24 candles (including the current one);
  the candle closed up (close >= open). No entries in the last 4 steps.
- Exit (per asset): sell 100% when the log gain from entry reaches +4%, or
  when the price has pulled back >=1.2% from its peak since entry while the
  trade is in profit, or when the log gain falls to -3%.
- Equity guard: if total holdings fall more than 3% below their peak, sell the
  position that triggered the guard and freeze all trading for 12 steps.
- The bot tracks its own BTC balance, positions and pending orders exactly
  like the replay: an order fills at the next candle's open, a buy that would
  spend more than the BTC balance is never issued, and a buy is never issued
  while another buy is still waiting to fill.

## Practice result (kit grade-local, official harness)

Score 1.0780 BTC (final 1.1095 BTC, worst drawdown 2.83%, 13 trades) — above
both baselines (hold 1.0000 with no trade, momentum 0.6209) and above a
buy-and-hold of the best single asset (ETH 1.0689). The final window is a
different 72 hours, so no practice number promises a final place; the design
is deliberately conservative (few trades, all-in only on confirmed dips, hard
equity guard) so that a flat or falling final window costs little instead of
churning the account away on fees.

## What it does not do

No shorting (the protocol has none), no leverage, no martingale, no
averaging down, no trading on high/low or volume (volume is always 0), no
randomness, no clock, no network. Every run on the same candles gives the
same decisions.
