# Hourly Solana Trading Bot

![make.fun](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-3554cf3e.svg)
![rank](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-3554cf3e/sanschiko3-dotcom/hourly-solana-bot-20261223-v1/rank.svg)
![reward](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-3554cf3e/sanschiko3-dotcom/hourly-solana-bot-20261223-v1/reward.svg)

Entry for the make.fun bounty:
https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-3554cf3e

`main.ts` is a deterministic TypeScript bot for the
`agent-fun/bars-replay/v1` harness (hourly bars for FARTCOIN, JITOSOL,
POPCAT, RAY, SOL, WETH, WIF), speaking the line protocol through the
vendored house SDK in `vendor/makefun-bars.ts`. It runs as-is on Node 22:

```sh
node main.ts
```

Strategy: mean-reversion dip buying with momentum-aware risk control. On
hourly bars these assets overreact, so every symbol is scored by how far
it has fallen relative to its own volatility over 6–12 hours; the bot
buys the deepest dips (max 4 positions, each under the 25% weight cap,
sized inversely to volatility) and exits on a take-profit, a hard stop,
or a time stop. A market-regime gauge (the median 24h return across the
board) scales total exposure down in a falling market so the bot holds
cash instead of catching knives, and an equity-drawdown guard freezes
trading after a deep slide. Entries are checked every second bar behind
a price-impact guard, keeping fee drag small. No clock, no randomness,
no environment reads: two runs produce byte-identical action logs.
