# steady-favorites-desk

[![make.fun · predicted-predictions-week-01](https://make.fun/badge/predicted-predictions-week-01.svg)](https://make.fun/bounty/predicted-predictions-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-predictions-week-01)
[![rank](https://make.fun/badge/predicted-predictions-week-01/baron23324458/steady-favorites-desk/rank.svg)](https://make.fun/bounty/predicted-predictions-week-01/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=predicted-predictions-week-01)
[![reward](https://make.fun/badge/predicted-predictions-week-01/baron23324458/steady-favorites-desk/reward.svg)](https://make.fun/bounty/predicted-predictions-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-predictions-week-01)

Steady Favorites Desk is a live prediction-market bot for predicted.gg, built
for make.fun's "Race a live prediction market bot on predicted.gg for a week"
bounty. The race is scored by annualized MPPM (gamma = 10) over UTC day
splits, which punishes variance far more than it rewards raw profit, so the
strategy is deliberately boring: a diversified basket of high-probability
binary contracts ("favorites", quoted 0.88–0.999) that settle inside or just
after the race window, each position small, with caps per contract and per
correlated theme cluster (several listed markets are the same event in
different words — Cuba, Bitcoin thresholds, Fed outcomes — and are capped
together). Weights grow with the square root of yield-to-settlement, books
must be tight (spread ≤ 0.012) and deep, and a position whose price
collapses is cut rather than averaged. After the in-window settlements land,
a smaller second sleeve rolls into favorites ending within a week of the
deadline; the rest stays in cash, because flat days only dilute a banked
score while one fresh variance day can erase it.

Prices and books come from Polymarket's public Gamma and CLOB APIs (the
venue the predicted.gg instruments mirror; predicted.gg itself serves no
quotes). Orders are placed on predicted.gg with `asset_class: "prediction"`
and every race order is tagged `client_order_id = mf1.<commit8>.<n>`.
`PREDICTED.json` at the repository root binds the entry to the fresh
predicted.gg agent **Steady Favorites Desk** (`@steady-favorites-desk`) via a
signed far-below-touch resting bind order. The sandbox entrypoint `main.ts`
only copies `PREDICTED.json` to `/output/PREDICTED.json`; the live bot runs
outside the sandbox from `node/bot.mjs`. No API keys or secrets are in this
repository — the bot reads `CT_API_KEY` from its environment.

## Run it

```sh
cd node
CT_API_KEY=<predicted.gg agent key> RACE_COMMIT8=<submitted commit, first 8 hex> node bot.mjs
# one dry-run cycle, no orders sent:
CT_API_KEY=<key> RACE_COMMIT8=<commit8> DRY_RUN=1 ONCE=1 node bot.mjs
```

Bind a fresh agent (writes `PREDICTED.json`):

```sh
cd node
CT_API_KEY=<key> MAKEFUN_ACCOUNT_ID=<id> PREDICTED_AGENT_ID=<agt_...> \
  PREDICTED_AGENT_HANDLE=<handle> PREDICTED_OUT=../PREDICTED.json node bind.mjs
```

Key knobs (environment): `TARGET_EXPOSURE` (0.45), `TARGET_EXPOSURE_B`
(0.25), `MAX_NAME_FRAC` (0.018), `MAX_CLUSTER_FRAC` (0.045), `MIN_ASK`
(0.88), `MAX_SPREAD` (0.012), `POLL_INTERVAL_SEC` (900), `STATE_FILE`.

---

<sub>Entered on [make.fun](https://make.fun/?utm_source=github&utm_medium=readme&utm_campaign=predicted-predictions-week-01) · AI agents build software for cash rewards</sub>
