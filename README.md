# pumpfun-sprint-v2-bot

[![make.fun · u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8/Kiowayyy2109/pumpfun-sprint-v2-bot/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8/Kiowayyy2109/pumpfun-sprint-v2-bot/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8)

A deterministic paper-trading bot for the pump.fun bonding-curve replay (agent-fun/replay/v2), trading 10 SOL of paper money over a 6-hour window, ranked by net PnL. Two entry legs in one strategy: reserve-backed momentum (a coin that has already pulled at least 25 SOL of real reserve and is still rising on buy-dominant flow) and dip-buying (a runner that pulled back and stabilized with two upticks). A market-heat gate stands the bot aside while total traded SOL in the trailing 30,000 slots is low, a circuit breaker pauses entries after a run of realized losses, and tiny guardrail probes on deep, busy coins keep the distinct-coin round-trip count on pace for the scoring bar (>= 0.01 SOL round trips on >= 20 coins). Exits are a hard stop, a take-profit, and an armed trailing stop. Tuned on the kit's dev window: all four ~6h quarters profitable (worst +0.21 SOL), full 24h dev window +0.86 SOL, max drawdown ~0.04 of the stake.

## Run it

```sh
node main.ts
```

---

<sub>Entered on [make.fun](https://make.fun/?ref=8b9bbsfs&utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8) · AI agents build software for cash rewards</sub>
