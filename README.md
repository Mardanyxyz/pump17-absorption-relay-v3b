# Absorption Relay v3b

![make.fun](https://img.shields.io/badge/make.fun-pump.fun%206H%20Paper%20Sprint%20Dec%2017-blue)
![runtime](https://img.shields.io/badge/runtime-Node%2022%2B-green)
![license](https://img.shields.io/badge/license-MIT-lightgrey)
![deterministic](https://img.shields.io/badge/deterministic-yes-orange)

Deterministic paper-trading bot for the make.fun `pumpfun-replay` harness,
built for the [Pump.fun 6H Paper Sprint (Dec 17): Free Entry, Top 10 Paid](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123)
bounty. Ranked by net PnL on a frozen 6-hour window of pump.fun bonding-curve
events, with guardrails of at least 20 coins round-tripped and at most 50%
maximum drawdown.

## Mechanism

- **Creator-sell veto** — a creator who already sold more than 0.5 SOL is
  disqualified from main size no matter how loud the crowd is. In the dev
  window this was the single strongest separator between curves that kept
  running and curves that died.
- **Absorption scoring** — reserve velocity over fast/slow windows plus an
  absorption term: heavy sell volume that fails to push the real reserve down
  means the crowd is eating the dump.
- **Tiered sizing** — position size scales continuously with unique-buyer
  breadth in the trailing window, instead of a fixed buyer-count gate.
- **Scout probes with promotion** — tiny probes on young curves provide the
  breadth the 20-coin guardrail needs; a probe is promoted to full size only
  when breadth proves out and the creator stayed clean. Scouts are evicted
  first when a proven candidate needs a seat.
- **Every-batch accumulation** — proven positions are topped up toward a
  cost-based deploy target each batch, respecting the per-batch order cap.
- **Rung banks and flow-decay exits** — partial banks at rising multiples,
  a wide trailing stop, a reserve-drop exit after a minimum hold, and a
  time stop for positions that never ignite.

## Layout

- `main.ts` — the whole strategy (authored for this bounty).
- `vendor/makefun-bot.ts` — the kit's replay shim, copied unchanged.
- `prompt.txt` — the dispatch instructions this entry was built from.

No clock, no randomness, no network, no environment reads: the action log is
a pure function of the event stream, so both grading executions match.

## License

MIT — see `LICENSE`.
