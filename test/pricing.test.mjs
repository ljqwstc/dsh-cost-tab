import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import {
  createCatalogue,
  resolveModel,
  normalizeModel,
  familyVendorOf,
  isDeepSeekPeak,
  isPeakAware,
  costOf,
  priceUsage,
} from '../lib/pricing.js'

const table = JSON.parse(readFileSync(new URL('../lib/prices.json', import.meta.url), 'utf8'))
const catalogue = createCatalogue(table)

test('normalizeModel folds routing, region, and separators', () => {
  assert.equal(normalizeModel('group/deepseek-v4.1-flash-cn'), 'deepseek-v4-1-flash')
  assert.equal(normalizeModel('DeepSeek-V4.1-Flash'), 'deepseek-v4-1-flash')
  assert.equal(normalizeModel('group/deepseek-v4.1-flash-global'), 'deepseek-v4-1-flash')
  assert.equal(normalizeModel('openai/gpt-5.1'), 'gpt-5-1')
})

test('familyVendorOf reads the model maker from the id', () => {
  assert.equal(familyVendorOf('group/deepseek-v4.1-flash-cn'), 'deepseek')
  assert.equal(familyVendorOf('gpt-6.1-sol'), 'openai')
  assert.equal(familyVendorOf('claude-opus-5'), 'anthropic')
  assert.equal(familyVendorOf('mystery-model'), undefined)
})

test('a gateway route is priced from the official catalogue', () => {
  const resolved = resolveModel(catalogue, 'magpie', 'group/deepseek-v4.1-flash-cn')
  assert.equal(resolved.kind, 'priced')
  assert.equal(resolved.provider, 'deepseek')
  assert.equal(resolved.via, 'catalogue')
  assert.ok(resolved.rate.miss > 0)
  assert.ok(resolved.rate.out > resolved.rate.miss)
})

test('the global endpoint of the same model resolves identically', () => {
  const cn = resolveModel(catalogue, 'magpie', 'group/deepseek-v4.1-flash-cn')
  const global = resolveModel(catalogue, 'magpie', 'group/deepseek-v4.1-flash-global')
  assert.equal(cn.kind, 'priced')
  assert.equal(global.kind, 'priced')
  assert.deepEqual(cn.rate, global.rate)
})

test('an exact provider entry wins and reports high confidence', () => {
  const resolved = resolveModel(catalogue, 'deepseek', 'deepseek-v4.1-flash')
  assert.equal(resolved.kind, 'priced')
  assert.equal(resolved.via, 'exact')
  assert.equal(resolved.confidence, 'high')
})

test('an unknown model is unpriced, never zero', () => {
  const resolved = resolveModel(catalogue, 'nobody', 'totally-made-up-model-xyz')
  assert.equal(resolved.kind, 'unpriced')
  assert.equal(resolved.reason, 'no-entry')
})

test('DeepSeek peak hours are Beijing weekday 09-12 and 14-18', () => {
  const at = (iso) => new Date(iso).getTime()
  assert.equal(isDeepSeekPeak(at('2026-12-07T10:00:00+08:00')), true)
  assert.equal(isDeepSeekPeak(at('2026-12-07T15:00:00+08:00')), true)
  assert.equal(isDeepSeekPeak(at('2026-12-07T13:00:00+08:00')), false)
  assert.equal(isDeepSeekPeak(at('2026-12-07T08:59:00+08:00')), false)
  assert.equal(isDeepSeekPeak(at('2026-12-07T12:00:00+08:00')), false)
  assert.equal(isDeepSeekPeak(at('2026-12-07T18:00:00+08:00')), false)
  // Weekend is off-peak all day.
  assert.equal(isDeepSeekPeak(at('2026-12-05T10:00:00+08:00')), false)
  assert.equal(isDeepSeekPeak(at('2026-12-06T15:00:00+08:00')), false)
})

test('peak doubles the cost, off-peak does not', () => {
  const rate = { miss: 1, out: 1, hit: 1, write: 1 }
  const bucket = { uncached: 1e6, cacheRead: 0, cacheWrite: 0, output: 0 }
  assert.equal(costOf(bucket, rate, false), 1)
  assert.equal(costOf(bucket, rate, true), 2)
})

test('only DeepSeek routes are peak-aware', () => {
  assert.equal(isPeakAware('magpie', 'group/deepseek-v4.1-flash-cn'), true)
  assert.equal(isPeakAware('deepseek', 'deepseek-v4-pro'), true)
  assert.equal(isPeakAware('openai', 'gpt-6'), false)
})

test('priceUsage keeps token classes disjoint', () => {
  const priced = priceUsage(catalogue, [{
    provider: 'deepseek',
    model: 'deepseek-v4.1-flash',
    at: new Date('2026-12-07T03:00:00+08:00').getTime(), // off-peak
    bucket: { uncached: 1e6, cacheRead: 0, cacheWrite: 0, output: 0 },
  }])
  assert.equal(priced.pricedRequests, 1)
  assert.ok(Math.abs(priced.usd - priced.lines[0].rate.miss) < 1e-9)
})

test('an unpriced request is reported, not silently dropped', () => {
  const priced = priceUsage(catalogue, [{
    provider: 'nobody',
    model: 'unpriceable',
    at: Date.now(),
    bucket: { uncached: 100, cacheRead: 0, cacheWrite: 0, output: 10 },
  }])
  assert.equal(priced.usd, 0)
  assert.equal(priced.pricedRequests, 0)
  assert.equal(priced.totalRequests, 1)
  assert.equal(priced.misses.length, 1)
  assert.equal(priced.misses[0].model, 'unpriceable')
})
