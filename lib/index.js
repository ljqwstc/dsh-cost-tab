/**
 * Host half of dsh-cost-tab.
 *
 * The browser cannot read session logs, so this half does the reading and the
 * pricing and hands the result over one HTTP route. The route takes a session
 * id and answers with that session's whole subtree, already priced.
 *
 * Pricing lives here rather than in the browser for a second reason: the
 * catalogue and the model-name resolution are the same code the tests exercise,
 * and duplicating them across the boundary would let the two drift.
 */
import { readFileSync } from 'node:fs'
import { createCatalogue, priceUsage } from './pricing.js'
import { dshHome, loadIndex, treeOf, usageOfTree } from './scan.js'

export const name = 'dsh-cost-tab'

/**
 * The catalogue ships with the package so a first run prices immediately and
 * offline. It is models.dev data, which is what DSH's own cost surfaces use, so
 * the two agree rather than disagreeing by a few cents.
 */
let catalogue
function loadCatalogue() {
  if (catalogue !== undefined) return catalogue
  const url = new URL('./prices.json', import.meta.url)
  catalogue = createCatalogue(JSON.parse(readFileSync(url, 'utf8')))
  return catalogue
}

/** Send a JSON body without caching, so a reopened panel re-reads the logs. */
function json(body) {
  return Response.json(body, { headers: { 'cache-control': 'no-store' } })
}

function fail(code, message) {
  return json({ ok: false, error: { code, message } })
}

/** A session id from a request body, accepting the `session-` prefix too. */
function sessionIdOf(body) {
  if (body === null || typeof body !== 'object') return undefined
  const id = body.sessionId
  if (typeof id !== 'string' || id === '') return undefined
  return id.startsWith('session-') ? id.slice('session-'.length) : id
}

/**
 * Price one session tree and shape the answer for the panel.
 *
 * The per-session breakdown is kept because "including every subagent" is only
 * useful if the reader can see which subagents those were.
 */
async function describe(sessionId) {
  const index = await loadIndex(dshHome())
  const entries = treeOf(index, sessionId)
  if (entries.length === 0) {
    return { ok: true, value: { found: false, sessionId } }
  }

  const { usage, perSession, skipped } = await usageOfTree(index, entries)
  const priced = priceUsage(loadCatalogue(), usage)

  const own = entries.find((entry) => entry.session.id === sessionId)?.session
  const children = entries.filter((entry) => entry.session.id !== sessionId)

  // Group priced lines back onto the session that produced them, so each row of
  // the subagent table carries its own money instead of an apportioned share.
  // Each model row also carries its own token split, the rate it was billed at,
  // and how that rate was reached: a gateway route priced from a vendor card
  // should say which card, so a reader can tell a quote from an inference.
  const costBySession = new Map()
  const modelsBySession = new Map()
  for (const entry of entries) {
    const rows = perSession.get(entry.session.id)
    if (rows === undefined || rows.length === 0) continue
    const slice = priceUsage(loadCatalogue(), rows)
    costBySession.set(entry.session.id, slice.usd)
    const models = new Map()
    for (const line of slice.lines) {
      const key = `${line.provider}\u0000${line.model}`
      const existing = models.get(key)
      if (existing === undefined) {
        models.set(key, {
          provider: line.provider,
          model: line.model,
          cost: line.cost,
          requests: 1,
          tokens: { ...line.bucket },
          // Same key, same resolution: one lookup per model, so these are stable.
          via: line.via,
          confidence: line.confidence,
          resolvedProvider: line.resolvedProvider,
          resolvedModel: line.resolvedModel,
          rate: line.rate,
          peakRequests: line.peak ? 1 : 0,
          offPeakRequests: line.peak ? 0 : 1,
        })
      } else {
        existing.cost += line.cost
        existing.requests++
        // Peak is decided per request from its own timestamp, so a model used
        // across the boundary carries both counts instead of one wrong flag.
        existing.peakRequests += line.peak ? 1 : 0
        existing.offPeakRequests += line.peak ? 0 : 1
        for (const field of Object.keys(existing.tokens)) {
          existing.tokens[field] += line.bucket[field] ?? 0
        }
      }
    }
    modelsBySession.set(entry.session.id, [...models.values()])
  }

  const tokensOf = (id) => {
    const rows = perSession.get(id) ?? []
    const total = { uncached: 0, cacheRead: 0, cacheWrite: 0, output: 0 }
    for (const row of rows) {
      for (const field of Object.keys(total)) total[field] += row.bucket[field] ?? 0
    }
    return total
  }

  return {
    ok: true,
    value: {
      found: true,
      sessionId,
      // The session's own spend, and the whole tree including every descendant.
      own: {
        id: sessionId,
        cost: costBySession.get(sessionId) ?? 0,
        tokens: tokensOf(sessionId),
        requests: perSession.get(sessionId)?.length ?? 0,
        models: modelsBySession.get(sessionId) ?? [],
        createdAt: own?.createdAt,
        title: own?.title,
      },
      tree: {
        cost: priced.usd,
        subagentCost: children.reduce((sum, entry) => sum + (costBySession.get(entry.session.id) ?? 0), 0),
        subagents: children.map((entry) => ({
          id: entry.session.id,
          depth: entry.depth,
          origin: entry.session.origin,
          // A forked child replays history the parent already paid for, so it is
          // listed for completeness but contributes nothing to the total. The
          // flag lets the panel say that instead of showing an unexplained zero.
          seeded: entry.session.isSeeded === true,
          cost: costBySession.get(entry.session.id) ?? 0,
          tokens: tokensOf(entry.session.id),
          requests: perSession.get(entry.session.id)?.length ?? 0,
          models: modelsBySession.get(entry.session.id) ?? [],
        })),
        sessions: entries.length,
        requests: priced.totalRequests,
      },
      // Requests the catalogue could not price, so the panel can name them
      // instead of quietly showing a smaller total.
      misses: priced.misses,
      seeded: skipped,
    },
  }
}

export function apply(ctx) {
  ctx.inject(['connection'], (scope) => {
    const connection = scope.get('connection')
    const register = typeof connection?.fetch?.register === 'function'
      ? connection.fetch.register.bind(connection.fetch)
      : undefined
    if (register === undefined) return

    const route = async (request) => {
      let body
      try {
        body = await request.json()
      } catch {
        return fail('dsh-cost-tab/bad-request', 'body is not JSON')
      }
      const sessionId = sessionIdOf(body)
      if (sessionId === undefined) {
        return fail('dsh-cost-tab/bad-request', 'missing sessionId')
      }
      try {
        return json(await describe(sessionId))
      } catch (error) {
        return fail('dsh-cost-tab/failed', error instanceof Error ? error.message : String(error))
      }
    }

    scope.effect(
      () => register({ path: '/api/dsh-cost-tab/session', methods: ['POST'], requestBody: 'buffered', fetch: route }),
      'dsh-cost-tab: session route',
    )
  })
}
