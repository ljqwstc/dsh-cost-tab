#!/usr/bin/env node
/**
 * Regenerate `lib/prices.json` from models.dev.
 *
 * The catalogue ships with the package so a first run prices offline. This
 * script is how it gets refreshed: fetch the current `api.json`, keep the
 * vendors whose list price is worth carrying, and write a compact table.
 *
 * Run with `node scripts/build-prices.mjs`. Pass `--all` to keep every provider
 * in the catalogue rather than the curated set, which roughly triples the file.
 */
import { writeFileSync } from 'node:fs'

const ENDPOINT = 'https://models.dev/api.json'

/**
 * Providers carried by default. These are the model makers and their regional
 * resale arms; a full catalogue adds thousands of reseller rows that all mirror
 * the same handful of rates, and the resolver already falls back to the maker
 * when a route names no known provider.
 */
const CURATED = [
  'deepseek',
  'openai',
  'anthropic',
  'google',
  'google-vertex',
  'moonshotai',
  'moonshotai-cn',
  'zhipuai',
  'z-ai',
  'alibaba',
  'alibaba-cn',
  'minimax',
  'minimax-cn',
  'xai',
  'mistral',
  'meta',
  'cohere',
  'nvidia',
  'xiaomi',
  'stepfun',
  'stepfun-ai',
  'longcat',
]

/** Round to six decimals: sub-cent precision without float noise. */
function round(value) {
  return typeof value === 'number' && Number.isFinite(value) ? Math.round(value * 1e6) / 1e6 : null
}

const keepAll = process.argv.includes('--all')

const response = await fetch(ENDPOINT, { headers: { accept: 'application/json' } })
if (!response.ok) {
  console.error(`models.dev answered ${response.status}; nothing written`)
  process.exit(1)
}
const catalogue = await response.json()

const wanted = keepAll ? Object.keys(catalogue) : CURATED
const table = {}
let skipped = 0

/**
 * Register one priced model, and also under the canonical id the catalogue
 * points at.
 *
 * This second registration is what makes a gateway route priceable. models.dev
 * lists DeepSeek's own branch under the names DeepSeek uses internally, while
 * many resellers carry a `canonical_model_id` naming that same model. Copying
 * the rate across means `deepseek-v4.1-flash` resolves even when the vendor's
 * own branch spells it `deepseek-v4.1-flash-1017`.
 */
function register(provider, model, row, canonical) {
  ;(table[provider] ??= {})[model] = row
  if (typeof canonical !== 'string' || !canonical.includes('/')) return
  const slash = canonical.indexOf('/')
  const canonicalProvider = canonical.slice(0, slash)
  const canonicalModel = canonical.slice(slash + 1)
  if (canonicalProvider === '' || canonicalModel === '') return
  // Never overwrite a rate the vendor states for itself.
  const branch = (table[canonicalProvider] ??= {})
  if (branch[canonicalModel] === undefined) branch[canonicalModel] = row
}

for (const provider of wanted) {
  const models = catalogue[provider]?.models
  if (models === null || typeof models !== 'object') continue
  for (const [model, entry] of Object.entries(models)) {
    const cost = entry?.cost
    const input = round(cost?.input)
    const output = round(cost?.output)
    // A model with no input or output price cannot be billed; leaving it out is
    // honest, and the resolver reports it as unpriced rather than as free.
    if (input === null || output === null) {
      skipped++
      continue
    }
    const cacheRead = round(cost?.cache_read)
    const cacheWrite = round(cost?.cache_write)
    register(provider, model, [input, output, cacheRead, cacheWrite], entry?.canonical_model_id)
  }
}

const models = Object.values(table).reduce((sum, branch) => sum + Object.keys(branch).length, 0)
if (models === 0) {
  console.error('no priced models found; nothing written')
  process.exit(1)
}

const target = new URL('../lib/prices.json', import.meta.url)
writeFileSync(target, `${JSON.stringify(table, null, 0)}\n`)
console.log(`wrote ${models} models across ${Object.keys(table).length} providers (${skipped} unpriced skipped)`)
console.log(`source ${ENDPOINT}`)
