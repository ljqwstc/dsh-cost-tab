/**
 * Browser half of dsh-cost-tab: the 费用 tab.
 *
 * It registers one entry in `conversation.view`, the slot that already holds
 * Chat, Trajectory, Files, Context, Fleet, and Git, and renders that session's
 * bill. Every number comes from the host route; this file formats and lays out.
 */
window.__ModuleLoader__.load({
  id: 'dsh-cost-tab',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useState, useEffect, useMemo, useCallback } = React

    // Relative on purpose: the host mounts the app under its own base path, and
    // a leading slash would escape it.
    const ENDPOINT = 'api/dsh-cost-tab/session'

    /** Stands in for an absent projection selector, keeping hook calls stable. */
    const NO_PROJECTION = () => undefined

    /** DeepSeek publishes CNY; the catalogue is USD. This is only for display. */
    const CNY_PER_USD = 6.9

    const zh = {
      tab: '费用',
      title: '本会话花费',
      subtitle: '含当前智能体及全部层级的子 Agent',
      total: '合计',
      own: '当前 Agent',
      subagents: '子 Agent',
      loading: '正在统计…',
      failed: '统计失败',
      retry: '重试',
      notFound: '没有找到这个会话的日志',
      noUsage: '这个会话还没有产生模型调用',
      requests: '次请求',
      sessions: '个会话',
      tokens: 'Token',
      uncached: '未缓存输入',
      cacheRead: '缓存读取',
      cacheWrite: '缓存写入',
      output: '输出',
      model: '模型',
      cost: '费用',
      via: '计价依据',
      peak: '高峰',
      offPeak: '谷时',
      misses: '以下模型查不到价格，未计入合计',
      seeded: '已跳过 {n} 个 fork 会话（继承的历史不重复计费）',
      rate: '每百万 Token',
      noSubagents: '这个会话没有子 Agent',
      forked: 'fork（历史已计费，不重复计入）',
      depth: '第 {n} 层',
      reference: '参考价',
      unpriced: '未定价',
      ambiguous: '多个候选价，无法确定',
      noEntry: '价格表里没有这个模型',
      candidates: '{n} 个候选',
      viaExact: '价目表精确匹配',
      viaProviderAlias: '同供应商别名',
      viaCatalogue: '按型号匹配到官方价',
      viaFamily: '按型号前缀推断',
      billedAs: '按 {model} 计价',
      rateMiss: '输入',
      rateHit: '缓存读',
      rateWrite: '缓存写',
      rateOut: '输出',
      rateUnit: '元/百万 Token',
      rateUnitUsd: '美元/百万 Token',
      peakNote: '其中 {n} 次峰时（×2）',
      offPeakNote: '{n} 次谷时',
      confidenceHigh: '高置信',
      confidenceMedium: '中置信',
      confidenceLow: '低置信',
      deepseekNote: 'DeepSeek 价目为谷时价；北京时间工作日 9–12、14–18 点按 2 倍计费。',
      cnyNote: '人民币按 1 美元 = {rate} 元换算。',
    }

    const en = {
      tab: 'Cost',
      title: 'This session cost',
      subtitle: 'Includes this agent and every level of subagent',
      total: 'Total',
      own: 'This agent',
      subagents: 'Subagents',
      loading: 'Adding it up…',
      failed: 'Could not read the cost',
      retry: 'Retry',
      notFound: 'No log found for this session',
      noUsage: 'This session has not called a model yet',
      requests: 'requests',
      sessions: 'sessions',
      tokens: 'Tokens',
      uncached: 'Uncached input',
      cacheRead: 'Cache read',
      cacheWrite: 'Cache write',
      output: 'Output',
      model: 'Model',
      cost: 'Cost',
      via: 'Priced by',
      peak: 'Peak',
      offPeak: 'Off-peak',
      misses: 'These models have no price and are left out of the total',
      seeded: 'Skipped {n} forked session(s); inherited history is not billed twice',
      rate: 'Per million tokens',
      noSubagents: 'This session has no subagents',
      forked: 'fork (history already billed, not counted twice)',
      depth: 'depth {n}',
      reference: 'Reference price',
      unpriced: 'Unpriced',
      ambiguous: 'Several candidate rates, cannot choose',
      noEntry: 'This model is not in the price book',
      candidates: '{n} candidates',
      viaExact: 'Exact catalogue match',
      viaProviderAlias: 'Same-provider alias',
      viaCatalogue: 'Matched to the official model',
      viaFamily: 'Inferred from the model family',
      billedAs: 'Billed as {model}',
      rateMiss: 'Input',
      rateHit: 'Cache read',
      rateWrite: 'Cache write',
      rateOut: 'Output',
      rateUnit: 'CNY per million tokens',
      rateUnitUsd: 'USD per million tokens',
      peakNote: '{n} of these at peak (×2)',
      offPeakNote: '{n} off-peak',
      confidenceHigh: 'high confidence',
      confidenceMedium: 'medium confidence',
      confidenceLow: 'low confidence',
      deepseekNote: 'DeepSeek list prices are off-peak; Beijing weekday 09:00–12:00 and 14:00–18:00 bill at double.',
      cnyNote: 'Yuan is converted at 1 USD = {rate} CNY.',
    }

    /** Pick a dictionary from the host locale, without depending on its service. */
    function dictionaryFor(locale) {
      const active = typeof locale?.getLocale === 'function' ? locale.getLocale()?.active : undefined
      return active === 'zh' ? zh : en
    }

    function fill(template, values) {
      return template.replace(/\{(\w+)\}/g, (whole, key) => (values[key] === undefined ? whole : String(values[key])))
    }

    /** Thousands separators, for counts that stay small: requests and sessions. */
    function count(value) {
      if (typeof value !== 'number' || !Number.isFinite(value)) return '—'
      return value.toLocaleString('en-US')
    }

    /**
     * A token count at the magnitude it is actually read at.
     *
     * Sixteen million tokens is a shape, not a figure: `16,740,992` has to be
     * counted digit by digit, while `16.7M` is understood at a glance. Two
     * significant digits match DSH's own context meter, so the two surfaces
     * read alike. Requests and session counts stay exact — they are small
     * enough to be meaningful digit for digit, and rounding them would be a
     * loss rather than a courtesy.
     */
    function compact(value) {
      if (typeof value !== 'number' || !Number.isFinite(value)) return '—'
      const units = ['', 'K', 'M', 'B', 'T']
      let scaled = value
      let unit = 0
      while (scaled >= 1000 && unit < units.length - 1) {
        scaled /= 1000
        unit += 1
      }
      if (unit === 0) return String(value)
      const shown = scaled >= 100 ? Math.round(scaled) : Math.round(scaled * 10) / 10
      // 999,950 tokens rounds to `1000K`, which reads worse than `1M`.
      if (shown >= 1000 && unit < units.length - 1) {
        return `${Math.round((scaled / 1000) * 10) / 10}${units[unit + 1]}`
      }
      return `${shown}${units[unit]}`
    }

    /**
     * Money at a magnitude that stays legible. A session costing a third of a
     * cent should not render as $0.00, which reads as free.
     */
    function money(usd, currency) {
      if (typeof usd !== 'number' || !Number.isFinite(usd)) return '—'
      const value = currency === 'cny' ? usd * CNY_PER_USD : usd
      const symbol = currency === 'cny' ? '¥' : '$'
      if (value === 0) return `${symbol}0`
      if (value >= 1) return `${symbol}${value.toFixed(2)}`
      if (value >= 0.01) return `${symbol}${value.toFixed(4)}`
      return `${symbol}${value.toPrecision(3)}`
    }

    const styles = {
      root: {
        display: 'flex',
        flexDirection: 'column',
        gap: '16px',
        padding: '16px',
        height: '100%',
        overflowY: 'auto',
        fontSize: '13px',
        lineHeight: 1.5,
        color: 'var(--dsw-alias-text-primary, inherit)',
      },
      head: { display: 'flex', alignItems: 'baseline', gap: '10px', flexWrap: 'wrap' },
      totalValue: { fontSize: '26px', fontWeight: 600, letterSpacing: '-0.01em' },
      muted: { color: 'var(--dsw-alias-text-secondary, #888)', fontSize: '12px' },
      cards: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(150px, 1fr))', gap: '10px' },
      card: {
        border: '1px solid var(--dsw-alias-border-subtle, rgba(128,128,128,0.22))',
        borderRadius: '8px',
        padding: '10px 12px',
        display: 'flex',
        flexDirection: 'column',
        gap: '4px',
        minWidth: 0,
      },
      cardLabel: { fontSize: '11px', color: 'var(--dsw-alias-text-secondary, #888)' },
      cardValue: { fontSize: '17px', fontWeight: 600 },
      section: { display: 'flex', flexDirection: 'column', gap: '8px' },
      sectionTitle: { fontSize: '12px', fontWeight: 600, color: 'var(--dsw-alias-text-secondary, #888)' },
      table: { width: '100%', borderCollapse: 'collapse', fontSize: '12px' },
      th: {
        textAlign: 'left',
        fontWeight: 600,
        padding: '6px 8px',
        borderBottom: '1px solid var(--dsw-alias-border-subtle, rgba(128,128,128,0.22))',
        color: 'var(--dsw-alias-text-secondary, #888)',
        whiteSpace: 'nowrap',
      },
      thRight: { textAlign: 'right' },
      td: {
        padding: '6px 8px',
        borderBottom: '1px solid var(--dsw-alias-border-subtle, rgba(128,128,128,0.12))',
        verticalAlign: 'top',
      },
      tdRight: { textAlign: 'right', fontVariantNumeric: 'tabular-nums', whiteSpace: 'nowrap' },
      mono: { fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace', fontSize: '11px', wordBreak: 'break-all' },
      badge: {
        display: 'inline-block',
        padding: '0 5px',
        borderRadius: '4px',
        fontSize: '10px',
        border: '1px solid var(--dsw-alias-border-subtle, rgba(128,128,128,0.3))',
        color: 'var(--dsw-alias-text-secondary, #888)',
        marginLeft: '4px',
        whiteSpace: 'nowrap',
      },
      notice: {
        border: '1px solid var(--dsw-alias-border-subtle, rgba(128,128,128,0.22))',
        borderRadius: '8px',
        padding: '10px 12px',
        fontSize: '12px',
        display: 'flex',
        flexDirection: 'column',
        gap: '6px',
      },
      button: {
        alignSelf: 'flex-start',
        border: '1px solid var(--dsw-alias-border-subtle, rgba(128,128,128,0.3))',
        borderRadius: '6px',
        padding: '4px 10px',
        fontSize: '12px',
        background: 'transparent',
        color: 'inherit',
        cursor: 'pointer',
      },
      empty: { padding: '32px 0', textAlign: 'center', color: 'var(--dsw-alias-text-secondary, #888)' },
    }

    /**
     * One row per token class, so the total can be checked by eye.
     *
     * Each figure is abbreviated to the magnitude it is read at, with the exact
     * count in the `title`, so the glanceable number never costs the precise
     * one: hovering `16.7M` still shows `缓存读取 16,740,992`.
     */
    function tokenRows(tokens, t) {
      const fields = [
        ['uncached', tokens?.uncached],
        ['cacheRead', tokens?.cacheRead],
        ['cacheWrite', tokens?.cacheWrite],
        ['output', tokens?.output],
      ].filter(([, value]) => typeof value === 'number' && value > 0)
      if (fields.length === 0) return null
      const children = []
      fields.forEach(([key, value], index) => {
        if (index > 0) children.push(' · ')
        children.push(h('span', {
          key,
          title: `${t(key)} ${count(value)}`,
          // A label and its figure are one reading: break between classes, never
          // between 缓存读取 and 16.7M.
          style: { whiteSpace: 'nowrap' },
        }, `${t(key)} ${compact(value)}`))
      })
      return h('div', { style: { ...styles.muted, marginTop: '2px' } }, children)
    }

    function viaLabel(t, line) {
      const map = {
        exact: t('viaExact'),
        'provider-alias': t('viaProviderAlias'),
        catalogue: t('viaCatalogue'),
        family: t('viaFamily'),
      }
      return map[line.via] ?? line.via
    }

    function confidenceLabel(t, confidence) {
      const map = { high: t('confidenceHigh'), medium: t('confidenceMedium'), low: t('confidenceLow') }
      return map[confidence] ?? confidence
    }

    /**
     * One model's rate card, in the currency the panel is showing.
     *
     * `rate` is USD per million tokens, the unit every catalogue quotes. Showing
     * it in yuan too keeps the row's money checkable by hand: multiply the token
     * count by the figure on screen and the same number comes back.
     */
    function rateRow(rate, currency, t) {
      if (rate === undefined || rate === null) return null
      const factor = currency === 'cny' ? CNY_PER_USD : 1
      const at = (usd) => {
        const value = usd * factor
        if (value === 0) return '0'
        // Sub-cent rates are real (a cache read at $0.003), so they keep their
        // precision instead of rounding to a free-looking 0.00.
        if (value >= 0.01) return value.toFixed(2)
        return value.toPrecision(2)
      }
      const parts = [
        `${t('rateMiss')} ${at(rate.miss)}`,
        `${t('rateHit')} ${at(rate.hit)}`,
        `${t('rateOut')} ${at(rate.out)}`,
      ]
      if (typeof rate.write === 'number' && rate.write !== rate.miss) {
        parts.push(`${t('rateWrite')} ${at(rate.write)}`)
      }
      return h('div', { style: styles.muted },
        `${parts.join(' · ')} ${currency === 'cny' ? t('rateUnit') : t('rateUnitUsd')}`)
    }

    /**
     * How a route name became a rate, and which rate.
     *
     * A gateway id like `group/deepseek-v4.1-flash-cn` is not in any catalogue,
     * so the money behind it comes from a vendor card reached by matching the
     * model name. That is an inference, and it is shown as one: the basis, the
     * confidence, and the exact model whose card was applied.
     */
    function resolutionNote(model, t) {
      if (model.via === undefined && model.resolvedModel === undefined) return null
      const basis = model.via === undefined
        ? ''
        : `${viaLabel(t, model)}${model.confidence === undefined ? '' : ` · ${confidenceLabel(t, model.confidence)}`}`
      // Only worth naming the card when it differs from what the log recorded:
      // an exact hit bills as the model the route already names.
      const differs = typeof model.resolvedModel === 'string'
        && model.resolvedModel !== model.model
      const billed = differs ? fill(t('billedAs'), { model: model.resolvedModel }) : ''
      const text = [basis, billed].filter((part) => part !== '').join(' · ')
      return text === '' ? null : h('div', { style: styles.muted }, text)
    }

    /** How many of a model's requests billed at the DeepSeek peak rate. */
    function peakNote(model, t) {
      const peak = typeof model.peakRequests === 'number' ? model.peakRequests : 0
      const off = typeof model.offPeakRequests === 'number' ? model.offPeakRequests : 0
      if (peak === 0 && off === 0) return null
      // Peak is per request, so a model used across the boundary carries both
      // counts. Saying so is the difference between an explained figure and a
      // doubled one that looks like an error.
      const parts = []
      if (peak > 0) parts.push(fill(t('peakNote'), { n: count(peak) }))
      if (off > 0) parts.push(fill(t('offPeakNote'), { n: count(off) }))
      return h('div', { style: styles.muted }, parts.join(' · '))
    }

    /**
     * One model's pricing detail: how it was matched, its rate, and its peak
     * split.
     *
     * Shared by the model table and by a single-model subagent row, so a subagent
     * on one model says exactly as much about its money as one on two.
     */
    function modelDetail(model, t, currency) {
      return [
        resolutionNote(model, t),
        rateRow(model.rate, currency, t),
        peakNote(model, t),
      ].filter((node) => node !== null)
    }

    /**
     * The models behind one session's money, with the resolution that priced them.
     *
     * Each row carries its own token split and its own rate, so the figure in the
     * cost column can be checked against what is on screen rather than taken on
     * faith.
     */
    function modelTable(models, t, currency) {
      if (!Array.isArray(models) || models.length === 0) return null
      return h('table', { style: styles.table },
        h('thead', null,
          h('tr', null,
            h('th', { style: styles.th }, t('model')),
            h('th', { ...styles.th, ...styles.thRight }, t('cost')))),
        h('tbody', null,
          models.map((model, index) => h('tr', { key: `${model.provider}/${model.model}/${index}` },
            h('td', { style: styles.td },
              h('div', { style: styles.mono }, model.model),
              h('div', { style: styles.muted },
                `${model.provider} · ${count(model.requests)} ${t('requests')}`),
              modelDetail(model, t, currency),
              tokenRows(model.tokens, t)),
            h('td', { ...styles.td, ...styles.tdRight }, money(model.cost, currency))))))
    }

    /** Every subagent, each with its own money and token split. */
    function subagentSection(subagents, t, currency) {
      const rows = subagents.map((agent) => {
        const models = Array.isArray(agent.models) ? agent.models : []
        return h('tr', { key: agent.id },
          h('td', { style: styles.td },
            h('div', { style: styles.mono },
              agent.id,
              agent.depth > 1 ? h('span', { style: styles.badge }, fill(t('depth'), { n: agent.depth })) : null),
            agent.origin !== undefined ? h('div', { style: styles.muted }, agent.origin) : null,
            agent.seeded === true
              ? h('div', { style: styles.muted }, t('forked'))
              : null,
            // With one model the row's own cost already says the same number, so
            // only break it into a nested table when there is more than one. The
            // pricing detail is shown either way: a single-model row should still
            // say which card priced it and at what rate.
            models.length > 1
              ? modelTable(models, t, currency)
              : models.length === 1
                ? h(React.Fragment, null,
                  h('div', { ...styles.muted, ...styles.mono }, models[0].model),
                  modelDetail(models[0], t, currency))
                : null,
            tokenRows(agent.tokens, t)),
          h('td', { ...styles.td, ...styles.tdRight }, money(agent.cost ?? 0, currency)))
      })

      return h('div', { style: styles.section },
        h('div', { style: styles.sectionTitle }, t('subagents')),
        subagents.length === 0
          ? h('div', { style: styles.muted }, t('noSubagents'))
          : h('table', { style: styles.table },
            h('thead', null,
              h('tr', null,
                h('th', { style: styles.th }, t('model')),
                h('th', { ...styles.th, ...styles.thRight }, t('cost')))),
            h('tbody', null, rows)))
    }

    /** Models the price book could not answer, with the reason for each. */
    function missNotice(misses, t) {
      return h('div', { style: styles.notice },
        h('div', null, t('misses')),
        misses.map((miss, index) => {
          const reason = miss.reason === 'ambiguous'
            ? t('ambiguous')
            : miss.reason === 'no-entry' ? t('noEntry') : t('unpriced')
          const candidates = typeof miss.candidates === 'number'
            ? ` (${fill(t('candidates'), { n: miss.candidates })})`
            : ''
          return h('div', { key: `${miss.provider}/${miss.model}/${index}`, style: styles.mono },
            `${miss.provider} / ${miss.model} — ${reason}${candidates}`)
        }))
    }

    function CostPanel(props) {
      // `props.t` is the host-bound translator; the locale object is the
      // fallback for a host that passes one but not the other.
      const t = typeof props.t === 'function' ? props.t : dictionaryFor(props.locale)
      const sessionId = typeof props.sessionId === 'string' ? props.sessionId : ''
      const [state, setState] = useState({ status: 'loading' })
      // The slot does not guarantee a `locale` prop, so the active language is
      // read from the translator itself: `t('tab')` is 费用 in Chinese and Cost
      // in English. Falling back to props.locale would show dollars to a
      // Chinese interface.
      const [currency] = useState(() => {
        const active = typeof props.locale?.getLocale === 'function' ? props.locale.getLocale()?.active : undefined
        if (active === 'zh' || active === 'en') return active === 'zh' ? 'cny' : 'usd'
        return typeof props.t === 'function' && props.t('tab') === '费用' ? 'cny' : 'usd'
      })

      /**
       * Fetch the bill.
       *
       * `quiet` keeps the previous numbers on screen while a refresh is in
       * flight: a session that is still talking would otherwise flash
       * "正在统计…" on every turn, and the total would appear to reset.
       */
      const load = useCallback((quiet = false) => {
        if (sessionId === '') {
          setState({ status: 'ready', value: { found: false } })
          return () => {}
        }
        if (!quiet) setState({ status: 'loading' })
        let cancelled = false
        fetch(ENDPOINT, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ sessionId }),
        })
          .then((response) => response.json())
          .then((body) => {
            if (cancelled) return
            if (body?.ok === true) setState({ status: 'ready', value: body.value })
            else setState({ status: 'error', message: body?.error?.message ?? '' })
          })
          .catch((error) => {
            if (!cancelled) setState({ status: 'error', message: error instanceof Error ? error.message : '' })
          })
        return () => { cancelled = true }
      }, [sessionId])

      useEffect(() => load(), [load])

      /**
       * Keep the number live while the session is working.
       *
       * The tab is usually opened mid-conversation, so a figure frozen at open
       * time is wrong within one turn. The turn counter is the cheapest durable
       * signal: it advances when a turn starts and when one ends, which is
       * exactly when the bill changed.
       *
       * `useProjection` is a hook, so it is called unconditionally at the top of
       * every render. Wrapping it in try/catch would let a throw skip the hooks
       * after it and blank the tab, so an absent projection is handled by the
       * selector returning nothing instead.
       */
      const useProjection = typeof props.useProjection === 'function' ? props.useProjection : NO_PROJECTION
      const timeline = useProjection('contextTimeline')
      const turns = typeof timeline?.counts?.turns === 'number' ? timeline.counts.turns : null
      const [seenTurns, setSeenTurns] = useState(null)
      useEffect(() => {
        if (turns === null) return
        if (seenTurns === null) { setSeenTurns(turns); return }
        if (turns === seenTurns) return
        setSeenTurns(turns)
        load(true)
      }, [turns, seenTurns, load])

      // A session that is running keeps writing, so poll gently while visible.
      // The panel is only mounted for the active tab, so this stops when the
      // reader looks elsewhere.
      useEffect(() => {
        const timer = setInterval(() => load(true), 20000)
        return () => clearInterval(timer)
      }, [load])

      if (state.status === 'loading') {
        return h('div', { style: styles.root }, h('div', { style: styles.empty }, t('loading')))
      }
      if (state.status === 'error') {
        return h('div', { style: styles.root },
          h('div', { style: styles.empty },
            h('div', null, t('failed')),
            state.message !== '' ? h('div', { style: { ...styles.muted, marginTop: '6px' } }, state.message) : null,
            h('button', { type: 'button', style: { ...styles.button, margin: '12px auto 0' }, onClick: load }, t('retry'))))
      }

      const value = state.value ?? {}
      if (value.found !== true) {
        return h('div', { style: styles.root }, h('div', { style: styles.empty }, t('notFound')))
      }

      const own = value.own ?? {}
      const tree = value.tree ?? {}
      const misses = Array.isArray(value.misses) ? value.misses : []
      const seeded = Array.isArray(value.seeded) ? value.seeded : []
      const subagents = Array.isArray(tree.subagents) ? tree.subagents : []
      const hasUsage = (tree.requests ?? 0) > 0

      return h('div', { style: styles.root },
        // The headline: one number for the whole tree.
        h('div', { style: styles.head },
          h('div', null,
            h('div', { style: styles.cardLabel }, t('title')),
            h('div', { style: styles.totalValue }, money(tree.cost ?? 0, currency)),
            h('div', { style: styles.muted }, t('subtitle')))),

        !hasUsage
          ? h('div', { style: styles.empty }, t('noUsage'))
          : h(React.Fragment, null,
            h('div', { style: styles.cards },
              h('div', { style: styles.card },
                h('div', { style: styles.cardLabel }, t('own')),
                h('div', { style: styles.cardValue }, money(own.cost ?? 0, currency)),
                h('div', { style: styles.muted }, `${count(own.requests ?? 0)} ${t('requests')}`),
                tokenRows(own.tokens, t)),
              h('div', { style: styles.card },
                h('div', { style: styles.cardLabel }, t('subagents')),
                h('div', { style: styles.cardValue }, money(tree.subagentCost ?? 0, currency)),
                h('div', { style: styles.muted },
                  // Only the children's own requests: the tree total includes
                  // this agent, and repeating it here reads as a child count.
                  `${count(subagents.length)} ${t('sessions')} · ${count(subagents.reduce((sum, agent) => sum + (agent.requests ?? 0), 0))} ${t('requests')}`))),

            // The current agent's own models.
            Array.isArray(own.models) && own.models.length > 0
              ? h('div', { style: styles.section },
                h('div', { style: styles.sectionTitle }, t('own')),
                modelTable(own.models, t, currency))
              : null,

            subagentSection(subagents, t, currency)),

        // Anything the price book could not answer, named rather than hidden.
        misses.length > 0 ? missNotice(misses, t) : null,

        seeded.length > 0
          ? h('div', { style: styles.muted }, fill(t('seeded'), { n: seeded.length }))
          : null,

        h('div', { style: styles.muted }, t('deepseekNote')),

        currency === 'cny'
          ? h('div', { style: styles.muted }, fill(t('cnyNote'), { rate: CNY_PER_USD }))
          : null)
    }

    return {
      inject: ['slots', 'locale'],
      // Exposed so tests read the same labels the plugin ships.
      dictionaries: { zh, en },
      apply(ctx) {
        // The tab label is resolved by the host from the locale dictionaries, so
        // it follows the interface language instead of being frozen to one.
        const dictionaries = { zh, en }
        ctx.effect(() => ctx.locale.register('dsh-cost-tab', dictionaries), 'dsh-cost-tab: dictionaries')
        const t = ctx.locale.bind('dsh-cost-tab')

        // The slot does not guarantee a `locale` prop, so the bound translator is
        // handed down explicitly. Without it the tab label follows the interface
        // language while the panel falls back to English.
        const Panel = (props) => CostPanel({ ...props, t })

        ctx.slots.inject('conversation.view', () => ctx.slots.register({
          name: 'conversation.view',
          id: 'session-cost',
          // Between 上下文 (20) and 编队 (30), so it sits with the other
          // session-insight tabs rather than at the end.
          order: 25,
          locale: 'dsh-cost-tab',
          label: () => t('tab'),
        }, Panel))
      },
    }
  },
})
