[![make.fun · u-bryanphan-pump-fun-6h-paper-sprint-dec-24-476f775b](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-24-476f775b.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-24-476f775b?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-24-476f775b)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-24-476f775b/E-921/launch-tape-shelf-rider/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-24-476f775b/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-24-476f775b)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-24-476f775b/E-921/launch-tape-shelf-rider/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-24-476f775b?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-24-476f775b)

# Launch Tape, Shelf Rider

Paper-trading bot for a pump.fun bonding-curve replay. It reads a coin's
first slots (creator buy size, other buyers, creator already sold) and
scalps launches that pass, with a fast take profit and an exit the moment
the creator sells. Coins whose real reserve crosses about 53 SOL get the
big buy instead: part banked at a good multiple, the rest left to run
behind a trailing stop.

Account equity gets marked every batch. If it falls about a third from its
peak, the bot flattens, waits, and comes back smaller. That rule costs some
score on a friendly dev window; it exists for the fresh final window, where
one bad hour can erase the run.

Run it the way the grader does:

```sh
node main.ts
```

It reads replay batches on stdin and writes orders on stdout, using the
vendored shim in `vendor/makefun-bot.ts`. No network, no clock, no random
numbers, so two runs on the same data produce the same orders.
