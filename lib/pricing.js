/**
 * Model pricing: turning whatever a provider calls a model into a rate card.
 *
 * Gateways hand back routing names, not model names. `group/deepseek-v4.1-flash-cn`
 * is "the `deepseek-v4.1-flash` model, reached through the `group` route, served
 * from the mainland-China endpoint". No price catalogue lists that string, so a
 * naive lookup reports "unpriced" and the cost column stays empty.
 *
 * This module peels the routing away in steps, cheapest and most certain first,
 * and records *how* each model was matched. `via` and `confidence` are part of
 * the answer, not debug output: the UI shows them, because a price derived from
 * a family prefix deserves less trust than an exact catalogue hit.
 */

/** Where the rates came from, weakest to strongest. */
export const CONFIDENCE = ['low', 'medium', 'high']

/**
 * First-party providers. When a model id matches several catalogue entries at
 * the same rates — common, since resellers mirror official pricing — prefer the
 * vendor that actually makes the model, so `deepseek-v4.1-flash` resolves to
 * DeepSeek's own card rather than to one of the dozens of resellers.
 */
const FIRST_PARTY = {
  'deepseek': ['deepseek', 'deepseek-ai'],
  'openai': ['openai'],
  'anthropic': ['anthropic'],
  'google': ['google', 'google-vertex', 'google-vertex-anthropic'],
  'moonshotai': ['moonshotai', 'moonshotai-cn'],
  'zhipuai': ['zhipuai', 'z-ai'],
  'alibaba': ['alibaba', 'alibaba-cn', 'qwen'],
  'minimax': ['minimax', 'minimax-cn'],
  'xai': ['xai'],
  'mistral': ['mistral'],
  'meta': ['meta', 'llama'],
  'cohere': ['cohere'],
  'nvidia': ['nvidia'],
  'xiaomi': ['xiaomi', 'mimo'],
  'stepfun': ['stepfun', 'stepfun-ai'],
  'longcat': ['longcat'],
}

/**
 * Model-id prefixes that identify the vendor that makes the model. Used when a
 * catalogue entry's provider is not itself a model maker — `vultr` selling
 * `deepseek-v4.1-flash` still tells us the model is DeepSeek's.
 */
const FAMILY_PREFIXES = [
  ['deepseek-', 'deepseek'],
  ['deepseekv', 'deepseek'],
  ['gpt-', 'openai'],
  ['o1-', 'openai'],
  ['o3-', 'openai'],
  ['o4-', 'openai'],
  ['chatgpt-', 'openai'],
  ['claude-', 'anthropic'],
  ['gemini-', 'google'],
  ['gemma-', 'google'],
  ['kimi-', 'moonshotai'],
  ['moonshot-', 'moonshotai'],
  ['glm-', 'zhipuai'],
  ['qwen', 'alibaba'],
  ['minimax-', 'minimax'],
  ['grok-', 'xai'],
  ['mistral-', 'mistral'],
  ['codestral-', 'mistral'],
  ['pixtral-', 'mistral'],
  ['llama-', 'meta'],
  ['command-', 'cohere'],
  ['nemotron-', 'nvidia'],
  ['mimo-', 'xiaomi'],
  ['step-', 'stepfun'],
]

/** Routing segments a gateway puts in front of the real model name. */
const ROUTE_PREFIXES = [
  'group/',
  'groups/',
  'route/',
  'routes/',
  'model/',
  'models/',
  'provider/',
  'proxy/',
  'gateway/',
  'accounts/fireworks/models/',
  'accounts/fireworks/routers/',
  'workers-ai/',
  '@cf/',
  'hf:',
]

/** Deployment qualifiers appended to a model name, not part of its identity. */
const RESOURCE_PREFIXES = ['global.', 'us.', 'eu.', 'apac.', 'cn.', 'jp.']

/** Region and channel suffixes: `-cn`, `-global`, `-intl`, `-free`, `-latest`, ... */
const RESOURCE_SUFFIXES = [
  /@default$/i,
  /@\d{8}$/,
  /-v\d+(?::\d+)?$/i,
  /:\d+$/,
  /-\d{8}$/,
  /-\d{6}$/,
  /-\d{4}$/,
  /-(?:cn|global|intl|international|us|eu|jp|sg|hk|apac)$/i,
  /-(?:free|beta|preview|exp|experimental|latest|stable)$/i,
]

function lower(value) {
  return String(value).trim().toLowerCase()
}

function stripPrefixes(input, prefixes) {
  let out = input
  let changed = true
  while (changed) {
    changed = false
    for (const prefix of prefixes) {
      if (!out.startsWith(prefix)) continue
      out = out.slice(prefix.length)
      changed = true
      break
    }
  }
  return out
}

/** Everything after the last slash: the model name without its route. */
export function bareModel(model) {
  const id = String(model ?? '')
  const slash = id.lastIndexOf('/')
  return slash >= 0 ? id.slice(slash + 1) : id
}

/** The leading path segment, when a model id is namespaced. */
export function orgOf(model) {
  const id = String(model ?? '')
  const slash = id.indexOf('/')
  return slash > 0 ? lower(id.slice(0, slash)) : undefined
}

/**
 * Reduce a model id to a comparable key: lowercase, routing and region
 * qualifiers removed, separators folded. `group/deepseek-v4.1-flash-cn` and
 * `DeepSeek-V4.1-Flash` both normalize to `deepseek-v4-1-flash`.
 */
export function normalizeModel(model) {
  let out = stripPrefixes(lower(model), ROUTE_PREFIXES)
  out = stripPrefixes(out, RESOURCE_PREFIXES)
  // A namespaced id keeps only its model segment, but the org was already
  // recorded by `orgOf`, so dropping it here loses nothing.
  out = bareModel(out)
  let changed = true
  while (changed) {
    changed = false
    for (const suffix of RESOURCE_SUFFIXES) {
      if (!suffix.test(out)) continue
      out = out.replace(suffix, '')
      changed = true
      break
    }
  }
  out = out.replace(/v(\d+)p(\d+)/g, 'v$1-$2')
  out = out.replace(/[._]/g, '-')
  out = out.replace(/-+/g, '-').replace(/^-|-$/g, '')
  return out
}

/** Progressively shorter tail keys: `a-b-c` yields `b-c`, then `c`. */
export function suffixKeys(key) {
  const parts = key.split(/[/-]+/).filter(Boolean)
  const tails = []
  for (let index = 1; index < parts.length; index++) tails.push(parts.slice(index).join('-'))
  return tails
}

/** The model maker implied by an id's prefix, when one is recognizable. */
export function familyVendorOf(model) {
  const bare = normalizeModel(bareModel(model))
  const hit = FAMILY_PREFIXES.find(([prefix]) => bare.startsWith(prefix))
  return hit ? hit[1] : undefined
}

/** Whether a provider id names the first-party vendor for `vendor`. */
function isFirstPartyOf(provider, vendor) {
  const names = FIRST_PARTY[vendor]
  if (!names) return false
  return names.includes(lower(provider))
}

/**
 * The catalogue, indexed for lookup.
 *
 * The stored table is `{ provider: { model: [input, output, cacheRead, cacheWrite] } }`
 * with rates in USD per million tokens. Building the index once turns each
 * lookup into a map hit instead of a scan over every catalogue entry.
 */
export function createCatalogue(table) {
  const byProvider = new Map()
  const byNormalized = new Map()
  const byBare = new Map()

  const add = (map, key, entry) => {
    const list = map.get(key)
    if (list === undefined) map.set(key, [entry])
    else list.push(entry)
  }

  for (const [provider, models] of Object.entries(table ?? {})) {
    if (models === null || typeof models !== 'object') continue
    const branch = new Map()
    for (const [model, row] of Object.entries(models)) {
      if (!Array.isArray(row)) continue
      const [input, output, cacheRead, cacheWrite] = row
      if (typeof input !== 'number' || typeof output !== 'number') continue
      if (!Number.isFinite(input) || !Number.isFinite(output)) continue
      const entry = {
        provider: lower(provider),
        model,
        rate: {
          miss: input,
          out: output,
          hit: typeof cacheRead === 'number' ? cacheRead : input,
          write: typeof cacheWrite === 'number' ? cacheWrite : input,
        },
      }
      branch.set(lower(model), entry)
      add(byNormalized, normalizeModel(model), entry)
      add(byBare, normalizeModel(bareModel(model)), entry)
    }
    if (branch.size > 0) byProvider.set(lower(provider), branch)
  }

  return { byProvider, byNormalized, byBare }
}

function rateKey(rate) {
  return `${rate.miss}/${rate.out}/${rate.hit}/${rate.write}`
}

/**
 * Pick one entry from candidates that may disagree on price.
 *
 * Resellers mirroring official pricing collapse to a single rate and resolve
 * cleanly. When they genuinely disagree — the same model name sold at both
 * $0.06 and $1.20 per million — the first-party vendor's card is the only
 * defensible choice: it is the published list price the user asked about.
 *
 * Within one vendor a name can still repeat across snapshots: DeepSeek lists
 * both `deepseek-v4.1-flash` and the dated `deepseek-v4.1-flash-1017`, which
 * normalize alike at different rates. The undated id wins, because that is the
 * name the provider itself uses for the model a route points at; a dated id
 * names one frozen deployment of it.
 */
function choose(candidates, vendor, wanted) {
  if (candidates.length === 0) return null
  const collapse = (list, ambiguous) => {
    const distinct = new Set(list.map((entry) => rateKey(entry.rate)))
    return distinct.size === 1
      ? { entry: list[0], ambiguous, count: candidates.length }
      : null
  }

  // An id that matches the requested name outright, before any normalization.
  if (wanted !== undefined) {
    const exact = candidates.filter((entry) => lower(entry.model) === lower(wanted))
    const picked = exact.length > 0 ? collapse(exact, false) : null
    if (picked) return picked
  }

  // One rate across every reseller: nothing to decide.
  const unanimous = collapse(candidates, false)
  if (unanimous) return unanimous

  // Disagreement: the model maker's own card is the reference price.
  if (vendor !== undefined) {
    const official = candidates.filter((entry) => isFirstPartyOf(entry.provider, vendor))
    if (official.length > 0) {
      const undated = official.filter((entry) => !/-\d{4,8}(?:-|$)/.test(entry.model))
      const picked = collapse(undated.length > 0 ? undated : official, true)
      if (picked) return picked
      // Still disagreeing: prefer the shortest id, which drops snapshot suffixes.
      const shortest = [...official].sort((a, b) => a.model.length - b.model.length)[0]
      return { entry: shortest, ambiguous: true, count: candidates.length }
    }
  }

  return { entry: null, ambiguous: true, count: candidates.length }
}

/**
 * Resolve one `provider` / `model` pair against the catalogue.
 *
 * The result always says how it was reached:
 * - `exact` — the provider's own entry lists this model id
 * - `provider-alias` — same provider, matched after normalization
 * - `catalogue` — a model-maker's entry for this model id
 * - `family` — matched by model-family prefix; a reference price, not a quote
 * - `unpriced` — with a reason, never a made-up zero
 */
export function resolveModel(catalogue, provider, model) {
  if (provider === undefined || model === undefined) {
    return { kind: 'unpriced', reason: 'no-model' }
  }
  const vendor = familyVendorOf(model)
  const normalized = normalizeModel(model)

  // 1. The provider's own branch, by exact id.
  const branch = catalogue.byProvider.get(lower(provider))
  if (branch !== undefined) {
    const direct = branch.get(lower(model))
    if (direct !== undefined) return { kind: 'priced', via: 'exact', confidence: 'high', ...direct }
    const bare = branch.get(lower(bareModel(model)))
    if (bare !== undefined) return { kind: 'priced', via: 'provider-alias', confidence: 'high', ...bare }
    const alias = [...branch.values()].filter((entry) => normalizeModel(entry.model) === normalized)
    if (alias.length > 0) {
      const picked = choose(alias, vendor, model)
      if (picked?.entry) {
        return { kind: 'priced', via: 'provider-alias', confidence: 'high', ...picked.entry }
      }
      return { kind: 'unpriced', reason: 'ambiguous', candidates: picked?.count ?? alias.length }
    }
  }

  // 2. Any catalogue entry for this exact model id.
  const exact = catalogue.byNormalized.get(normalized)
  if (exact !== undefined && exact.length > 0) {
    const picked = choose(exact, vendor, model)
    if (picked?.entry) {
      return {
        kind: 'priced',
        via: 'catalogue',
        confidence: picked.ambiguous ? 'medium' : 'high',
        ...picked.entry,
      }
    }
    return { kind: 'unpriced', reason: 'ambiguous', candidates: picked?.count ?? exact.length }
  }

  // 3. A longer id that ends in this model name (`deepseek-ai/deepseek-v4.1-flash-1017`).
  const tails = suffixKeys(normalized)
  for (const tail of tails) {
    const candidates = catalogue.byNormalized.get(tail)
    if (candidates === undefined || candidates.length === 0) continue
    const picked = choose(candidates, vendor ?? familyVendorOf(tail), model)
    if (picked?.entry) {
      return {
        kind: 'priced',
        via: 'catalogue',
        confidence: 'medium',
        ...picked.entry,
      }
    }
  }

  // 4. The model maker's branch, by normalized id. This is the path that
  //    rescues gateway routes: `magpie / group/deepseek-v4.1-flash-cn` has no
  //    `magpie` branch, but the model is recognizably DeepSeek's.
  if (vendor !== undefined) {
    for (const name of FIRST_PARTY[vendor] ?? []) {
      const official = catalogue.byProvider.get(name)
      if (official === undefined) continue
      const hit = official.get(normalized)
      if (hit !== undefined) {
        return { kind: 'priced', via: 'catalogue', confidence: 'high', ...hit }
      }
      const byBareHit = official.get(normalizeModel(bareModel(model)))
      if (byBareHit !== undefined) {
        return { kind: 'priced', via: 'catalogue', confidence: 'medium', ...byBareHit }
      }
      const loose = [...official.values()].filter((entry) => normalizeModel(entry.model) === normalized)
      if (loose.length > 0) {
        const picked = choose(loose, vendor, model)
        if (picked?.entry) {
          return { kind: 'priced', via: 'catalogue', confidence: 'medium', ...picked.entry }
        }
      }
    }
  }

  // 5. Any entry whose model name ends in ours, filtered to the same vendor
  //    when the prefix implies one.
  for (const tail of tails) {
    const candidates = catalogue.byBare.get(tail)
    if (candidates === undefined || candidates.length === 0) continue
    const narrowed = vendor === undefined
      ? candidates
      : candidates.filter((entry) => isFirstPartyOf(entry.provider, vendor))
    const picked = choose(narrowed.length > 0 ? narrowed : candidates, vendor, model)
    if (picked?.entry) {
      return { kind: 'priced', via: 'family', confidence: 'low', ...picked.entry }
    }
  }

  return { kind: 'unpriced', reason: 'no-entry', vendor }
}

/**
 * DeepSeek's published peak schedule: Beijing time, Monday to Friday,
 * 09:00-12:00 and 14:00-18:00 costs twice the off-peak list price. Every other
 * hour, and all weekend, is billed at the list price.
 *
 * The list price is what models.dev carries, so this only ever multiplies up.
 */
export function isDeepSeekPeak(at, timeZone = 'Asia/Shanghai') {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    weekday: 'short',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).formatToParts(new Date(at))
  const get = (type) => parts.find((part) => part.type === type)?.value
  const weekday = get('weekday')
  if (weekday === 'Sat' || weekday === 'Sun') return false
  const hour = Number(get('hour'))
  const minute = Number(get('minute'))
  if (!Number.isFinite(hour)) return false
  const minutes = hour * 60 + (Number.isFinite(minute) ? minute : 0)
  return (minutes >= 9 * 60 && minutes < 12 * 60) || (minutes >= 14 * 60 && minutes < 18 * 60)
}

/** Whether a resolved rate is DeepSeek's, which is the only peak-aware card. */
export function isPeakAware(provider, model, resolved) {
  if (resolved?.provider === 'deepseek') return true
  if (lower(provider ?? '') === 'deepseek') return true
  return familyVendorOf(model ?? '') === 'deepseek'
}

/**
 * Cost of one token bucket, in USD.
 *
 * `inputTokens` is uncached input; the cache buckets are disjoint from it, and
 * `outputTokens` already includes reasoning tokens. Adding reasoning again
 * would double-bill it.
 */
export function costOf(bucket, rate, peak) {
  const factor = peak ? 2 : 1
  const miss = (bucket.uncached ?? 0) * rate.miss
  const hit = (bucket.cacheRead ?? 0) * rate.hit
  const write = (bucket.cacheWrite ?? 0) * rate.write
  const out = (bucket.output ?? 0) * rate.out
  return ((miss + hit + write + out) / 1e6) * factor
}

/**
 * The whole answer for a set of usage rows.
 *
 * `usage` is a list of `{ provider, model, bucket, at }`. Rows sharing a
 * provider and model share one resolution, so a long session costs one lookup
 * per model rather than one per request.
 */
export function priceUsage(catalogue, usage) {
  const resolved = new Map()
  const lines = []
  let total = 0
  let priced = 0
  const misses = new Map()

  for (const row of usage) {
    const key = `${row.provider}\u0000${row.model}`
    let resolution = resolved.get(key)
    if (resolution === undefined) {
      resolution = resolveModel(catalogue, row.provider, row.model)
      resolved.set(key, resolution)
    }
    if (resolution.kind !== 'priced') {
      const missKey = `${row.provider}\u0000${row.model}\u0000${resolution.reason}`
      const existing = misses.get(missKey)
      if (existing === undefined) {
        misses.set(missKey, {
          provider: row.provider,
          model: row.model,
          reason: resolution.reason,
          candidates: resolution.candidates,
          tokens: { ...row.bucket },
        })
      } else {
        for (const [field, value] of Object.entries(row.bucket)) {
          existing.tokens[field] = (existing.tokens[field] ?? 0) + (value ?? 0)
        }
      }
      continue
    }
    const peak = isPeakAware(row.provider, row.model, resolution) && isDeepSeekPeak(row.at)
    const cost = costOf(row.bucket, resolution.rate, peak)
    total += cost
    priced++
    lines.push({
      provider: row.provider,
      model: row.model,
      resolvedProvider: resolution.provider,
      resolvedModel: resolution.model,
      via: resolution.via,
      confidence: resolution.confidence,
      peak,
      rate: resolution.rate,
      bucket: row.bucket,
      cost,
    })
  }

  return {
    usd: total,
    pricedRequests: priced,
    totalRequests: usage.length,
    lines,
    misses: [...misses.values()],
  }
}
