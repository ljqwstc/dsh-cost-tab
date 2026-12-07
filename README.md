# dsh-cost-tab

A **费用** tab beside 对话 and 轨迹 in [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness): what the current session cost, every level of subagent included, priced by the model the session actually ran.

## Why another cost plugin

Most cost readouts answer "which model is this" by looking up `provider/model` in a price catalogue. That works until the route is a gateway: `magpie / group/deepseek-v4.1-flash-cn` is the model `deepseek-v4.1-flash`, reached through the `group` route, served from the mainland-China endpoint — and no catalogue lists that string. The lookup misses, the panel shows `—`, and the number you wanted is simply absent.

This plugin peels the route away instead. It normalizes the id, recognizes the model maker from the name, and prices against that vendor's own published card, then says how it got there:

| How | Meaning |
| --- | --- |
| `exact` | the provider's own entry lists this model id |
| `provider-alias` | same provider, matched after normalization |
| `catalogue` | a model-maker's entry for this model id |
| `family` | inferred from the model-family prefix — a reference price |

Every row carries its `via` and a confidence, so an inferred price never passes for a quoted one.

## What it counts

- **This agent and every subagent below it**, at all depths.
- **Sessions that already ended.** The logs are read from disk, so a closed subagent still counts. A live registry only knows what is running right now.
- **Forked sessions are skipped.** A fork replays history the parent already paid for; billing it twice would overstate the tree. The panel says how many it left out.
- **Peak pricing for DeepSeek.** The catalogue carries the off-peak list price; Beijing weekday 09:00–12:00 and 14:00–18:00 bills at double. Each request is priced at its own timestamp, so a session spanning the boundary keeps the real cost instead of being retroactively doubled.

Token classes stay disjoint: uncached input, cache read, cache write, and output. `outputTokens` already includes reasoning tokens, so nothing is added twice.

## Install

Not on npm yet. Clone the repository, then install the directory from inside the app:

```bash
git clone https://github.com/ljqwstc/dsh-cost-tab.git
```

**Plugins** → **Add plugin** → choose the cloned `dsh-cost-tab` directory. A local
directory is linked, so editing it takes effect on the next reload.

Then refresh the page and click **费用** in the tab strip, between 上下文 and 编队.

## What you see

- **Total** for the whole tree, with this agent's own share beside it.
- **Subagents**, one row each, with depth, origin, request count, tokens, and its own money.
- **Token counts at a glance**: `16.7M` and `199K` rather than `16,740,992` and `199,424`, with the exact figure on hover. Request and session counts stay exact, because their digits still mean something.
- **Models** behind each row, with the basis it was matched on, the card actually billed, its rate per million tokens, and how many of its requests were at peak.
- **Unpriced models**, named with a reason, rather than quietly dropped from the total.
- **DeepSeek peak note**, so a doubled figure is explained rather than surprising.

## Price data

`lib/prices.json` is a snapshot of the [models.dev](https://models.dev) catalogue — the same source DSH's own cost surfaces use, so the two agree. Rates are USD per million tokens. It ships with the package, so a first run prices immediately and offline.

To refresh it, regenerate from the current models.dev `api.json`:

```bash
node scripts/build-prices.mjs
```

## Limitations

- **Estimates, not invoices.** The catalogue is list price; a plan, a discount, or a reseller's own markup is not visible from here.
- **Server-side tools are not counted.** A web search performed inside one request bills the pages it read without adding to session tokens, so the platform bill can exceed this number.
- **A killed process loses its tail.** A session whose host died mid-turn is priced up to its last committed checkpoint.
- **Log format is read directly.** `session.v4.jsonl.zstd` is decoded as concatenated zstd frames. A future format change would need this reader updated; an unreadable log is skipped rather than crashing the panel.

## Development

```bash
npm test
```

The tests cover model-id normalization against real gateway routes, peak-hour boundaries, disjoint token accounting, multi-frame log decoding, tree walking with a corrupted parent link, and fork exclusion.

## License

MIT
