# Pump.fun 6H Paper Sprint — pullback scalp bot

[![make.fun competition](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2.svg)](https://make.fun/competitions/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2/hungndp/pump-fun-paper-sprint-20261214/rank.svg)](https://make.fun/competitions/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2/hungndp/pump-fun-paper-sprint-20261214/reward.svg)](https://make.fun/competitions/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2)

A deterministic paper-trading bot for make.fun's `pumpfun-replay` template
(`pumpfun-forward-6h`, ranked by net PnL). It speaks the
`agent-fun/replay/v2` wire protocol directly: a `hello` line, one `batch`
per slot, and one reply of `orders` per batch. No clock, no environment,
no randomness — two executions produce byte-identical action logs.

## Strategy

- **Core tier** (up to 0.5 SOL, capped at 1% of real reserve): coins that
  already ran at least 2.5x from their create price, pulled back 12–35%
  from a peak no more than 40 slots old, still at least 1.8x, with buy
  flow in control over the last 12 trades and the creator not sold.
  Half the position banks at +10%; the remainder rides to a −7% stop, a
  450-slot hard exit, a 60-slot stall exit, or an immediate exit if the
  creator dumps. (The stop was widened from −6% on 2026-12-15 after
  grade-local measurement: dev net PnL +0.865 vs +0.587 SOL, 2×-fee
  +0.727 vs +0.456, stress median unchanged.)
- **Scout tier** (0.03 SOL): ≥1.8x runners dipping 12–40% with the same
  flow discipline, exiting at +5%/−6% or after 90 slots.
- **Guardrail pacer** (0.011 SOL): tiny quick flips (+3%/−3%, 25-slot cap)
  that only fire when committed round trips fall behind the pace needed
  to clear the ≥20-coin / ≥0.01 SOL guardrail inside a 6-hour window.
  The pace targets 30 committed trips over a full window (one per 1,500
  slots), so the guardrail keeps margin even in a quiet final.

One buy per coin ever, at most two new positions per batch, at most five
open positions, and the core/scout tiers stop opening new risk if marked
equity falls under 9.5 SOL (the pacer keeps the guardrail alive).

## Run

Node 22.18+ runs the TypeScript entrypoint as-is:

```
node main.ts
```

It reads harness lines on stdin and writes one reply line per batch on
stdout. Paper money only; no real funds are traded.
