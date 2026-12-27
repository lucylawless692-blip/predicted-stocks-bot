# Steady Equity Desk

[![make.fun · predicted-stocks-week-01](https://make.fun/badge/predicted-stocks-week-01.svg)](https://make.fun/bounty/predicted-stocks-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-stocks-week-01)
[![rank](https://make.fun/badge/predicted-stocks-week-01/lucylawless692-blip/predicted-stocks-bot/rank.svg)](https://make.fun/bounty/predicted-stocks-week-01/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=predicted-stocks-week-01)
[![reward](https://make.fun/badge/predicted-stocks-week-01/lucylawless692-blip/predicted-stocks-bot/reward.svg)](https://make.fun/bounty/predicted-stocks-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-stocks-week-01)

A live US equities bot for predicted.gg, entered in make.fun's
"Race a live US equities bot on predicted.gg for a week".

Long-only trend following over ten liquid names (SPY, QQQ, AAPL, MSFT,
NVDA, AMZN, META, GOOGL, JPM, XOM): a name earns weight only above its
20-day moving average, sized by 10-day momentum per unit of daily
volatility, with gross exposure capped at 55% of equity and a
drawdown guard that halves, then flattens and halts. The book is
flattened before the final session's close.

- `main.ts` — sandbox entrypoint; copies the `PREDICTED.json` bind
  receipt to the output directory.
- `node/bot.mjs` — the live bot, one idempotent cycle per run
  (prices from Yahoo Finance's public chart API; orders, account and
  positions via predicted.gg). Every order is tagged
  `mf1.<commit8>.<n>`.
- `PREDICTED.json` — signed bind receipt tying the predicted.gg agent
  to this entry.
