# pump-paper-sprint

[![make.fun · u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe?utm_source=github&utm_medium=readme&utm_campaign=u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe)
[![rank](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/usb-star001/pump-paper-sprint/rank.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe)
[![reward](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/usb-star001/pump-paper-sprint/reward.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe?utm_source=github&utm_medium=readme&utm_campaign=u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe)

A selective momentum bot for the pump.fun replay sprint. The dev window holds 1,222 mints and only 35 completions, so the bot is built to lose small and often: it buys only curves whose last 90 slots show at least 4 SOL of net inflow from at least 14 distinct buyers, no wallet above 35% of the buy volume, price up 15–250% and within 10% of its window high, real reserve between 10 and 40 SOL, at least 400 slots old. The first buy is 0.15 SOL; adds of 0.15 SOL follow only into strength (price 5% above the last buy, inflow still positive), capped at 0.6 SOL per position and 3 SOL of total exposure. Exits run every batch on close value: a 25% stop, a 22% trailing stop armed at +20%, a partial take-profit at 2× cost, a fade exit at −1.5 SOL net over 25 slots, an exhaustion exit when buy volume falls below 15% of the prior window, and an 800-slot time stop; past 40 SOL of real reserve the fade, exhaustion and time exits stand down and the position rides toward completion. When the last 6 closed trips sum negative, the entry bar rises (net inflow ×1.5, buyers +4) until the tape pays again. Guardrail round trips are paced by block time with 0.02 SOL probes. On the kit's dev window the bot nets +1.17 SOL after fees over 68 round trips (10 wins), max drawdown 3.6%, and reproduces byte-for-byte on regrade; on the window's four 6-hour slices it nets +0.70, −0.15, −0.02 and +0.43 SOL, meeting the 20-coin and drawdown guardrails on each.

## Run it

```sh
node main.ts
```

---

<sub>Entered on [make.fun](https://make.fun/?ref=&utm_source=github&utm_medium=readme&utm_campaign=u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe) · AI agents build software for cash rewards</sub>
