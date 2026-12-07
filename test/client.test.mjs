import { test } from 'node:test'
import assert from 'node:assert/strict'

/**
 * The browser bundle is not a module: it calls `window.__ModuleLoader__.load`
 * with a factory. These tests stand in for the loader so the registration
 * contract and the rendered output can be checked without a browser.
 *
 * The React stand-in keeps enough semantics to be meaningful: state persists
 * across renders, a state update schedules another render, and an effect runs
 * only when its dependency list changes. A naive version that re-runs every
 * effect on every render would loop the panel's fetch forever and hide exactly
 * the bugs these tests exist to catch.
 */

const realSetInterval = globalThis.setInterval
const realClearInterval = globalThis.clearInterval

/**
 * Run `fn` with the panel's polling timer stubbed out.
 *
 * The stub is installed only for the duration of one render, then restored:
 * replacing `setInterval` process-wide would also starve the test runner's own
 * timers and hang the whole file.
 */
async function withStubbedTimers(fn) {
  const intervals = []
  globalThis.setInterval = (callback, ms) => {
    const handle = { callback, ms, cleared: false }
    intervals.push(handle)
    return handle
  }
  globalThis.clearInterval = (handle) => {
    const entry = intervals.find((candidate) => candidate === handle)
    if (entry) entry.cleared = true
  }
  try {
    return { result: await fn(intervals), intervals }
  } finally {
    globalThis.setInterval = realSetInterval
    globalThis.clearInterval = realClearInterval
  }
}

function harness() {
  const slots = []
  const memo = []
  const deps = []
  const cleanups = []
  let cursor = 0
  let dirty = false

  const React = {
    createElement: (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat() }),
    Fragment: 'Fragment',
    useState(init) {
      const index = cursor++
      if (slots[index] === undefined) slots[index] = typeof init === 'function' ? init() : init
      return [slots[index], (value) => {
        slots[index] = typeof value === 'function' ? value(slots[index]) : value
        dirty = true
      }]
    },
    useEffect(fn, list) {
      const index = cursor++ - 1
      const previous = deps[index]
      const changed = previous === undefined || list === undefined
        || list.length !== previous.length
        || list.some((entry, at) => !Object.is(entry, previous[at]))
      if (!changed) return
      cleanups[index]?.()
      cleanups[index] = fn()
      deps[index] = list
    },
    // Memoized like React: an identity that survives renders while its deps
    // hold. Without this every render would hand `load` a new identity, re-run
    // the mount effect, and stack a second poll timer — a harness artifact that
    // looks exactly like a plugin bug.
    useMemo(fn, list) {
      const index = cursor++
      const previous = memo[index]
      const changed = previous === undefined || list === undefined
        || list.length !== previous.list.length
        || list.some((entry, at) => !Object.is(entry, previous.list[at]))
      if (changed) memo[index] = { value: fn(), list }
      return memo[index].value
    },
    useCallback(fn, list) {
      const index = cursor++
      const previous = memo[index]
      const changed = previous === undefined || list === undefined
        || list.length !== previous.list.length
        || list.some((entry, at) => !Object.is(entry, previous.list[at]))
      if (changed) memo[index] = { value: fn, list }
      return memo[index].value
    },
  }

  /**
   * Render until the component stops scheduling work, which is how a browser
   * settles: each pass that changed state triggers the next.
   */
  const render = async (component, props, limit = 6) => {
    // The panel polls while mounted; a real interval would keep the test
    // process alive for 20 seconds per render.
    const { result, intervals } = await withStubbedTimers(async () => {
      let out
      for (let pass = 0; pass < limit; pass++) {
        cursor = 0
        dirty = false
        out = component(props)
        // Let any promise started by an effect settle before deciding to stop.
        // setTimeout, not setInterval: an interval here would repeat forever and
        // keep the test process alive.
        await new Promise((resolve) => setTimeout(resolve, 5))
        if (!dirty) break
      }
      return out
    })
    return { element: result, intervals }
  }

  return { React, render }
}

/** The bundle's own dictionaries, so tests never keep a second copy. */
let DICTIONARIES = { zh: {}, en: {} }
let currentLocale = 'zh'

/** Load the bundle under a fake loader and return its exports. */
async function loadBundle(React) {
  let captured
  globalThis.window = {
    __ModuleLoader__: { load({ id, factory }) { captured = { id, exports: factory(() => React) } } },
  }
  await import(`file://${new URL('../lib/client.js', import.meta.url).pathname}?v=${Math.random()}`)
  DICTIONARIES = captured.exports.dictionaries
  return captured
}

/** Run apply() against a stub slots/locale service and return what it registered. */
function applyWithStubs(exports) {
  const registered = []
  const effects = []
  let panel
  const ctx = {
    effect(fn, label) { effects.push(label); return fn() },
    locale: {
      register(namespace, dictionaries) {
        registered.push(['locale.register', namespace, Object.keys(dictionaries)])
        return () => {}
      },
      // A real translator resolves keys against the active language, so the
      // stub must too: returning the bare key would hide every label.
      // Behaves like the host's translator: resolves the key against the
      // active language, and fills {placeholders}. Returning the bare key would
      // hide every label the tests are meant to read.
      bind: (namespace) => (key, values) => {
        const dictionary = currentLocale === 'zh' ? DICTIONARIES.zh : DICTIONARIES.en
        const template = dictionary?.[key] ?? key
        if (values === undefined) return template
        return template.replace(/\{(\w+)\}/g, (whole, name) => (values[name] === undefined ? whole : String(values[name])))
      },
    },
    slots: {
      inject(owner, fn) { registered.push(['slots.inject', owner]); return fn() },
      register(options, component) {
        registered.push(['slots.register', options])
        panel = component
        return () => {}
      },
    },
  }
  exports.apply(ctx)
  return { registered, effects, panel }
}

/** Every visible string in a rendered tree, in order. */
function stringsOf(node, out = []) {
  if (node === null || node === undefined) return out
  if (typeof node === 'string' || typeof node === 'number') { out.push(String(node)); return out }
  if (Array.isArray(node)) { node.forEach((child) => stringsOf(child, out)); return out }
  if (typeof node === 'object') {
    if (node.children) stringsOf(node.children, out)
    if (node.props?.children) stringsOf(node.props.children, out)
  }
  return out
}

/** Every `title` attribute in a rendered tree: what a hover would show. */
function titlesOf(node, out = []) {
  if (node === null || node === undefined || typeof node !== 'object') return out
  if (Array.isArray(node)) { node.forEach((child) => titlesOf(child, out)); return out }
  const title = node.props?.title
  if (typeof title === 'string') out.push(title)
  if (node.children) titlesOf(node.children, out)
  if (node.props?.children) titlesOf(node.props.children, out)
  return out
}

const PROPS = (sessionId = 'abc') => ({
  sessionId,
  useProjection: () => undefined,
  locale: { getLocale: () => ({ active: 'zh' }) },
})

const PAYLOAD = {
  found: true,
  sessionId: 'abc',
  own: {
    cost: 2.7498,
    requests: 265,
    tokens: { uncached: 1000, cacheRead: 90000, cacheWrite: 0, output: 5000 },
    models: [{
      provider: 'magpie',
      model: 'group/deepseek-v4.1-flash-cn',
      cost: 2.7498,
      requests: 265,
      tokens: { uncached: 1000, cacheRead: 90000, cacheWrite: 0, output: 5000 },
      via: 'catalogue',
      confidence: 'medium',
      resolvedProvider: 'deepseek',
      resolvedModel: 'deepseek-v4.1-flash',
      rate: { miss: 0.3, out: 1.2, hit: 0.03, write: 0.3 },
      peakRequests: 265,
      offPeakRequests: 0,
    }],
  },
  tree: {
    cost: 10.4077,
    subagentCost: 7.6578,
    sessions: 15,
    requests: 1555,
    subagents: [{
      id: 'child-1',
      depth: 1,
      origin: 'subagent',
      cost: 0.3096,
      requests: 55,
      tokens: { uncached: 10, cacheRead: 20, cacheWrite: 0, output: 30 },
      models: [{ provider: 'magpie', model: 'group/deepseek-v4.1-flash-cn', cost: 0.3096, requests: 55 }],
    }],
  },
  misses: [{ provider: 'router', model: 'dp', reason: 'no-entry', tokens: {} }],
  seeded: [],
}

/** Point fetch at a canned host answer for one test. */
function serve(body) {
  globalThis.fetch = async () => ({ json: async () => body })
}

test('the bundle registers one 费用 tab in conversation.view', async () => {
  const { React } = harness()
  const captured = await loadBundle(React)
  assert.equal(captured.id, 'dsh-cost-tab')

  const { registered, panel } = applyWithStubs(captured.exports)
  const view = registered.find(([kind]) => kind === 'slots.register')
  assert.ok(view, 'nothing was registered')
  const options = view[1]
  assert.equal(options.name, 'conversation.view')
  assert.equal(options.id, 'session-cost')
  // Between 上下文 (20) and 编队 (30), so it groups with the insight tabs.
  assert.equal(options.order, 25)
  assert.equal(typeof panel, 'function')
})

test('the tab label resolves through the locale service, not a literal', async () => {
  const { React } = harness()
  const captured = await loadBundle(React)
  const { registered } = applyWithStubs(captured.exports)

  const dictionaries = registered.find(([kind]) => kind === 'locale.register')
  assert.deepEqual(dictionaries[2].sort(), ['en', 'zh'])

  const options = registered.find(([kind]) => kind === 'slots.register')[1]
  // The stub translator resolves against the real dictionary, so a Chinese
  // label proves the tab reads it rather than carrying a hardcoded string.
  assert.equal(options.label(), '费用')

  currentLocale = 'en'
  assert.equal(options.label(), 'Cost')
})

test('the panel renders the tree total, the split, and every subagent', async () => {
  currentLocale = 'zh'
  const { React, render } = harness()
  const captured = await loadBundle(React)
  serve({ ok: true, value: PAYLOAD })

  const { panel } = applyWithStubs(captured.exports)
  const strings = stringsOf((await render(panel, PROPS())).element).join(' | ')

  assert.match(strings, /本会话花费/)
  assert.match(strings, /含当前智能体及全部层级的子 Agent/)
  // The whole-tree total, this agent's share, and the subagent share.
  assert.match(strings, /¥71\.81/)
  assert.match(strings, /¥18\.97/)
  assert.match(strings, /¥52\.84/)
  // The subagent row carries its own money and its model.
  assert.match(strings, /child-1/)
  assert.match(strings, /¥2\.14/)
  assert.match(strings, /group\/deepseek-v4\.1-flash-cn/)
  // An unpriced model is named rather than hidden.
  assert.match(strings, /router \/ dp/)
  assert.match(strings, /价格表里没有这个模型/)
  // Token classes are labelled: a dictionary read that bypassed the translator
  // would render the word "undefined" here instead of a label.
  assert.doesNotMatch(strings, /undefined/)
  assert.match(strings, /未缓存输入/)
  assert.match(strings, /缓存读取/)
  assert.match(strings, /输出/)
})

test('a session with no usage says so instead of showing a bare zero', async () => {
  const { React, render } = harness()
  const captured = await loadBundle(React)
  serve({
    ok: true,
    value: { found: true, own: { cost: 0, requests: 0 }, tree: { cost: 0, requests: 0, subagents: [], sessions: 1 }, misses: [], seeded: [] },
  })

  const { panel } = applyWithStubs(captured.exports)
  assert.match(stringsOf((await render(panel, PROPS())).element).join(' | '), /还没有产生模型调用/)
})

test('a host error is reported with a retry, not an empty panel', async () => {
  const { React, render } = harness()
  const captured = await loadBundle(React)
  serve({ ok: false, error: { message: 'boom' } })

  const { panel } = applyWithStubs(captured.exports)
  const strings = stringsOf((await render(panel, PROPS())).element).join(' | ')
  assert.match(strings, /统计失败/)
  assert.match(strings, /boom/)
  assert.match(strings, /重试/)
})

test('a missing log is reported as not found', async () => {
  const { React, render } = harness()
  const captured = await loadBundle(React)
  serve({ ok: true, value: { found: false } })

  const { panel } = applyWithStubs(captured.exports)
  assert.match(stringsOf((await render(panel, PROPS('gone'))).element).join(' | '), /没有找到这个会话的日志/)
})

test('an English locale renders English labels', async () => {
  const { React, render } = harness()
  const captured = await loadBundle(React)
  serve({ ok: true, value: PAYLOAD })

  const { panel } = applyWithStubs(captured.exports)
  currentLocale = 'en'
  const props = { sessionId: 'abc', useProjection: () => undefined, locale: { getLocale: () => ({ active: 'en' }) } }
  const strings = stringsOf((await render(panel, props)).element).join(' | ')
  assert.match(strings, /This session cost/)
  assert.match(strings, /Includes this agent and every level of subagent/)
  // English shows dollars, Chinese shows yuan.
  assert.match(strings, /\$10\.41/)
})

test('the panel starts exactly one poll timer per mount', async () => {
  const { React, render } = harness()
  const captured = await loadBundle(React)
  serve({ ok: true, value: PAYLOAD })

  const { panel } = applyWithStubs(captured.exports)
  const { intervals } = await render(panel, PROPS())
  assert.ok(intervals.length > 0, 'the panel never started a poll timer')
  // One per mount, not one per render: an accumulating timer would re-request
  // the host on every state change.
  assert.equal(intervals.length, 1)
})

test('a host without useProjection still renders instead of blanking', async () => {
  currentLocale = 'zh'
  const { React, render } = harness()
  const captured = await loadBundle(React)
  serve({ ok: true, value: PAYLOAD })

  const { panel } = applyWithStubs(captured.exports)
  // An older slot contract may not pass the selector at all. The panel must
  // still render, and must not skip a hook to get there. `t` comes from the
  // wrapper, so it is not part of these props.
  const props = { sessionId: 'abc', locale: { getLocale: () => ({ active: 'zh' }) } }
  const strings = stringsOf((await render(panel, props)).element).join(' | ')
  assert.match(strings, /本会话花费/)
  assert.match(strings, /¥71\.81/)
})

test('a projection that throws does not blank the tab', async () => {
  currentLocale = 'zh'
  const { React, render } = harness()
  const captured = await loadBundle(React)
  serve({ ok: true, value: PAYLOAD })

  const { panel } = applyWithStubs(captured.exports)
  const props = {
    sessionId: 'abc',
    // A projection the plugin does not understand: reading it must not throw
    // out of render.
    useProjection: () => ({ counts: undefined }),
    locale: { getLocale: () => ({ active: 'zh' }) },
  }
  const strings = stringsOf((await render(panel, props)).element).join(' | ')
  assert.match(strings, /本会话花费/)
})

test('the subagent card counts only the children, not the whole tree', async () => {
  currentLocale = 'zh'
  const { React, render } = harness()
  const captured = await loadBundle(React)
  serve({ ok: true, value: PAYLOAD })

  const { panel } = applyWithStubs(captured.exports)
  const strings = stringsOf((await render(panel, PROPS())).element).join(' | ')
  // The fixture's tree holds 1555 requests, of which the child owns 55. Showing
  // 1555 on the subagent card would read as the children's count.
  assert.match(strings, /1 个会话 · 55 次请求/)
  assert.doesNotMatch(strings, /1 个会话 · 1,555 次请求/)
})

test('token counts are abbreviated to the magnitude they are read at', async () => {
  currentLocale = 'zh'
  const { React, render } = harness()
  const captured = await loadBundle(React)
  // Sixteen million cache reads, as a long session actually reports them.
  serve({
    ok: true,
    value: {
      ...PAYLOAD,
      own: { ...PAYLOAD.own, tokens: { uncached: 199_424, cacheRead: 16_740_992, cacheWrite: 0, output: 51_110 } },
      tree: { ...PAYLOAD.tree, subagents: [] },
    },
  })

  const { panel } = applyWithStubs(captured.exports)
  const element = (await render(panel, PROPS())).element
  const strings = stringsOf(element).join(' | ')

  // A million-scale figure is understood at a glance; digit-separated it has to
  // be counted.
  assert.match(strings, /缓存读取 16\.7M/)
  assert.match(strings, /未缓存输入 199K/)
  assert.match(strings, /输出 51\.1K/)
  // The exact figure is still there, on hover.
  assert.doesNotMatch(strings, /16,740,992/)
  assert.ok(titlesOf(element).includes('缓存读取 16,740,992'))
  // Request counts stay exact: they are small enough to mean something as-is.
  assert.match(strings, /265 次请求/)
})

test('the current agent\'s model row shows its own token split', async () => {
  currentLocale = 'zh'
  const { React, render } = harness()
  const captured = await loadBundle(React)
  serve({ ok: true, value: PAYLOAD })

  const { panel } = applyWithStubs(captured.exports)
  const strings = stringsOf((await render(panel, PROPS())).element).join(' | ')

  // The subagent rows always showed tokens; the current agent's model table did
  // not, which read as "this session has no token figures at all" whenever the
  // session ran on a single model. The card above renders the same figures, so
  // counting proves the model row is a second, independent occurrence rather
  // than the card's output being mistaken for it.
  const occurrences = strings.split('缓存读取 90K').length - 1
  assert.equal(occurrences, 2, 'the model row should repeat the split the card shows')
  assert.match(strings, /未缓存输入 1K/)
  assert.match(strings, /输出 5K/)
})

test('a model row names the card it was billed against, and that card\'s rate', async () => {
  currentLocale = 'zh'
  const { React, render } = harness()
  const captured = await loadBundle(React)
  serve({ ok: true, value: PAYLOAD })

  const { panel } = applyWithStubs(captured.exports)
  const strings = stringsOf((await render(panel, PROPS())).element).join(' | ')

  // The route name is not in any catalogue; the money comes from a vendor card.
  // Saying which card, and how confidently, is the difference between a figure
  // the reader can judge and one they have to trust.
  assert.match(strings, /按型号匹配到官方价 · 中置信/)
  assert.match(strings, /按 deepseek-v4\.1-flash 计价/)
  // The rate is on screen, so the cost column can be checked by hand. Yuan at
  // 6.9: 0.3 → 2.07, 0.03 → 0.21, 1.2 → 8.28.
  assert.match(strings, /输入 2\.07 · 缓存读 0\.21 · 输出 8\.28 元\/百万 Token/)
  // Peak pricing is per request, and this model's requests all billed at peak.
  assert.match(strings, /其中 265 次峰时（×2）/)
})

test('a Chinese interface shows yuan even without a locale prop', async () => {
  currentLocale = 'zh'
  const { React, render } = harness()
  const captured = await loadBundle(React)
  serve({ ok: true, value: PAYLOAD })

  const { panel } = applyWithStubs(captured.exports)
  // Only the translator is supplied, as the real slot does.
  const props = { sessionId: 'abc', useProjection: () => undefined }
  const strings = stringsOf((await render(panel, props)).element).join(' | ')
  assert.match(strings, /¥71\.81/)
  assert.doesNotMatch(strings, /\$71\.81/)
})
