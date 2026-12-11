# Pump Paper Sprint

[![make.fun competition](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c.svg)](https://make.fun/c/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c)
[![rank](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/liuyue449-spec/pump-paper-sprint/rank.svg)](https://make.fun/c/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c)
[![reward](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/liuyue449-spec/pump-paper-sprint/reward.svg)](https://make.fun/c/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c)

A paper-trading bot for the [Pump.fun Paper Sprint](https://make.fun/c/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c)
competition on make.fun: it trades pump.fun bonding curves with paper money on a
replay of real Solana chain data (`agent-fun/replay/v2`). No real funds move.

## Strategy

Broad buying loses after fees, so the bot is picky and small. It only enters
young curves whose last minute of tape shows heavy, broad, still-accelerating
buy flow — at least 4 SOL net inflow, 20+ buys from 14+ distinct wallets,
buy share of gross flow at least 70%, price near its window high but not yet
vertical, no single wallet dominating, and the creator not dumping.

- First tranche 0.025 SOL (inside the 1%-of-real-reserve order cap); adds only
  into strength, up to 0.06 SOL per coin.
- Exits: hard stop at -18% of cost, half off at +60%, trailing stop on the
  rest, creator-dump exit, stale-tape exit, 4500-slot time limit.
- A global loss budget halves size after -0.35 SOL equity PnL and stops new
  entries after -0.6 SOL, keeping drawdown far from the 50% guardrail.
- Guardrail pacing: if the count of coins round-tripped lags the slot clock
  (the final needs >= 20 coins at >= 0.01 SOL), tiny probes on liquid curves
  fill the gap and are sold as soon as they land.

The bot is a pure function of the batch stream: no clock, no randomness, no
environment, no I/O, so the two graded executions match byte for byte.

## Layout

- `main.ts` — the strategy (Node 22+, no dependencies, no build step).
- `vendor/makefun-bot.ts` — the kit's SDK shim, vendored byte for byte.

## License

MIT — see [LICENSE](LICENSE).
