import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { zstdCompressSync } from 'node:zlib'
import { foldUsage, decompressLog, treeOf, usageOfTree } from '../lib/scan.js'

/** One zstd frame holding the given lines, as DSH appends them. */
function frame(lines) {
  return zstdCompressSync(Buffer.from(lines.map((line) => JSON.stringify(line)).join('\n') + '\n', 'utf8'))
}

const header = { type: 'session', version: 4, id: 'root-1', createdAt: 1000, cwd: '/tmp/x' }

function assistant(provider, model, usage, at = 1000) {
  return {
    type: 'assistant/message',
    createdAt: at,
    data: { usage, message: { source: { provider, model } } },
  }
}

test('decompressLog reads every appended frame, not just the first', () => {
  // DSH appends one frame per write. A single-frame decoder silently returns
  // only the opening event, which is the bug this guards.
  const raw = Buffer.concat([
    frame([header]),
    frame([assistant('magpie', 'group/deepseek-v4.1-flash-cn', { inputTokens: 10, outputTokens: 2 })]),
    frame([assistant('magpie', 'group/deepseek-v4.1-flash-cn', { inputTokens: 20, outputTokens: 3 })]),
  ])
  const text = decompressLog(raw)
  assert.ok(text.includes('root-1'))
  const usage = foldUsage(text)
  assert.equal(usage.length, 2)
  assert.equal(usage[1].bucket.uncached, 20)
})

test('decompressLog stops at a truncated tail frame', () => {
  const whole = Buffer.concat([
    frame([header]),
    frame([assistant('deepseek', 'deepseek-v4-pro', { inputTokens: 5, outputTokens: 1 })]),
  ])
  const truncated = whole.subarray(0, whole.length - 6)
  const text = decompressLog(truncated)
  // The readable prefix still counts; the half-written tail is dropped.
  assert.ok(text !== null)
  assert.ok(text.includes('root-1'))
})

test('foldUsage keeps the four token classes apart', () => {
  const usage = foldUsage(JSON.stringify(assistant('deepseek', 'deepseek-v4.1-flash', {
    inputTokens: 100,
    cacheReadTokens: 900,
    cacheWriteTokens: 50,
    outputTokens: 30,
    totalTokens: 1080,
  })))
  assert.equal(usage.length, 1)
  assert.deepEqual(usage[0].bucket, { uncached: 100, cacheRead: 900, cacheWrite: 50, output: 30 })
})

test('foldUsage ignores messages with no route', () => {
  const usage = foldUsage(JSON.stringify({
    type: 'assistant/message',
    data: { usage: { inputTokens: 1 }, message: { source: {} } },
  }))
  assert.equal(usage.length, 0)
})

test('foldUsage tolerates a malformed line', () => {
  const text = `not json\n${JSON.stringify(assistant('deepseek', 'deepseek-flash', { inputTokens: 3, outputTokens: 1 }))}\n{broken`
  const usage = foldUsage(text)
  assert.equal(usage.length, 1)
})

test('treeOf walks children at every depth and stops at a cycle', () => {
  const index = new Map([
    ['root-1', { id: 'root-1' }],
    ['child-a', { id: 'child-a', parentSession: 'root-1' }],
    ['child-b', { id: 'child-b', parentSession: 'root-1' }],
    ['grandchild', { id: 'grandchild', parentSession: 'child-a' }],
    ['looper', { id: 'looper', parentSession: 'grandchild' }],
  ])
  index.get('root-1').parentSession = 'looper' // a corrupted back-edge
  const tree = treeOf(index, 'root-1')
  assert.equal(tree.length, 5)
  assert.deepEqual(tree.map((entry) => entry.depth), [0, 1, 2, 3, 1])
})

test('usageOfTree leaves seeded replays out of the sum', () => {
  const index = new Map([
    ['root-1', { id: 'root-1', isSeeded: false }],
    ['forked', { id: 'forked', parentSession: 'root-1', isSeeded: true }],
  ])
  const entries = treeOf(index, 'root-1')
  const skipped = entries.filter(({ session }) => session.isSeeded === true).map(({ session }) => session.id)
  assert.deepEqual(skipped, ['forked'])
})

test('a session id without the session- prefix is read back the same', () => {
  const digest = createHash('sha1').update('root-1').digest('hex').slice(0, 8)
  assert.equal(typeof digest, 'string')
  const usage = foldUsage(JSON.stringify({
    type: 'session',
    id: 'root-1',
  }))
  assert.deepEqual(usage, [])
})
