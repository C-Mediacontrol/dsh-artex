/**
 * Client half: a main-area Conversation view with an ARTEX-style exploration
 * graph (layered DAG of cards, pan / zoom / draggable nodes, minimap), the ten
 * detail tabs (会话 / 总览 / 探索链路 / 播报板 / 发现 / 复测 / 测试资产 /
 * 资产覆盖图 / 拦截审批 / 报告) and a compact right-Sidebar panel. Hand-written
 * HTML cards + SVG edges because a dynamic client bundle resolves only baseline
 * modules.
 */
window.__ModuleLoader__.load({
  id: '@local/dsh-explore',
  factory(require) {
    const React = require('react')
    const h = React.createElement

    const TAB_ID = '@local/dsh-explore/tab'
    const VIEW_ID = 'dsh-explore'
    const KIND = 'explore'
    const POLL_MS = 2000

    const ink = 'var(--dsw-alias-text-primary, CanvasText)'
    const muted = 'var(--dsw-alias-text-secondary, GrayText)'
    const line = 'var(--dsw-alias-border-subtle, rgba(127,127,127,0.28))'
    const raised = 'var(--dsw-alias-surface-raised, rgba(127,127,127,0.08))'
    const surface = 'var(--dsw-alias-surface-base, #ffffff)'
    const accent = 'var(--dsw-alias-accent, #4d8dff)'

    // ── Status vocabulary ────────────────────────────────────────────────────
    // Mirrors src/status.js (the Host is the single source of truth). This
    // file is zero-dependency with no Tailwind, so each tone carries concrete
    // CSS colors instead of utility classes; `rose` stays the only solid tone,
    // reserved for critical severity.
    const TONES = {
      neutral: { bg: 'rgba(127,127,127,0.15)', text: 'var(--dsw-alias-text-secondary, #525252)', border: 'rgba(127,127,127,0.28)' },
      blue: { bg: 'rgba(59,130,246,0.15)', text: '#2563eb', border: 'rgba(59,130,246,0.28)' },
      green: { bg: 'rgba(34,197,94,0.15)', text: '#16a34a', border: 'rgba(34,197,94,0.28)' },
      amber: { bg: 'rgba(245,158,11,0.15)', text: '#d97706', border: 'rgba(245,158,11,0.28)' },
      red: { bg: 'rgba(239,68,68,0.15)', text: '#dc2626', border: 'rgba(239,68,68,0.28)' },
      rose: { bg: '#f43f5e', text: '#ffffff', border: '#f43f5e' },
      violet: { bg: 'rgba(139,92,246,0.15)', text: '#7c3aed', border: 'rgba(139,92,246,0.28)' },
      slate: { bg: 'rgba(100,116,139,0.15)', text: '#475569', border: 'rgba(100,116,139,0.28)' },
    }

    /** Domain → value → [Chinese label, tone]; values are fixed by the spec. */
    const CLIENT_STATUS = {
      task: {
        created: ['已创建', 'slate'], queued: ['排队中', 'amber'], running: ['运行中', 'blue'],
        paused: ['已暂停', 'amber'], done: ['已完成', 'green'], failed: ['失败', 'red'], timeout: ['超时', 'red'],
      },
      intent: {
        open: ['待领', 'slate'], running: ['执行中', 'blue'], paused: ['已暂停', 'amber'],
        done: ['已完成', 'green'], blocked: ['执行出错', 'red'], exhausted: ['预算耗尽', 'violet'],
        stopped: ['已停止', 'slate'], deleted: ['已删除', 'slate'],
      },
      goal: {
        open: ['进行中', 'blue'], met: ['已达成', 'green'],
        // The snapshot projects a proven goal to `met`, but the graph keeps the
        // node's raw `proven`, so both spellings must resolve to the same word
        // instead of leaking a raw key into a card or a badge.
        proven: ['已达成', 'green'],
        asserted: ['未证实', 'amber'], abandoned: ['已放弃', 'slate'],
      },
      // `info` is not in src/status.js (it only tones four levels); the client
      // accepts it because profiles may declare it and the findings filter
      // offers it, so it renders as a neutral "信息" badge instead of raw text.
      severity: {
        critical: ['严重', 'rose'], high: ['高危', 'red'], medium: ['中危', 'amber'],
        low: ['低危', 'blue'], info: ['信息', 'neutral'],
      },
      finding: {
        pending: ['待处理', 'amber'], in_progress: ['处理中', 'blue'], confirmed: ['已确认', 'red'],
        triaged: ['已处理', 'green'], fixed: ['已修复', 'green'], false_positive: ['误报', 'slate'],
        ignored: ['忽略', 'slate'], duplicate: ['重复', 'slate'], risk_accepted: ['风险接受', 'violet'],
      },
      approval: {
        pending: ['待审批', 'amber'], allowed: ['已允许', 'green'], denied: ['已拒绝', 'red'], timeout: ['已超时', 'slate'],
      },
      execution: {
        not_started: ['尚未执行', 'slate'], awaiting_result: ['等待结果', 'blue'],
        not_executed: ['未执行', 'slate'], succeeded: ['执行成功', 'green'], failed: ['执行失败', 'red'], unknown: ['结果未知', 'amber'],
      },
      retest: {
        pending: ['待执行', 'slate'], running: ['执行中', 'blue'], completed: ['已完成', 'green'],
        failed: ['失败', 'red'], stopped: ['已停止', 'slate'],
      },
      // '' is a real state (no verdict saved yet), not an unknown fallback.
      verdict: {
        '': ['未保存', 'neutral'],
        reproduced: ['仍可复现', 'red'], fixed: ['已修复', 'green'], inconclusive: ['无法确认', 'amber'],
      },
      fact: { confirmed: ['已确认', 'green'], dismissed: ['已否定', 'slate'], origin: ['起点', 'slate'] },
      hint: { active: ['待采纳', 'violet'], consumed: ['已采纳', 'slate'] },
      digest: { active: ['生效中', 'green'], superseded: ['已替代', 'slate'] },
    }

    /** Ten detail tabs; every tab is switchable, data for most lands later. */
    const TABS = [
      { id: 'sessions', label: '会话' },
      { id: 'overview', label: '总览' },
      { id: 'graph', label: '探索链路' },
      { id: 'broadcast', label: '播报板' },
      { id: 'findings', label: '发现' },
      { id: 'retests', label: '复测' },
      { id: 'assets', label: '测试资产' },
      { id: 'coverage', label: '资产覆盖图' },
      { id: 'approvals', label: '拦截审批' },
      { id: 'report', label: '报告' },
    ]

    /** Tab opened on entry: ARTEX opens on the session console, not the graph. */
    const DEFAULT_TAB = 'sessions'

    /** Chinese label for one domain value; unknown values echo themselves. */
    function statusLabel(domain, value) {
      return CLIENT_STATUS[domain]?.[value]?.[0] ?? String(value ?? '')
    }

    /** Tone name for one domain value; unknown values fall back to neutral. */
    function statusTone(domain, value) {
      return CLIENT_STATUS[domain]?.[value]?.[1] ?? 'neutral'
    }

    /**
     * Status text of one graph card.
     *
     * A graph node carries two different vocabularies: a goal's proof state
     * (`proven` / `asserted`) and a finding's severity (`high` / …). Printing
     * `node.state`/`node.severity` raw is what surfaced "proven" and "high" as
     * untranslated keys in the cards, so each kind resolves through its domain.
     * @param {object} node - snapshot graph node.
     * @returns {string} Chinese label, or '' when the node carries no state.
     */
    function graphCardStatus(node) {
      const kind = typeof node?.kind === 'string' ? node.kind : ''
      if (kind === 'finding') {
        const severity = node?.severity ?? node?.state ?? ''
        return severity === '' ? '' : statusLabel('severity', severity)
      }
      const state = node?.state ?? ''
      if (state === '') return ''
      // goal / intent / fact / hint / digest share a client domain table; a kind
      // without one echoes its own value instead of inventing a word for it.
      return CLIENT_STATUS[kind]?.[state] ? statusLabel(kind, state) : String(state)
    }

    /**
     * Kind candidates for an asset / scope editor.
     *
     * This file cannot read the active profile, so the only honest sources are
     * kinds the task already carries: the snapshot's coverage lanes (the
     * profile's declared kinds), the task's scope rows and the asset rows on
     * screen. A hard-coded `file/module/dependency/doc/section` list would push
     * one profile's vocabulary into every other profile's editor.
     * @param {...Array<string>} lists - observed kind lists.
     * @returns {string[]} distinct non-empty kinds, sorted.
     */
    function kindCandidates(...lists) {
      const seen = new Set()
      for (const list of lists) {
        for (const value of Array.isArray(list) ? list : []) {
          const kind = String(value ?? '').trim()
          if (kind !== '') seen.add(kind)
        }
      }
      return [...seen].sort((left, right) => left.localeCompare(right))
    }

    /** Entity kinds already visible in the snapshot (coverage lanes carry them). */
    function snapshotKinds(snap) {
      const lanes = snap?.coverage?.byKind
      return Array.isArray(lanes) ? lanes.map((lane) => lane?.kind) : []
    }

    /**
     * Domain-aware state badge: dot + Chinese label, tinted by tone.
     * Unknown domains/values render the raw key with the neutral tone.
     * @param {{domain: string, value: string}} props - status coordinates.
     * @returns {object} badge element.
     */
    function StatusBadge(props) {
      const { domain, value } = props
      const tone = statusTone(domain, value)
      const style = TONES[tone] ?? TONES.neutral
      return h('span', {
        title: `${domain}: ${value ?? ''}`,
        style: {
          display: 'inline-flex',
          alignItems: 'center',
          gap: '6px',
          borderRadius: '6px',
          border: `1px solid ${style.border}`,
          padding: '1px 8px',
          fontSize: '11px',
          fontWeight: 600,
          lineHeight: '18px',
          background: style.bg,
          color: style.text,
          whiteSpace: 'nowrap',
          flexShrink: 0,
        },
      },
      h('span', { style: { width: '6px', height: '6px', borderRadius: '50%', background: 'currentColor', flexShrink: 0 } }),
      statusLabel(domain, value))
    }

    const styles = {
      body: {
        height: '100%',
        overflow: 'auto',
        padding: '12px 14px 20px',
        color: ink,
        fontSize: '12px',
        lineHeight: '1.5',
        boxSizing: 'border-box',
      },
      header: { display: 'flex', alignItems: 'baseline', gap: '8px', marginBottom: '4px' },
      title: { fontSize: '13px', fontWeight: '600' },
      target: { color: muted, wordBreak: 'break-all', marginBottom: '10px' },
      card: { border: `1px solid ${line}`, borderRadius: '8px', padding: '10px 12px', marginBottom: '10px', background: raised },
      row: { display: 'flex', justifyContent: 'space-between', gap: '10px', marginBottom: '4px' },
      label: { color: muted },
      list: { margin: 0, padding: 0, listStyle: 'none' },
      item: { padding: '4px 0', borderTop: `1px dashed ${line}` },
      empty: { color: muted, padding: '6px 0' },
      badge: { borderRadius: '999px', padding: '0 8px', fontSize: '11px', border: `1px solid ${line}` },
      bar: { height: '6px', borderRadius: '999px', background: line, overflow: 'hidden', marginTop: '6px' },
      barFill: { height: '100%', background: accent },
      sectionTitle: { fontWeight: '600', marginBottom: '6px' },
    }

    function badge(text) {
      return h('span', { style: styles.badge }, text)
    }

    function row(label, value) {
      return h('div', { style: styles.row }, h('span', { style: styles.label }, label), h('span', null, String(value)))
    }

    /**
     * Poll the task snapshot. `reload` forces an immediate refetch without
     * waiting for the next tick, so a task-detail write (goal/constraint/scope)
     * is reflected at once.
     * @param {string} sessionId - session whose task is shown.
     * @returns {{snap: object|null, error: string, reload: Function}} snapshot state.
     */
    function useSnapshot(sessionId) {
      const [snap, setSnap] = React.useState(null)
      const [error, setError] = React.useState('')
      const [tick, setTick] = React.useState(0)
      React.useEffect(() => {
        let cancelled = false
        let timer = null
        const load = async () => {
          try {
            const response = await fetch(
              '/dsh-explore/api/snapshot?sessionId=' + encodeURIComponent(sessionId),
              { headers: { accept: 'application/json' }, cache: 'no-store' },
            )
            if (!response.ok) throw new Error('HTTP ' + response.status)
            const data = await response.json()
            if (!cancelled) {
              setSnap(data)
              setError('')
            }
          } catch (exc) {
            // A poll failure keeps the last good snapshot (spec §4.3).
            if (!cancelled) setError(String((exc && exc.message) || exc))
          }
          if (!cancelled) timer = setTimeout(load, POLL_MS)
        }
        load()
        return () => {
          cancelled = true
          if (timer) clearTimeout(timer)
        }
      }, [sessionId, tick])
      const reload = React.useCallback(() => setTick((value) => value + 1), [])
      return { snap, error, reload }
    }

    /** One shared geometry for every header control, so baselines match. */
    const CONTROL_BUTTON_STYLE = {
      height: '28px',
      padding: '0 10px',
      borderRadius: '6px',
      border: `1px solid ${line}`,
      background: 'transparent',
      color: ink,
      fontSize: '12px',
      lineHeight: '1',
      boxSizing: 'border-box',
      display: 'inline-flex',
      alignItems: 'center',
      justifyContent: 'center',
      whiteSpace: 'nowrap',
      flexShrink: 0,
    }

    /**
     * Pause / resume / stop. Returns a fragment (no wrapper, no margins) so
     * callers own placement; every caller puts them on a `alignItems:center`
     * flex row next to 历史.
     */
    function controlButtons(remote, sessionId, busy, setBusy, setError) {
      const run = async (cmd) => {
        setBusy(cmd)
        try {
          if (!remote || !remote.commands || typeof remote.commands.execute !== 'function') {
            throw new Error('命令通道不可用（remote.commands）')
          }
          await remote.commands.execute(sessionId, cmd, [])
          setError('')
        } catch (exc) {
          setError(String((exc && exc.message) || exc))
        } finally {
          setBusy('')
        }
      }
      const button = (label, cmd) => h('button', {
        key: cmd,
        type: 'button',
        disabled: busy !== '',
        onClick: () => { void run(cmd) },
        style: {
          ...CONTROL_BUTTON_STYLE,
          opacity: busy === '' ? 1 : 0.5,
          cursor: busy === '' ? 'pointer' : 'default',
        },
      }, busy === cmd ? '…' : label)
      return h(React.Fragment, null,
        button('暂停', '/explore pause'),
        button('继续', '/explore resume'),
        button('停止', '/explore stop'),
      )
    }

    /**
     * Header action cluster: pause / resume / stop plus 历史 in one flex row,
     * all sharing the 28px control height (same top and bottom edge).
     */
    function headerControls(remote, sessionId, busy, setBusy, setError, onHistory) {
      return h('div', { style: { display: 'flex', alignItems: 'center', gap: '6px', flexShrink: 0 } },
        controlButtons(remote, sessionId, busy, setBusy, setError),
        h('button', {
          key: 'history',
          type: 'button',
          title: '最近任务',
          onClick: onHistory,
          style: { ...CONTROL_BUTTON_STYLE, cursor: 'pointer' },
        }, '历史'),
      )
    }

    /** Tab pill: active tab lifts on the raised surface. */
    function tabStyle(active) {
      return {
        height: '28px',
        padding: '0 10px',
        borderRadius: '6px',
        border: `1px solid ${active ? line : 'transparent'}`,
        background: active ? surface : 'transparent',
        color: active ? ink : muted,
        fontSize: '12px',
        fontWeight: active ? 600 : 400,
        lineHeight: '1',
        boxSizing: 'border-box',
        display: 'inline-flex',
        alignItems: 'center',
        gap: '4px',
        whiteSpace: 'nowrap',
        flexShrink: 0,
        cursor: 'pointer',
        boxShadow: active ? '0 1px 2px rgba(0,0,0,0.16)' : 'none',
      }
    }

    /**
     * Count chip for the 拦截审批 tab.
     *
     * A pending approval is work waiting for a human, not a failure, so the chip
     * carries the same amber tone as the `approval.pending` badge. A solid red
     * count read as an error surfaced by the engine.
     */
    function pendingBadgeStyle() {
      const palette = TONES.amber
      return {
        minWidth: '16px',
        height: '16px',
        padding: '0 4px',
        borderRadius: '999px',
        background: palette.bg,
        border: `1px solid ${palette.border}`,
        color: palette.text,
        fontSize: '10px',
        fontWeight: 700,
        lineHeight: '1',
        display: 'inline-flex',
        alignItems: 'center',
        justifyContent: 'center',
      }
    }

    /** Right-Sidebar body: the compact list panel. */
    function ExploreBody(props) {
      props.useTabInfo()
      const { sessionId } = props
      const { snap, error } = useSnapshot(sessionId)
      const [busy, setBusy] = React.useState('')
      const [actionError, setActionError] = React.useState('')

      const children = []
      if (error) children.push(h('div', { key: 'error', style: { color: '#e5484d', marginBottom: '8px' } }, '读取任务快照失败：' + error))
      if (!snap) children.push(h('div', { key: 'loading', style: styles.empty }, '读取中…'))
      else if (!snap.task) {
        children.push(
          h('div', { key: 'empty', style: styles.empty }, '当前会话没有探索任务。'),
          h('div', { key: 'hint', style: styles.empty }, '在输入框执行 /explore start <目录> --goal "…" 创建任务。'),
        )
      } else {
        const task = snap.task
        children.push(
          h('div', { key: 'target', style: styles.target }, task.target),
          h('div', { key: 'meta', style: styles.card },
            h('div', { style: styles.header },
              h('span', { style: styles.title }, '任务'),
              h(StatusBadge, { domain: 'task', value: task.displayStatus ?? task.state }),
              badge(task.profile)),
            row('轮次', `${task.rounds} / ${task.budget.maxRounds}`),
            row('意图', `${snap.counts.intents} / ${task.budget.maxIntents}`),
            row('事实', snap.counts.facts),
            row('发现', snap.counts.findings),
            row('实体', snap.counts.entities),
            row('覆盖', `${snap.coverage.covered} / ${snap.coverage.total} ${snap.coverage.unit}`),
            h('div', { style: styles.bar },
              h('div', { style: { ...styles.barFill, width: `${Math.round(snap.coverage.ratio * 100)}%` } })),
            task.reportPath ? row('报告', task.reportPath) : null,
            task.stoppedReason ? row('结束原因', task.stoppedReason) : null,
          ),
          h('div', { key: 'controls', style: { display: 'flex', gap: '6px', marginBottom: '10px' } },
            controlButtons(props.remote, sessionId, busy, setBusy, setActionError)),
          actionError ? h('div', { key: 'actionError', style: { color: '#e5484d', marginBottom: '8px' } }, actionError) : null,
          h('div', { key: 'goals', style: styles.card },
            h('div', { style: styles.sectionTitle }, '目标'),
            snap.goals.length === 0
              ? h('div', { style: styles.empty }, '暂无目标')
              : h('ul', { style: styles.list }, snap.goals.map((goal) =>
                h('li', { key: goal.id, style: styles.item },
                  h('div', { style: styles.row },
                    h('span', { style: { minWidth: 0, wordBreak: 'break-word' } }, goal.text),
                    h(StatusBadge, { domain: 'goal', value: goal.state }))))),
          ),
          h('div', { key: 'todo', style: styles.card },
            h('div', { style: styles.sectionTitle }, '待办'),
            (snap.todo && snap.todo.length > 0)
              ? h('ul', { style: styles.list }, snap.todo.map((item, index) =>
                h('li', { key: index, style: styles.item }, String(item))))
              : h('div', { style: styles.empty }, '暂无待办'),
          ),
          h('div', { key: 'findings', style: styles.card },
            h('div', { style: styles.sectionTitle }, '发现'),
            snap.findings.length === 0
              ? h('div', { style: styles.empty }, '暂无发现')
              : h('ul', { style: styles.list }, snap.findings.slice().reverse().map((finding) =>
                h('li', { key: finding.id, style: styles.item },
                  h('div', { style: styles.row },
                    h('span', { style: { minWidth: 0, wordBreak: 'break-word' } }, finding.title),
                    h(StatusBadge, { domain: 'severity', value: finding.severity ?? 'info' }))))),
          ),
          h('div', { key: 'footer', style: { color: muted } },
            '自动刷新 · ' + new Date(snap.generatedAt).toLocaleTimeString()),
        )
      }
      return h('div', { style: styles.body }, children)
    }

    /** ARTEX-aligned card vocabulary. */
    const CARD_META = {
      goal: { label: '目标', color: '#10b981' },
      intent: { label: '意图', color: '#3b82f6' },
      fact: { label: '事实', color: '#f59e0b' },
      finding: { label: '发现', color: '#f43f5e' },
      hint: { label: '提示', color: '#8b5cf6' },
      entity: { label: '实体', color: '#06b6d4' },
      digest: { label: '压缩', color: '#14b8a6' },
    }

    const EDGE_COLORS = {
      spawns: '#10b981',
      derived_from: '#6366f1',
      yields: '#f59e0b',
      proves: '#ef4444',
      anchors: '#94a3b8',
    }

    const REL_LABELS = {
      spawns: '派生',
      derived_from: '意图链',
      yields: '产出',
      proves: '证明',
      anchors: '关联',
    }

    const CARD_W = 210
    const CARD_H = 88
    const COL_W = 320
    const ROW_H = 120

    function pushTo(map, key, value) {
      const list = map.get(key)
      if (list) list.push(value)
      else map.set(key, [value])
    }

    /**
     * Left-to-right layered DAG, ported from ARTEX: cycles break through a DFS,
     * layers come from the longest path along REAL edges (a chain of derived
     * intents and yielded facts reads left to right), and barycenter sweeps
     * order each column to reduce crossings.
     * @param {{nodes: Array<object>, edges: Array<object>}} graph - snapshot graph.
     * @returns {{positions: Map<string, {x: number, y: number}>, width: number, height: number}} layout.
     */
    function computeLayout(graph) {
      const order = graph.nodes.map((node) => node.id)
      const idset = new Set(order)
      const valid = graph.edges.filter((edge) => idset.has(edge.from) && idset.has(edge.to))
      const edgeKey = (from, to) => `${from}->${to}`

      const out = new Map()
      for (const edge of valid) pushTo(out, edge.from, edge.to)

      const seen = new Map()
      const back = new Set()
      for (const root of order) {
        if ((seen.get(root) ?? 0) !== 0) continue
        const stack = [{ id: root, index: 0 }]
        seen.set(root, 1)
        while (stack.length > 0) {
          const top = stack[stack.length - 1]
          const children = out.get(top.id) ?? []
          if (top.index >= children.length) {
            seen.set(top.id, 2)
            stack.pop()
            continue
          }
          const next = children[top.index]
          top.index += 1
          const state = seen.get(next) ?? 0
          if (state === 1) back.add(edgeKey(top.id, next))
          else if (state === 0) {
            seen.set(next, 1)
            stack.push({ id: next, index: 0 })
          }
        }
      }

      const dagSucc = new Map()
      const indeg = new Map(order.map((id) => [id, 0]))
      for (const edge of valid) {
        if (back.has(edgeKey(edge.from, edge.to))) continue
        pushTo(dagSucc, edge.from, edge.to)
        indeg.set(edge.to, (indeg.get(edge.to) ?? 0) + 1)
      }

      const layer = new Map(order.map((id) => [id, 0]))
      const queue = order.filter((id) => (indeg.get(id) ?? 0) === 0)
      for (let cursor = 0; cursor < queue.length; cursor += 1) {
        const id = queue[cursor]
        for (const next of dagSucc.get(id) ?? []) {
          layer.set(next, Math.max(layer.get(next) ?? 0, (layer.get(id) ?? 0) + 1))
          const remaining = (indeg.get(next) ?? 0) - 1
          indeg.set(next, remaining)
          if (remaining === 0) queue.push(next)
        }
      }

      const maxLayer = Math.max(0, ...layer.values())
      const columns = Array.from({ length: maxLayer + 1 }, () => [])
      for (const id of order) columns[layer.get(id) ?? 0].push(id)

      const columnOf = new Map()
      columns.forEach((ids, column) => ids.forEach((id) => columnOf.set(id, column)))
      const neighbours = new Map()
      for (const edge of valid) {
        const fromColumn = columnOf.get(edge.from)
        const toColumn = columnOf.get(edge.to)
        if (fromColumn === undefined || toColumn === undefined || Math.abs(fromColumn - toColumn) !== 1) continue
        pushTo(neighbours, edge.from, edge.to)
        pushTo(neighbours, edge.to, edge.from)
      }

      const sweep = (direction) => {
        const start = direction === 1 ? 1 : columns.length - 2
        const end = direction === 1 ? columns.length : -1
        for (let column = start; column !== end; column += direction) {
          const reference = column - direction
          const referenceIndex = new Map(columns[reference].map((id, position) => [id, position]))
          const scored = columns[column].map((id, position) => {
            const points = (neighbours.get(id) ?? [])
              .map((neighbour) => referenceIndex.get(neighbour))
              .filter((value) => value !== undefined)
            const barycenter = points.length > 0
              ? points.reduce((sum, value) => sum + value, 0) / points.length
              : position
            return { id, barycenter, position }
          })
          scored.sort((a, b) => a.barycenter - b.barycenter || a.position - b.position)
          columns[column] = scored.map((entry) => entry.id)
        }
      }
      for (let iteration = 0; iteration < 4; iteration += 1) {
        sweep(1)
        sweep(-1)
      }

      // ARTEX's layered layout can put one very wide layer into a single
      // column: a round that yields dozens of facts becomes a 5000px-tall
      // strip. Wrap a tall layer into sub-columns instead, so the chain keeps
      // a readable width/height ratio without hiding any node.
      const MAX_ROWS = 12
      const layerCols = columns.map((ids) => Math.max(1, Math.ceil(ids.length / MAX_ROWS)))
      const layerX = []
      let layerCursor = 0
      for (const count of layerCols) {
        layerX.push(layerCursor)
        layerCursor += count
      }
      const rowCount = Math.min(MAX_ROWS, Math.max(1, ...columns.map((ids) => ids.length)))
      const midline = ((rowCount - 1) * ROW_H) / 2
      const positions = new Map()
      columns.forEach((ids, column) => {
        ids.forEach((id, index) => {
          const sub = Math.floor(index / MAX_ROWS)
          const row = index % MAX_ROWS
          const rowsHere = Math.min(MAX_ROWS, ids.length - sub * MAX_ROWS)
          const startY = midline - ((rowsHere - 1) * ROW_H) / 2
          positions.set(id, {
            x: 80 + (layerX[column] + sub) * COL_W,
            y: 40 + startY + row * ROW_H,
          })
        })
      })
      const width = 80 + layerCursor * COL_W + CARD_W + 80
      const height = Math.max(560, 40 + rowCount * ROW_H + 80)
      return { positions, width, height }
    }

    /**
     * Interactive card graph: drag background to pan, wheel to zoom at the
     * cursor, drag a card to move it, minimap in the corner.
     */
    function GraphView(props) {
      const { graph } = props
      const containerRef = React.useRef(null)
      const dragRef = React.useRef(null)
      const offsetsRef = React.useRef(new Map())
      const viewRef = React.useRef({ x: 0, y: 0, k: 1 })
      const fittedRef = React.useRef('')
      const [size, setSize] = React.useState({ w: 1000, h: 640 })
      const [view, setView] = React.useState({ x: 0, y: 0, k: 1 })
      const [hover, setHover] = React.useState(null)
      const [selected, setSelected] = React.useState(null)
      const [edgeLabels, setEdgeLabels] = React.useState(() => {
        try {
          return window.localStorage.getItem('dsh-explore-edge-labels') !== '0'
        } catch {
          return true
        }
      })

      const toggleEdgeLabels = () => {
        setEdgeLabels((current) => {
          const next = !current
          try {
            window.localStorage.setItem('dsh-explore-edge-labels', next ? '1' : '0')
          } catch {
            // Storage may be unavailable; the toggle still works this session.
          }
          return next
        })
      }

      viewRef.current = view

      const signature = graph.nodes.map((node) => node.id).sort().join('|')
        + '#'
        + graph.edges.map((edge) => `${edge.from}>${edge.to}:${edge.relation}`).sort().join('|')
      const layout = React.useMemo(() => computeLayout(graph), [signature])

      const positionOf = (id) => {
        const base = layout.positions.get(id)
        if (!base) return null
        const offset = offsetsRef.current.get(id)
        return { x: base.x + (offset?.x ?? 0), y: base.y + (offset?.y ?? 0) }
      }

      React.useEffect(() => {
        const element = containerRef.current
        if (!element || typeof ResizeObserver === 'undefined') return undefined
        const observer = new ResizeObserver(() => {
          setSize({ w: element.clientWidth || 1000, h: element.clientHeight || 640 })
        })
        observer.observe(element)
        setSize({ w: element.clientWidth || 1000, h: element.clientHeight || 640 })
        return () => observer.disconnect()
      }, [])

      function fit(current = viewRef.current) {
        const nodes = graph.nodes
        if (nodes.length === 0) return
        let minX = Infinity
        let maxX = -Infinity
        let minY = Infinity
        let maxY = -Infinity
        for (const node of nodes) {
          const point = positionOf(node.id)
          if (!point) continue
          minX = Math.min(minX, point.x)
          maxX = Math.max(maxX, point.x + CARD_W)
          minY = Math.min(minY, point.y)
          maxY = Math.max(maxY, point.y + CARD_H)
        }
        const pad = 40
        const bw = Math.max(1, maxX - minX + pad * 2)
        const bh = Math.max(1, maxY - minY + pad * 2)
        const k = Math.min(2, Math.min((size.w - 40) / bw, (size.h - 40) / bh))
        const x = (size.w - bw * k) / 2 - (minX - pad) * k
        const y = (size.h - bh * k) / 2 - (minY - pad) * k
        setView({ x, y, k })
      }

      React.useEffect(() => {
        if (graph.nodes.length === 0 || fittedRef.current === props.taskId) return undefined
        const timer = setTimeout(() => {
          fit()
          fittedRef.current = props.taskId ?? ''
        }, 120)
        return () => clearTimeout(timer)
      }, [graph.nodes.length, props.taskId, size.w, size.h])

      // Native non-passive wheel listener: React's wheel handler is passive.
      React.useEffect(() => {
        const element = containerRef.current
        if (!element) return undefined
        const onWheel = (event) => {
          event.preventDefault()
          const rect = element.getBoundingClientRect()
          const current = viewRef.current
          const k = Math.min(3.2, Math.max(0.12, current.k * Math.exp(-event.deltaY * 0.0015)))
          const sx = event.clientX - rect.left
          const sy = event.clientY - rect.top
          const worldX = (sx - current.x) / current.k
          const worldY = (sy - current.y) / current.k
          setView({ x: sx - worldX * k, y: sy - worldY * k, k })
        }
        element.addEventListener('wheel', onWheel, { passive: false })
        return () => element.removeEventListener('wheel', onWheel)
      }, [])

      const worldPoint = (clientX, clientY) => {
        const rect = containerRef.current?.getBoundingClientRect()
        if (!rect) return { x: 0, y: 0 }
        const current = viewRef.current
        return {
          x: (clientX - rect.left - current.x) / current.k,
          y: (clientY - rect.top - current.y) / current.k,
        }
      }

      function onBackgroundDown(event) {
        if (event.button !== 0) return
        if (event.target.closest('[data-object-card]')) return
        const current = viewRef.current
        dragRef.current = {
          type: 'pan',
          sx: event.clientX,
          sy: event.clientY,
          ox: current.x,
          oy: current.y,
        }
        containerRef.current?.setPointerCapture(event.pointerId)
      }

      function onPointerMove(event) {
        const drag = dragRef.current
        if (!drag) return
        if (drag.type === 'pan') {
          setView({ x: drag.ox + (event.clientX - drag.sx), y: drag.oy + (event.clientY - drag.sy), k: viewRef.current.k })
          return
        }
        const point = worldPoint(event.clientX, event.clientY)
        offsetsRef.current.set(drag.id, {
          x: drag.baseX + (point.x - drag.startX),
          y: drag.baseY + (point.y - drag.startY),
        })
        setView({ ...viewRef.current })
      }

      function onPointerUp() {
        dragRef.current = null
      }

      function onCardDown(event, node) {
        if (event.button !== 0) return
        event.stopPropagation()
        const point = worldPoint(event.clientX, event.clientY)
        const offset = offsetsRef.current.get(node.id) ?? { x: 0, y: 0 }
        dragRef.current = {
          type: 'node',
          id: node.id,
          startX: point.x,
          startY: point.y,
          baseX: offset.x,
          baseY: offset.y,
        }
        event.currentTarget.setPointerCapture(event.pointerId)
      }

      const focus = hover ?? selected
      const neighbours = React.useMemo(() => {
        if (!focus) return null
        const set = new Set([focus])
        for (const edge of graph.edges) {
          if (edge.from === focus) set.add(edge.to)
          if (edge.to === focus) set.add(edge.from)
        }
        return set
      }, [focus, signature])

      const selectedNode = selected ? graph.nodes.find((node) => node.id === selected) : null
      const minimapW = 176
      const minimapH = 122
      const mapScale = Math.min(minimapW / layout.width, minimapH / layout.height)

      return h('div', {
        ref: containerRef,
        onPointerDown: onBackgroundDown,
        onPointerMove,
        onPointerUp,
        onPointerCancel: onPointerUp,
        style: {
          position: 'relative',
          flex: 1,
          minHeight: 0,
          overflow: 'hidden',
          cursor: dragRef.current?.type === 'pan' ? 'grabbing' : 'grab',
          backgroundImage: 'radial-gradient(circle, rgba(127,127,127,0.22) 1px, transparent 1px)',
          backgroundSize: '20px 20px',
          touchAction: 'none',
          userSelect: 'none',
        },
      },
      h('style', null, '@keyframes dshExplorePulse{0%{box-shadow:0 0 0 0 rgba(59,130,246,.55)}100%{box-shadow:0 0 0 8px rgba(59,130,246,0)}}'),
      h('div', {
        style: {
          position: 'absolute',
          left: 0,
          top: 0,
          transformOrigin: '0 0',
          transform: `translate(${view.x}px, ${view.y}px) scale(${view.k})`,
        },
      },
      h('svg', {
        width: layout.width,
        height: layout.height,
        style: { position: 'absolute', left: 0, top: 0, overflow: 'visible' },
      },
      h('defs', null,
        Object.entries(EDGE_COLORS).map(([rel, color]) => h('marker', {
          key: rel,
          id: `dsh-arrow-${rel}`,
          viewBox: '0 0 10 10',
          refX: 9,
          refY: 5,
          markerWidth: 7,
          markerHeight: 7,
          orient: 'auto-start-reverse',
        }, h('path', { d: 'M 0 0 L 10 5 L 0 10 z', fill: color })))),
      graph.edges.map((edge) => {
        const from = positionOf(edge.from)
        const to = positionOf(edge.to)
        if (!from || !to) return null
        const active = neighbours ? neighbours.has(edge.from) && neighbours.has(edge.to) : false
        const dimmed = neighbours !== null && !active
        const x1 = from.x + CARD_W
        const y1 = from.y + CARD_H / 2
        const x2 = to.x
        const y2 = to.y + CARD_H / 2
        const midX = (x1 + x2) / 2
        const midY = (y1 + y2) / 2
        const color = EDGE_COLORS[edge.relation] ?? '#94a3b8'
        return h(React.Fragment, { key: `${edge.from}>${edge.to}:${edge.relation}` },
          h('path', {
            d: `M ${x1} ${y1} C ${midX} ${y1}, ${midX} ${y2}, ${x2} ${y2}`,
            fill: 'none',
            stroke: color,
            strokeWidth: active ? 2.4 : 1.5,
            strokeOpacity: dimmed ? 0.12 : 0.6,
            markerEnd: `url(#dsh-arrow-${edge.relation})`,
          }),
          edgeLabels
            ? h('text', {
              x: midX,
              y: midY - 3,
              textAnchor: 'middle',
              fontSize: 9,
              fontWeight: 600,
              fill: color,
              opacity: dimmed ? 0.2 : 0.95,
              style: {
                pointerEvents: 'none',
                paintOrder: 'stroke',
                stroke: surface,
                strokeWidth: 3,
                strokeLinejoin: 'round',
                userSelect: 'none',
              },
            }, REL_LABELS[edge.relation] ?? edge.relation)
            : null,
        )
      }),
      ),
      graph.nodes.map((node) => {
        const point = positionOf(node.id)
        if (!point) return null
        const meta = CARD_META[node.kind] ?? CARD_META.fact
        const dimmed = neighbours !== null && !neighbours.has(node.id)
        const isSelected = selected === node.id
        return h('div', {
          key: node.id,
          'data-object-card': node.kind,
          onPointerDown: (event) => onCardDown(event, node),
          onPointerEnter: () => setHover(node.id),
          onPointerLeave: () => setHover(null),
          onClick: () => setSelected(isSelected ? null : node.id),
          style: {
            position: 'absolute',
            left: point.x,
            top: point.y,
            width: CARD_W,
            height: CARD_H,
            boxSizing: 'border-box',
            padding: '8px 10px',
            borderRadius: '10px',
            background: surface,
            border: `1px solid ${isSelected ? accent : line}`,
            boxShadow: isSelected ? `0 0 0 1px ${accent}` : '0 2px 8px rgba(0,0,0,0.10)',
            cursor: 'grab',
            opacity: dimmed ? 0.3 : 1,
            display: 'flex',
            flexDirection: 'column',
            gap: '4px',
            overflow: 'hidden',
          },
        },
        h('div', { style: { display: 'flex', alignItems: 'center', gap: '6px', flexShrink: 0 } },
          h('span', { style: { width: '8px', height: '8px', borderRadius: '3px', background: meta.color, flexShrink: 0 } }),
          h('span', { style: { fontSize: '11px', fontWeight: 600 } }, meta.label),
          node.state === 'running'
            ? h('span', {
              style: {
                width: '7px',
                height: '7px',
                borderRadius: '50%',
                background: '#3b82f6',
                animation: 'dshExplorePulse 1.4s ease-out infinite',
              },
            })
            : null,
          h('span', { style: { marginLeft: 'auto', fontSize: '10px', color: muted, whiteSpace: 'nowrap' } },
            graphCardStatus(node)),
        ),
        h('div', {
          style: {
            fontSize: '11.5px',
            lineHeight: '1.35',
            color: ink,
            display: '-webkit-box',
            WebkitLineClamp: 2,
            WebkitBoxOrient: 'vertical',
            overflow: 'hidden',
          },
        }, String(node.label ?? node.id)),
        h('div', { style: { marginTop: 'auto', fontSize: '10px', color: muted, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' } },
          node.kind === 'digest'
            ? `${node.memberCount ?? 0} 个节点被压缩`
            : String(node.id)),
        )
      }),
      ),
      h('div', {
        style: {
          position: 'absolute', left: 12, top: 12, display: 'flex', flexDirection: 'column', gap: '4px',
          fontSize: '11px', color: muted, background: raised, padding: '4px 8px', borderRadius: '6px',
          pointerEvents: 'none', maxWidth: '70%',
        },
      },
      h('div', { style: { display: 'flex', gap: '10px', flexWrap: 'wrap' } },
        Object.entries(CARD_META).map(([kind, meta]) =>
          h('span', { key: kind, style: { display: 'flex', alignItems: 'center', gap: '4px' } },
            h('span', { style: { width: '8px', height: '8px', borderRadius: '3px', background: meta.color } }),
            meta.label)),
      ),
      h('div', { style: { display: 'flex', gap: '10px', flexWrap: 'wrap', borderTop: `1px solid ${line}`, paddingTop: '4px' } },
        Object.entries(REL_LABELS).map(([rel, label]) =>
          h('span', { key: rel, style: { display: 'flex', alignItems: 'center', gap: '4px' } },
            h('span', { style: { width: '14px', height: '2px', borderRadius: '2px', background: EDGE_COLORS[rel] ?? '#94a3b8' } }),
            label)),
      ),
      ),
      h('div', { style: { position: 'absolute', right: 12, top: 12, display: 'flex', gap: '4px' }, onPointerDown: (event) => event.stopPropagation() },
        h('button', {
          key: 'labels',
          type: 'button',
          onClick: toggleEdgeLabels,
          title: '显示/隐藏连线备注',
          style: {
            border: `1px solid ${edgeLabels ? accent : line}`,
            borderRadius: '6px',
            background: surface,
            color: edgeLabels ? accent : ink,
            cursor: 'pointer',
            fontSize: '12px',
            padding: '2px 8px',
          },
        }, edgeLabels ? '备注 开' : '备注 关'),
        zoomButton('+', () => {
          const current = viewRef.current
          const k = Math.min(3.2, current.k * 1.2)
          const cx = size.w / 2
          const cy = size.h / 2
          const wx = (cx - current.x) / current.k
          const wy = (cy - current.y) / current.k
          setView({ x: cx - wx * k, y: cy - wy * k, k })
        }),
        zoomButton('−', () => {
          const current = viewRef.current
          const k = Math.max(0.12, current.k / 1.2)
          const cx = size.w / 2
          const cy = size.h / 2
          const wx = (cx - current.x) / current.k
          const wy = (cy - current.y) / current.k
          setView({ x: cx - wx * k, y: cy - wy * k, k })
        }),
        zoomButton('适应', () => fit()),
        zoomButton('1:1', () => setView({ x: 0, y: 0, k: 1 })),
      ),
      h('div', {
        style: {
          position: 'absolute', right: 12, bottom: 12, width: minimapW, height: minimapH,
          background: raised, border: `1px solid ${line}`, borderRadius: '8px', overflow: 'hidden', cursor: 'pointer',
        },
        onPointerDown: (event) => event.stopPropagation(),
        onClick: (event) => {
          const rect = event.currentTarget.getBoundingClientRect()
          const worldX = (event.clientX - rect.left) / mapScale
          const worldY = (event.clientY - rect.top) / mapScale
          const current = viewRef.current
          setView({ x: size.w / 2 - worldX * current.k, y: size.h / 2 - worldY * current.k, k: current.k })
        },
      },
      h('svg', { width: minimapW, height: minimapH },
        graph.nodes.map((node) => {
          const point = positionOf(node.id)
          if (!point) return null
          const meta = CARD_META[node.kind] ?? CARD_META.fact
          return h('rect', {
            key: node.id,
            x: point.x * mapScale,
            y: point.y * mapScale,
            width: Math.max(2, CARD_W * mapScale),
            height: Math.max(2, CARD_H * mapScale),
            fill: meta.color,
            opacity: 0.75,
            rx: 1,
          })
        }),
        (() => {
          const current = viewRef.current
          const worldX = -current.x / current.k
          const worldY = -current.y / current.k
          return h('rect', {
            x: worldX * mapScale,
            y: worldY * mapScale,
            width: (size.w / current.k) * mapScale,
            height: (size.h / current.k) * mapScale,
            fill: 'none',
            stroke: accent,
            strokeWidth: 1,
            rx: 2,
          })
        })(),
      ),
      ),
      h('div', { style: { position: 'absolute', left: 12, bottom: 10, fontSize: '11px', color: muted, pointerEvents: 'none' } },
        '拖动空白平移 · 滚轮缩放 · 拖动卡片移动'),
      props.truncated
        ? h('div', {
          style: {
            position: 'absolute', top: 12, left: '50%', transform: 'translateX(-50%)',
            background: raised, border: `1px solid ${line}`, borderRadius: '6px',
            padding: '2px 10px', fontSize: '11px', color: muted, pointerEvents: 'none',
          },
        }, '节点较多，仅显示最近的部分（已截断）')
        : null,
      selectedNode
        ? (() => {
          const meta = CARD_META[selectedNode.kind] ?? CARD_META.fact
          const statusText = graphCardStatus(selectedNode)
          return h('div', {
            style: {
              position: 'absolute', left: 12, bottom: 34, maxWidth: '420px', background: surface,
              border: `1px solid ${line}`, borderRadius: '8px', padding: '8px 10px', fontSize: '12px',
            },
          },
          h('div', { style: { display: 'flex', alignItems: 'center', gap: '6px', fontWeight: 600 } },
            h('span', { style: { width: '8px', height: '8px', borderRadius: '3px', background: meta.color } }),
            meta.label + (statusText === '' ? '' : ' · ' + statusText)),
          h('div', { style: { marginTop: '4px', whiteSpace: 'pre-wrap' } }, selectedNode.label ?? selectedNode.id),
          selectedNode.members && selectedNode.members.length > 0
            ? h('div', { style: { marginTop: '4px', color: muted } },
              '包含：' + selectedNode.members.join(' / ')
              + (selectedNode.memberCount > selectedNode.members.length
                ? ` 等 ${selectedNode.memberCount} 个节点`
                : ''))
            : null,
          h('div', { style: { color: muted, marginTop: '4px' } }, selectedNode.id),
          )
        })()
        : null,
      )
    }

    function zoomButton(label, onClick) {
      return h('button', {
        key: label,
        type: 'button',
        onClick: (event) => {
          event.stopPropagation()
          onClick()
        },
        style: {
          border: `1px solid ${line}`,
          borderRadius: '6px',
          background: surface,
          color: ink,
          cursor: 'pointer',
          fontSize: '12px',
          padding: '2px 8px',
        },
      }, label)
    }

    /** Pending-approval count for the 拦截审批 tab chip; absent data reads 0. */
    function pendingApprovalsOf(snap) {
      if (!snap) return 0
      if (Number.isFinite(snap.pendingApprovals)) return Math.max(0, snap.pendingApprovals)
      if (Array.isArray(snap.approvals)) {
        return snap.approvals.filter((entry) => (entry?.status ?? entry?.state) === 'pending').length
      }
      const counts = snap.counts
      if (counts && Number.isFinite(counts.pendingApprovals)) return Math.max(0, counts.pendingApprovals)
      return 0
    }

    // ── Task-detail API plumbing ─────────────────────────────────────────────
    // The five simple tabs talk to `src/plugin.js` routes through these two
    // helpers. A route that is not mounted yet (Task 7's assets/coverage land
    // in parallel) answers 404; the caller turns that into an explicit empty
    // state instead of an error banner, so the tab never pretends to be empty
    // data it actually could not read.
    const API = '/dsh-explore/api'
    const MONO_FONT = 'ui-monospace, SFMono-Regular, Menlo, monospace'
    const EM_DASH = '—'

    /**
     * Fetch one JSON endpoint.
     * @param {string} url - same-origin URL.
     * @param {object} [options] - fetch options; `headers` merge with accept.
     * @returns {Promise<any>} parsed JSON (null for an empty body).
     */
    async function requestJson(url, options) {
      const extra = options ?? {}
      const response = await fetch(url, {
        cache: 'no-store',
        ...extra,
        headers: { accept: 'application/json', ...(extra.headers ?? {}) },
      })
      const text = await response.text().catch(() => '')
      let payload = null
      if (text.trim() !== '') {
        try {
          payload = JSON.parse(text)
        } catch {
          payload = null
        }
      }
      if (!response.ok) {
        // `message` is the human-readable explanation the Host attaches to a
        // typed refusal (e.g. `409 {error:'stale_approval', message}`); `error`
        // is the machine code. Prefer the explanation so a conflict reads as a
        // sentence instead of a token, and keep the code reachable in `.code`.
        const explanation = payload && (payload.message ?? payload.error)
        const error = new Error(explanation || 'HTTP ' + response.status)
        error.status = response.status
        error.payload = payload
        error.code = payload?.error ?? null
        throw error
      }
      return payload
    }

    /**
     * POST one JSON object. Write routes require `content-type: application/json`
     * (the host's CSRF gate rejects anything else).
     * @param {string} url - same-origin URL.
     * @param {object} body - JSON body.
     * @returns {Promise<any>} parsed response.
     */
    function postJson(url, body) {
      return requestJson(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body ?? {}),
      })
    }

    /**
     * PATCH one JSON object (used by the findings status change).
     * @param {string} url - same-origin URL.
     * @param {object} body - JSON body.
     * @returns {Promise<any>} parsed response.
     */
    function patchJson(url, body) {
      return requestJson(url, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body ?? {}),
      })
    }

    /**
     * First array-shaped member of a wire payload. The tasks in flight here use
     * `{assets}`, `{findings}`, `{items}` or a bare array; this accepts all
     * without guessing a required field.
     * @param {any} payload - response body.
     * @param {string} key - preferred member name.
     * @returns {object[]} rows.
     */
    function listOf(payload, key) {
      if (Array.isArray(payload)) return payload
      const candidates = [payload?.[key], payload?.items, payload?.data]
      for (const candidate of candidates) {
        if (Array.isArray(candidate)) return candidate
      }
      return []
    }

    /**
     * Newest-first ordering on one timestamp field, with the id as a stable
     * tie-break so equal timestamps never reorder between polls.
     * @param {object[]} list - rows.
     * @param {string} field - timestamp field.
     * @returns {object[]} sorted copy.
     */
    function sortNewest(list, field) {
      return list.slice().sort((left, right) => {
        const order = String(right?.[field] ?? '').localeCompare(String(left?.[field] ?? ''))
        return order !== 0 ? order : String(right?.id ?? '').localeCompare(String(left?.id ?? ''))
      })
    }

    /** Render one cell value, using an em dash for a missing value (spec §4.3). */
    function formatCell(value) {
      if (value === null || value === undefined) return EM_DASH
      const text = String(value)
      return text.trim() === '' ? EM_DASH : text
    }

    /** Absolute local timestamp for tooltips and detail rows. */
    function formatTime(value) {
      const stamp = Date.parse(value ?? '')
      return Number.isFinite(stamp) ? new Date(stamp).toLocaleString() : EM_DASH
    }

    /** Human duration for a nonnegative millisecond span; `null` if unknown. */
    function formatDuration(ms) {
      if (!Number.isFinite(ms) || ms < 0) return null
      const seconds = Math.round(ms / 1000)
      if (seconds < 60) return seconds + ' 秒'
      const minutes = Math.floor(seconds / 60)
      const rest = seconds % 60
      if (minutes < 60) return rest === 0 ? minutes + ' 分' : minutes + ' 分 ' + rest + ' 秒'
      const hours = Math.floor(minutes / 60)
      const restMinutes = minutes % 60
      return restMinutes === 0 ? hours + ' 时' : hours + ' 时 ' + restMinutes + ' 分'
    }

    /** Relative Chinese time ("3 分钟前"); `null` for a missing instant. */
    function relativeTime(value) {
      if (!value) return null
      const stamp = Date.parse(value)
      if (!Number.isFinite(stamp)) return null
      const delta = Date.now() - stamp
      const absolute = Math.abs(delta)
      if (absolute < 45000) return delta >= 0 ? '刚刚' : '即将'
      const units = [
        [31536000000, '年'],
        [2592000000, '月'],
        [604800000, '周'],
        [86400000, '天'],
        [3600000, '小时'],
        [60000, '分钟'],
      ]
      for (const [size, label] of units) {
        if (absolute < size) continue
        const count = Math.floor(absolute / size)
        return delta >= 0 ? count + ' ' + label + '前' : count + ' ' + label + '后'
      }
      return delta >= 0 ? '刚刚' : '即将'
    }

    /** Relative timestamp with the absolute time in the tooltip. */
    function RelativeTime(props) {
      const text = relativeTime(props.value)
      if (text === null) return h('span', { style: { color: muted } }, EM_DASH)
      return h('span', {
        title: formatTime(props.value),
        style: { color: muted, whiteSpace: 'nowrap', fontVariantNumeric: 'tabular-nums' },
      }, text)
    }

    /**
     * Monospace-neutral chip for ids, kinds and short tokens (spec §4.3).
     * @param {{children: any, tone?: string, mono?: boolean, title?: string}} props - chip props.
     * @returns {object} chip element.
     */
    function Chip(props) {
      const { children, tone = 'neutral', mono = false, title } = props
      const palette = TONES[tone] ?? TONES.neutral
      return h('span', {
        title,
        style: {
          display: 'inline-flex',
          alignItems: 'center',
          gap: '4px',
          borderRadius: '5px',
          border: '1px solid ' + palette.border,
          background: palette.bg,
          color: palette.text,
          padding: '0 6px',
          fontSize: '11px',
          lineHeight: '18px',
          maxWidth: '100%',
          overflow: 'hidden',
          textOverflow: 'ellipsis',
          whiteSpace: 'nowrap',
          flexShrink: 0,
          fontFamily: mono ? MONO_FONT : undefined,
          ...(props.style ?? {}),
        },
      }, children)
    }

    /** Centered single-purpose empty state with an optional retry action. */
    function EmptyState(props) {
      return h('div', {
        style: {
          border: '1px dashed ' + line,
          borderRadius: '8px',
          padding: '18px 16px',
          margin: '2px 0',
          color: muted,
          display: 'flex',
          flexDirection: 'column',
          alignItems: 'center',
          gap: '6px',
          textAlign: 'center',
        },
      },
      h('div', { style: { color: ink, fontWeight: 600 } }, props.title ?? '暂无数据'),
      props.hint ? h('div', { style: { fontSize: '11.5px', maxWidth: '560px' } }, props.hint) : null,
      props.action ?? null)
    }

    /** Inline action feedback (`ok` green / `error` red / otherwise muted). */
    function InlineNotice(props) {
      if (!props.children) return null
      const color = props.tone === 'error' ? '#dc2626' : props.tone === 'ok' ? '#16a34a' : muted
      return h('span', {
        role: props.tone === 'error' ? 'alert' : 'status',
        style: { color, fontSize: '11.5px', wordBreak: 'break-word' },
      }, props.children)
    }

    /** Tone palette for one button variant. */
    function buttonPalette(tone) {
      if (tone === 'primary') return { background: accent, border: '1px solid ' + accent, color: '#ffffff' }
      if (tone === 'danger') return { background: 'rgba(239,68,68,0.12)', border: '1px solid rgba(239,68,68,0.4)', color: '#dc2626' }
      return { background: 'transparent', border: '1px solid ' + line, color: ink }
    }

    /** Compact button sharing the 26px row height of the detail tabs. */
    function ActionButton(props) {
      const disabled = props.disabled === true
      const palette = buttonPalette(props.tone)
      return h('button', {
        type: 'button',
        title: props.title,
        disabled,
        onClick: props.onClick,
        style: {
          ...palette,
          height: '26px',
          padding: '0 9px',
          borderRadius: '6px',
          fontSize: '11.5px',
          lineHeight: '1',
          boxSizing: 'border-box',
          display: 'inline-flex',
          alignItems: 'center',
          justifyContent: 'center',
          gap: '4px',
          whiteSpace: 'nowrap',
          flexShrink: 0,
          cursor: disabled ? 'default' : 'pointer',
          opacity: disabled ? 0.55 : 1,
        },
      }, props.children)
    }

    /** Controlled text input; all tab forms share one geometry. */
    function TextInput(props) {
      return h('input', {
        type: props.type ?? 'text',
        value: props.value ?? '',
        placeholder: props.placeholder,
        list: props.list,
        disabled: props.disabled,
        'aria-label': props.ariaLabel,
        onKeyDown: props.onKeyDown,
        onChange: (event) => props.onChange?.(event.target.value),
        style: {
          height: '28px',
          padding: '0 8px',
          borderRadius: '6px',
          border: '1px solid ' + line,
          background: surface,
          color: ink,
          fontSize: '12px',
          boxSizing: 'border-box',
          minWidth: 0,
          outline: 'none',
          ...(props.style ?? {}),
        },
      })
    }

    /** Controlled select; options are `{value,label}` objects or plain strings. */
    function SelectInput(props) {
      return h('select', {
        value: props.value ?? '',
        title: props.title,
        disabled: props.disabled,
        'aria-label': props.ariaLabel,
        onChange: (event) => props.onChange?.(event.target.value),
        style: {
          height: '28px',
          padding: '0 4px',
          borderRadius: '6px',
          border: '1px solid ' + line,
          background: surface,
          color: ink,
          fontSize: '12px',
          boxSizing: 'border-box',
          minWidth: 0,
          ...(props.style ?? {}),
        },
      }, (props.options ?? []).map((option) => {
        const item = typeof option === 'string' ? { value: option, label: option } : option
        return h('option', { key: item.value, value: item.value }, item.label)
      }))
    }

    /** Label + checkbox row for the report `includeAll` switch. */
    function CheckInput(props) {
      return h('label', {
        title: props.title,
        style: { display: 'inline-flex', alignItems: 'center', gap: '6px', cursor: 'pointer', color: muted, fontSize: '11.5px' },
      },
      h('input', {
        type: 'checkbox',
        checked: props.checked === true,
        onChange: (event) => props.onChange?.(event.target.checked),
      }),
      props.label)
    }

    /** Small metric card used by the overview grid. */
    function StatCard(props) {
      const bar = Number.isFinite(props.bar) ? Math.max(0, Math.min(1, props.bar)) : null
      return h('div', {
        style: {
          border: '1px solid ' + line,
          borderRadius: '8px',
          padding: '8px 10px',
          background: raised,
          minWidth: 0,
        },
      },
      h('div', { style: { color: muted, fontSize: '11px', marginBottom: '4px' } }, props.label),
      h('div', {
        style: {
          fontSize: '14px',
          fontWeight: 600,
          display: 'flex',
          alignItems: 'center',
          gap: '6px',
          minWidth: 0,
          overflow: 'hidden',
        },
      }, props.value),
      bar === null ? null : h('div', { style: { height: '4px', borderRadius: '999px', background: line, marginTop: '6px', overflow: 'hidden' } },
        h('div', { style: { height: '100%', width: Math.round(bar * 100) + '%', background: accent } })),
      props.sub ? h('div', { style: { color: muted, fontSize: '10.5px', marginTop: '3px' } }, props.sub) : null)
    }

    /** Bordered section with a title row, used by the overview tab. */
    function SectionCard(props) {
      return h('section', {
        style: {
          border: '1px solid ' + line,
          borderRadius: '8px',
          padding: '10px 12px',
          background: raised,
        },
      },
      h('div', { style: { display: 'flex', alignItems: 'center', gap: '8px', marginBottom: '6px', flexWrap: 'wrap' } },
        h('div', { style: { fontWeight: 600 } }, props.title),
        props.extra ?? null),
      props.hint ? h('div', { style: { color: muted, fontSize: '11px', marginBottom: '4px' } }, props.hint) : null,
      props.children)
    }

    /** Label/value row tolerant of element values (unlike the string-only `row`). */
    function kvRow(label, value) {
      return h('div', {
        style: {
          display: 'flex',
          justifyContent: 'space-between',
          alignItems: 'baseline',
          gap: '10px',
          padding: '4px 0',
          borderTop: '1px dashed ' + line,
        },
      },
      h('span', { style: { color: muted, flexShrink: 0 } }, label),
      h('span', {
        style: {
          textAlign: 'right',
          minWidth: 0,
          overflow: 'hidden',
          textOverflow: 'ellipsis',
          wordBreak: 'break-word',
        },
      }, value))
    }

    /**
     * Seven-page window around the current page (spec §4.3). Pure so the pager
     * stays trivial to reason about.
     * @param {number} page - current page (1-based).
     * @param {number} totalPages - page count.
     * @param {number} [size] - window size.
     * @returns {number[]} page numbers.
     */
    function pageWindow(page, totalPages, size = 7) {
      const total = Math.max(1, Math.floor(totalPages) || 1)
      const span = Math.max(1, Math.min(size, total))
      const current = Math.min(Math.max(1, page), total)
      let start = Math.max(1, current - Math.floor(span / 2))
      let end = Math.min(total, start + span - 1)
      start = Math.max(1, end - span + 1)
      const pages = []
      for (let value = start; value <= end; value += 1) pages.push(value)
      return pages
    }

    function pagerButton(label, target, disabled, active, onPage) {
      return h('button', {
        key: label + ':' + target,
        type: 'button',
        disabled,
        onClick: () => onPage?.(target),
        style: {
          minWidth: '24px',
          height: '24px',
          padding: '0 6px',
          borderRadius: '5px',
          border: '1px solid ' + (active ? accent : line),
          background: active ? accent : 'transparent',
          color: active ? '#ffffff' : disabled ? muted : ink,
          fontSize: '11px',
          lineHeight: '1',
          cursor: disabled ? 'default' : 'pointer',
          opacity: disabled ? 0.5 : 1,
        },
      }, label)
    }

    /** "条/页 + 区间/总数" on the left, seven-window pages on the right. */
    function Pager(props) {
      const size = Math.max(1, Number(props.pageSize) || 20)
      const count = Math.max(0, Number(props.total) || 0)
      const totalPages = Math.max(1, Math.ceil(count / size))
      const current = Math.min(Math.max(1, Number(props.page) || 1), totalPages)
      const start = count === 0 ? 0 : (current - 1) * size + 1
      const end = Math.min(count, current * size)
      const disabled = props.disabled === true
      return h('div', {
        style: { display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap', fontSize: '11px', color: muted },
      },
      h('span', { style: { fontVariantNumeric: 'tabular-nums' } }, start + '-' + end + ' / 共 ' + count + ' 条'),
      h(SelectInput, {
        value: String(size),
        ariaLabel: '每页条数',
        options: ['10', '20', '50'].map((value) => ({ value, label: value + ' 条/页' })),
        onChange: (next) => props.onPageSize?.(Number(next)),
        style: { height: '24px', fontSize: '11px' },
      }),
      h('span', { style: { marginLeft: 'auto', display: 'inline-flex', alignItems: 'center', gap: '3px' } },
        pagerButton('‹', current - 1, disabled || current <= 1, false, props.onPage),
        pageWindow(current, totalPages, 7).map((value) => pagerButton(String(value), value, disabled, value === current, props.onPage)),
        pagerButton('›', current + 1, disabled || current >= totalPages, false, props.onPage)))
    }

    /**
     * Hand-written data table: sticky header, hover row, keyboard-activatable
     * row click, em-dash cells and the shared empty state.
     *
     * A column marked `sticky: true` pins its header and cells to the right edge
     * so a horizontally scrolling table (the assets action column) keeps its
     * controls reachable.
     * @param {{columns: object[], rows: object[], onRowClick?: Function, empty?: string, emptyHint?: string, rowKey?: Function, footer?: any}} props - table props.
     * @returns {object} table element.
     */
    function DataTable(props) {
      const [hovered, setHovered] = React.useState(null)
      const columns = props.columns ?? []
      const rows = props.rows ?? []
      const rowKey = (item, index) => String(props.rowKey ? props.rowKey(item, index) : (item?.id ?? index))
      return h('div', {
        style: {
          flex: 1,
          minHeight: 0,
          display: 'flex',
          flexDirection: 'column',
          border: '1px solid ' + line,
          borderRadius: '8px',
          overflow: 'hidden',
        },
      },
      h('div', { style: { flex: 1, minHeight: 0, overflow: 'auto' } },
        h('table', { style: { width: '100%', borderCollapse: 'collapse', fontSize: '12px' } },
          h('thead', null,
            h('tr', null, columns.map((column) => h('th', {
              key: column.key,
              style: {
                position: 'sticky',
                top: 0,
                right: column.sticky ? 0 : undefined,
                zIndex: column.sticky ? 2 : 1,
                textAlign: column.align ?? 'left',
                fontWeight: 600,
                fontSize: '11px',
                color: muted,
                padding: '7px 10px',
                borderBottom: '1px solid ' + line,
                background: surface,
                whiteSpace: 'nowrap',
                width: column.width,
              },
            }, column.label)))),
          rows.length === 0
            ? h('tbody', null, h('tr', null, h('td', { colSpan: columns.length, style: { padding: '18px 16px' } },
              h(EmptyState, { title: props.empty ?? '暂无数据', hint: props.emptyHint }))))
            : h('tbody', null, rows.map((item, index) => {
              const key = rowKey(item, index)
              return h('tr', {
                key,
                tabIndex: props.onRowClick ? 0 : undefined,
                onClick: props.onRowClick ? () => props.onRowClick(item) : undefined,
                onKeyDown: props.onRowClick
                  ? (event) => { if (event.key === 'Enter') props.onRowClick(item) }
                  : undefined,
                onMouseEnter: () => setHovered(key),
                onMouseLeave: () => setHovered((current) => (current === key ? null : current)),
                style: {
                  borderTop: index === 0 ? 'none' : '1px solid ' + line,
                  cursor: props.onRowClick ? 'pointer' : 'default',
                  background: hovered === key ? raised : 'transparent',
                  outline: 'none',
                },
              }, columns.map((column) => h('td', {
                key: column.key,
                style: {
                  position: column.sticky ? 'sticky' : undefined,
                  right: column.sticky ? 0 : undefined,
                  zIndex: column.sticky ? 1 : undefined,
                  padding: '7px 10px',
                  textAlign: column.align ?? 'left',
                  verticalAlign: 'middle',
                  color: ink,
                  // A sticky cell must paint its own background or the row
                  // scrolls underneath it.
                  background: column.sticky ? (hovered === key ? raised : surface) : undefined,
                  fontVariantNumeric: column.numeric ? 'tabular-nums' : undefined,
                  maxWidth: column.maxWidth,
                  overflow: 'hidden',
                  textOverflow: 'ellipsis',
                  whiteSpace: column.wrap ? 'normal' : 'nowrap',
                },
              }, column.render ? column.render(item) : formatCell(item?.[column.key]))))
            }))),
      ),
      props.footer
        ? h('div', {
          style: {
            flexShrink: 0,
            borderTop: '1px solid ' + line,
            padding: '6px 10px',
            background: raised,
          },
        }, props.footer)
        : null)
    }

    /**
     * Right-side 45vw sheet with the spec's three-part shape (head / scrolling
     * body / footer). Closes on backdrop click or Escape.
     * @param {{open: boolean, title: any, subtitle?: any, onClose: Function, footer?: any, children: any}} props - sheet props.
     * @returns {object|null} sheet element.
     */
    function Sheet(props) {
      React.useEffect(() => {
        if (!props.open) return undefined
        const onKey = (event) => { if (event.key === 'Escape') props.onClose?.() }
        window.addEventListener('keydown', onKey)
        return () => window.removeEventListener('keydown', onKey)
      }, [props.open, props.onClose])
      if (!props.open) return null
      return h('div', {
        style: {
          position: 'fixed',
          inset: 0,
          zIndex: 1200,
          display: 'flex',
          justifyContent: 'flex-end',
          background: 'rgba(0,0,0,0.32)',
        },
        onMouseDown: (event) => {
          if (event.target === event.currentTarget) props.onClose?.()
        },
      },
      h('div', {
        role: 'dialog',
        'aria-modal': 'true',
        'aria-label': typeof props.title === 'string' ? props.title : '详情',
        onMouseDown: (event) => event.stopPropagation(),
        style: {
          width: '45vw',
          minWidth: 'min(380px, 100vw)',
          maxWidth: '100vw',
          height: '100%',
          display: 'flex',
          flexDirection: 'column',
          background: surface,
          borderLeft: '1px solid ' + line,
          boxShadow: '-12px 0 32px rgba(0,0,0,0.24)',
        },
      },
      h('div', {
        style: {
          flexShrink: 0,
          display: 'flex',
          alignItems: 'flex-start',
          gap: '10px',
          padding: '12px 14px',
          borderBottom: '1px solid ' + line,
        },
      },
      h('div', { style: { minWidth: 0, flex: 1 } },
        h('div', {
          style: { fontSize: '13px', fontWeight: 600, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
        }, props.title),
        props.subtitle
          ? h('div', {
            style: {
              color: muted,
              fontSize: '11px',
              marginTop: '2px',
              overflow: 'hidden',
              textOverflow: 'ellipsis',
              whiteSpace: 'nowrap',
            },
          }, props.subtitle)
          : null),
      h('button', {
        type: 'button',
        title: '关闭',
        onClick: () => props.onClose?.(),
        style: {
          ...buttonPalette(),
          height: '26px',
          padding: '0 8px',
          borderRadius: '6px',
          fontSize: '11.5px',
          cursor: 'pointer',
        },
      }, '✕')),
      h('div', { style: { flex: 1, minHeight: 0, overflow: 'auto', padding: '12px 14px' } }, props.children),
      props.footer
        ? h('div', {
          style: {
            flexShrink: 0,
            display: 'flex',
            alignItems: 'center',
            gap: '8px',
            padding: '10px 14px',
            borderTop: '1px solid ' + line,
            background: raised,
          },
        }, props.footer)
        : null))
    }

    /** Destructive-action confirmation (the hand-written AlertDialog). */
    function ConfirmDialog(props) {
      if (!props.open) return null
      const busy = props.busy === true
      return h('div', {
        style: {
          position: 'fixed',
          inset: 0,
          zIndex: 1300,
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          background: 'rgba(0,0,0,0.36)',
        },
        onMouseDown: (event) => {
          if (event.target === event.currentTarget && !busy) props.onCancel?.()
        },
      },
      h('div', {
        role: 'alertdialog',
        'aria-modal': 'true',
        'aria-label': props.title,
        style: {
          width: 'min(420px, 92vw)',
          background: surface,
          border: '1px solid ' + line,
          borderRadius: '10px',
          boxShadow: '0 16px 40px rgba(0,0,0,0.28)',
          padding: '14px 16px',
        },
      },
      h('div', { style: { fontWeight: 600, fontSize: '13px', marginBottom: '6px' } }, props.title),
      h('div', { style: { color: muted, whiteSpace: 'pre-wrap', wordBreak: 'break-word' } }, props.message),
      h('div', { style: { display: 'flex', justifyContent: 'flex-end', gap: '8px', marginTop: '14px' } },
        h(ActionButton, { onClick: props.onCancel, disabled: busy }, '取消'),
        h(ActionButton, { tone: 'danger', onClick: props.onConfirm, disabled: busy }, busy ? '处理中…' : (props.confirmLabel ?? '确认')))))
    }

    /**
     * Run `load` when the tab becomes active, then on an interval (0 = once).
     * Hidden tabs keep their state but stop polling; re-entering refetches, and
     * `reload()` forces an immediate read. `key` restarts the loop when a filter
     * changes.
     */
    function useActivePoll(active, intervalMs, load, key = '') {
      const loadRef = React.useRef(load)
      loadRef.current = load
      const [tick, setTick] = React.useState(0)
      React.useEffect(() => {
        if (!active) return undefined
        let cancelled = false
        let timer = null
        const run = () => {
          // The loader owns its error state so a failed poll keeps old rows.
          Promise.resolve()
            .then(() => loadRef.current())
            .catch(() => {})
          if (!cancelled && intervalMs > 0) timer = setTimeout(run, intervalMs)
        }
        run()
        return () => {
          cancelled = true
          if (timer) clearTimeout(timer)
        }
      }, [active, intervalMs, tick, key])
      return React.useCallback(() => setTick((value) => value + 1), [])
    }

    /**
     * Load the task-detail projection (`/api/tasks` carries description,
     * constraints and scope, which `/api/snapshot` does not).
     * @param {string} taskId - task id, or '' when the session has no task.
     * @returns {{meta: object|null, metaError: string, reload: Function}} task metadata.
     */
    function useTaskMeta(taskId) {
      const [meta, setMeta] = React.useState(null)
      const [error, setError] = React.useState('')
      const [tick, setTick] = React.useState(0)
      React.useEffect(() => {
        if (!taskId) {
          setMeta(null)
          setError('')
          return undefined
        }
        let cancelled = false
        const load = async () => {
          try {
            // limit=100 is the route's maximum; it returns updatedAt-desc, so a
            // task missing here is older than the last 100 touched tasks.
            const payload = await requestJson(API + '/tasks?limit=100')
            if (cancelled) return
            const found = listOf(payload, 'tasks').find((item) => item?.id === taskId) ?? null
            setMeta(found)
            setError(found ? '' : '任务详情接口未返回该任务')
          } catch (exc) {
            if (cancelled) return
            setMeta(null)
            setError(String((exc && exc.message) || exc))
          }
        }
        void load()
        return () => { cancelled = true }
      }, [taskId, tick])
      const reload = React.useCallback(() => setTick((value) => value + 1), [])
      return { meta, metaError: error, reload }
    }

    /**
     * Register or remove one scope asset. Task 7's route spells the removal
     * action `remove`; the Task 1 scope fallback spells it `delete`.
     *
     * Only an *absent* route (404/405) falls back to `/api/scope`, because that
     * fallback performs the identical registration. A 400 is a real rejection of
     * this body (unknown kind for the active profile, unusable key, missing
     * field): replaying it against the older route would either fail again or
     * register something the caller did not ask for, so the error is surfaced.
     * Removal only unmaps scope; the entity itself is kept (spec §2.7).
     * @param {string} taskId - task id.
     * @param {'add'|'delete'} action - registration direction (UI vocabulary).
     * @param {string} kind - entity kind.
     * @param {string} key - entity key.
     * @returns {Promise<object>} wire payload.
     */
    async function writeAsset(taskId, action, kind, key) {
      const assetAction = action === 'add' ? 'add' : 'remove'
      try {
        return await postJson(API + '/assets', { taskId, action: assetAction, kind, key })
      } catch (error) {
        if (error && (error.status === 404 || error.status === 405)) {
          return await postJson(API + '/scope', { taskId, action, kind, key })
        }
        throw error
      }
    }

    /** Normalize one asset row; unknown fields stay `null` rather than guessed. */
    function normalizeAsset(raw, index) {
      const source = raw && typeof raw === 'object' ? raw : {}
      const kind = String(source.kind ?? source.entityKind ?? source.type ?? 'entity')
      const key = String(source.key ?? source.label ?? source.name ?? source.id ?? '')
      const anchorsRaw = source.anchors ?? source.anchoredBy ?? source.findingIds ?? source.anchorCount
      let anchors = null
      if (Array.isArray(anchorsRaw)) anchors = anchorsRaw.length
      else if (Number.isFinite(anchorsRaw)) anchors = Number(anchorsRaw)
      else if (Number.isFinite(source.evidenceCount)) anchors = Number(source.evidenceCount)
      const scopeRaw = source.inScope ?? source.scope ?? source.scoped
      const inScope = typeof scopeRaw === 'boolean' ? scopeRaw : null
      return {
        id: String(source.id ?? (kind + ':' + key + '#' + index)),
        kind,
        key,
        anchors,
        inScope,
        updatedAt: source.updatedAt ?? source.updated_at ?? null,
      }
    }

    /** Task scope rows stand in for the asset list while `/api/assets` is absent. */
    function assetRowsFromScope(scope) {
      if (!Array.isArray(scope)) return []
      return scope.map((item, index) => ({
        id: 'scope:' + String(item?.kind ?? 'entity') + ':' + String(item?.key ?? '') + '#' + index,
        kind: String(item?.kind ?? 'entity'),
        key: String(item?.key ?? ''),
        anchors: null,
        inScope: true,
        updatedAt: null,
        fromScope: true,
      }))
    }

    /** Snapshot graph entity nodes stand in when neither assets nor scope is available. */
    function assetRowsFromGraph(snap) {
      const nodes = Array.isArray(snap?.graph?.nodes)
        ? snap.graph.nodes.filter((node) => node?.kind === 'entity')
        : []
      return nodes.map((node, index) => ({
        id: String(node.id ?? 'entity-' + index),
        // The snapshot's graph projects every entity as `kind: 'entity'`; the
        // real profile kind is not carried, so this fallback cannot group.
        kind: 'entity',
        key: String(node.label ?? node.id ?? ''),
        anchors: null,
        inScope: null,
        updatedAt: null,
        fromGraph: true,
      }))
    }

    /** Kind tabs with counts, alphabetical (spec §4.2 测试资产). */
    function assetKinds(rows) {
      const counts = new Map()
      for (const item of rows) counts.set(item.kind, (counts.get(item.kind) ?? 0) + 1)
      return [...counts.entries()]
        .map(([kind, count]) => ({ kind, count }))
        .sort((left, right) => left.kind.localeCompare(right.kind))
    }

    /**
     * Incident lineage of one snapshot-graph node.
     *
     * The snapshot graph is already digest-collapsed and bounded, so this is the
     * same parent/child relation the 探索链路 tab draws — a read-only view, never
     * a claim about filesystem or runtime causality.
     * @param {object} graph - `snap.graph` (`{nodes, edges}`).
     * @param {string} nodeId - node to inspect.
     * @returns {{upstream: object[], downstream: object[]}} neighbours.
     */
    function nodeLineage(graph, nodeId) {
      const id = String(nodeId ?? '')
      const nodes = Array.isArray(graph?.nodes) ? graph.nodes : []
      const edges = Array.isArray(graph?.edges) ? graph.edges : []
      const byId = new Map(nodes.filter((node) => node && node.id).map((node) => [String(node.id), node]))
      const upstream = []
      const downstream = []
      const seenUp = new Set()
      const seenDown = new Set()
      const entryOf = (otherId, relation) => {
        const node = byId.get(String(otherId))
        if (!node) return null
        return {
          id: String(node.id),
          kind: String(node.kind ?? ''),
          label: String(node.label ?? node.id),
          relation: String(relation ?? ''),
        }
      }
      for (const edge of edges) {
        if (!edge || id === '') continue
        if (edge.to === id) {
          const entry = entryOf(edge.from, edge.relation)
          if (entry && !seenUp.has(entry.id)) {
            seenUp.add(entry.id)
            upstream.push(entry)
          }
        } else if (edge.from === id) {
          const entry = entryOf(edge.to, edge.relation)
          if (entry && !seenDown.has(entry.id)) {
            seenDown.add(entry.id)
            downstream.push(entry)
          }
        }
      }
      return { upstream, downstream }
    }

    /** Three coverage states fixed by spec §4.2: covered / uncovered / out of scope. */
    const COVERAGE_META = {
      covered: { label: '已覆盖', tone: 'green' },
      uncovered: { label: '未覆盖', tone: 'amber' },
      out: { label: '范围外', tone: 'slate' },
    }

    /** Map one coverage-graph node onto its display state. */
    function coverageState(node) {
      if (node.inScope === false) return 'out'
      if (node.covered === true) return 'covered'
      return 'uncovered'
    }

    /** Normalize `/api/coverage-graph` without inventing absent coverage facts. */
    function normalizeCoverageGraph(payload) {
      const rawNodes = Array.isArray(payload?.nodes) ? payload.nodes : []
      const rawEdges = Array.isArray(payload?.edges) ? payload.edges : []
      const nodes = rawNodes.map((raw, index) => {
        const source = raw && typeof raw === 'object' ? raw : {}
        const coveredRaw = source.covered ?? source.tested ?? source.hasEvidence
        const scopeRaw = source.inScope ?? source.scope ?? source.scoped
        return {
          id: String(source.id ?? source.nodeId ?? ((source.kind ?? 'entity') + ':' + (source.key ?? index))),
          kind: String(source.kind ?? source.entityKind ?? 'entity'),
          label: String(source.label ?? source.key ?? source.name ?? source.id ?? ''),
          key: source.key !== undefined && source.key !== null ? String(source.key) : null,
          covered: coveredRaw === true,
          inScope: typeof scopeRaw === 'boolean' ? scopeRaw : true,
          members: Array.isArray(source.members) ? source.members.map(String) : null,
          memberCount: Number.isFinite(source.memberCount)
            ? Number(source.memberCount)
            : (Number.isFinite(source.count) ? Number(source.count) : null),
          anchors: Number.isFinite(source.anchorCount)
            ? Number(source.anchorCount)
            : (Number.isFinite(source.anchors) ? Number(source.anchors) : null),
          updatedAt: source.updatedAt ?? null,
        }
      })
      const ids = new Set(nodes.map((node) => node.id))
      const edges = rawEdges
        .filter((edge) => edge && edge.from !== undefined && edge.to !== undefined)
        .map((edge) => ({
          from: String(edge.from),
          to: String(edge.to),
          relation: String(edge.relation ?? 'related'),
        }))
        .filter((edge) => ids.has(edge.from) && ids.has(edge.to))
      // Per-kind metadata from the server (`groups[]`): `label` is the profile's
      // human name for the kind and `order` its profile rank, which the UI uses
      // to sort lanes exactly like the Host's coverage projection.
      const groups = (Array.isArray(payload?.groups) ? payload.groups : [])
        .map((raw) => {
          const source = raw && typeof raw === 'object' ? raw : {}
          return {
            kind: String(source.kind ?? ''),
            label: String(source.label ?? source.kind ?? ''),
            order: Number.isFinite(source.order) ? Number(source.order) : null,
            icon: typeof source.icon === 'string' ? source.icon : '',
            count: Number.isFinite(source.count) ? Number(source.count) : null,
            inScopeCount: Number.isFinite(source.inScopeCount) ? Number(source.inScopeCount) : null,
            testedCount: Number.isFinite(source.testedCount) ? Number(source.testedCount) : null,
            folded: Number.isFinite(source.folded) ? Number(source.folded) : null,
          }
        })
        .filter((group) => group.kind !== '')
      return { nodes, edges, groups }
    }

    /**
     * Group coverage nodes by entity kind, ordered by the server's
     * `groups[].order` (the profile's kind rank) and then by kind name.
     *
     * A fold node (`kind: 'fold'`, id `fold:<kind>`) belongs to the group of the
     * kind it stands for — its members are that kind's entities and its label
     * already names the kind — so it is never a group of its own. Group counts
     * are taken over rendered entity nodes only: counting the fold chip as a
     * member would report "N+1 个" for a kind that folded exactly N rows.
     * @param {object[]} nodes - normalized graph nodes.
     * @param {object[]} [serverGroups] - normalized `groups[]` metadata.
     * @returns {object[]} ordered groups.
     */
    function coverageGroups(nodes, serverGroups) {
      const metaOf = new Map(
        (Array.isArray(serverGroups) ? serverGroups : []).map((group) => [group.kind, group]),
      )
      const rankOf = (kind) => {
        const order = Number(metaOf.get(kind)?.order)
        return Number.isFinite(order) ? order : Number.MAX_SAFE_INTEGER
      }
      const groups = new Map()
      for (const node of nodes) {
        const key = node.kind === 'fold' && node.id.startsWith('fold:')
          ? node.id.slice('fold:'.length)
          : node.kind
        if (!groups.has(key)) groups.set(key, [])
        groups.get(key).push(node)
      }
      return [...groups.entries()]
        .map(([kind, items]) => {
          const plain = items.filter((node) => node.kind !== 'fold')
          const folds = items.filter((node) => node.kind === 'fold')
          return {
            kind,
            label: metaOf.get(kind)?.label ?? kind,
            order: rankOf(kind),
            items,
            // The rendered entity nodes of this kind (fold excluded).
            nodeCount: plain.length,
            foldCount: folds.length,
            covered: plain.filter((node) => coverageState(node) === 'covered').length,
            uncovered: plain.filter((node) => coverageState(node) === 'uncovered').length,
            out: plain.filter((node) => coverageState(node) === 'out').length,
          }
        })
        .sort((left, right) => (left.order - right.order) || left.kind.localeCompare(right.kind))
    }

    /**
     * Approximate rendered width of one SVG label at 11px: CJK glyphs are
     * roughly a full em, latin/mono characters about half.
     * @param {string} text - label.
     * @returns {number} approximate pixel width.
     */
    function covTextWidth(text) {
      let width = 0
      for (const char of String(text ?? '')) {
        width += /[\u2E80-\uFFFF]/.test(char) ? 11 : 6.2
      }
      return width
    }

    /** Clip one label to a pixel budget, appending an ellipsis when cut. */
    function covClipText(text, maxWidth) {
      const value = String(text ?? '')
      if (covTextWidth(value) <= maxWidth) return value
      let out = ''
      let width = 0
      for (const char of value) {
        const next = /[\u2E80-\uFFFF]/.test(char) ? 11 : 6.2
        if (width + next > maxWidth - 10) break
        out += char
        width += next
      }
      return out + '…'
    }

    // ── Coverage graph geometry ──────────────────────────────────────────────
    // One lane per entity kind, a node grid inside the lane, and bezier
    // containment edges between node boxes. The geometry is pure and computed
    // once per response, so pan/zoom never re-lays the graph out.
    const COV_NODE_W = 150
    const COV_NODE_H = 26
    const COV_GAP_X = 12
    const COV_GAP_Y = 9
    const COV_LANE_PAD = 10
    const COV_LANE_HEADER = 32
    const COV_LANE_GAP = 14
    const COV_GUTTER = 104
    const COV_PAD = 16
    const COV_COLS = 4

    /**
     * Position every coverage node in its kind lane.
     * @param {object[]} groups - `coverageGroups` output (already ordered).
     * @returns {{positions: Map<string, object>, lanes: object[], width: number, height: number}} layout.
     */
    function coverageLayout(groups) {
      const positions = new Map()
      const lanes = []
      const gridW = COV_COLS * COV_NODE_W + (COV_COLS - 1) * COV_GAP_X
      const width = COV_PAD * 2 + COV_GUTTER + gridW
      let y = COV_PAD
      for (const group of groups) {
        const rows = Math.max(1, Math.ceil(group.items.length / COV_COLS))
        const laneH = COV_LANE_HEADER + rows * COV_NODE_H + (rows - 1) * COV_GAP_Y + COV_LANE_PAD
        lanes.push({
          kind: group.kind,
          label: group.label,
          x: COV_PAD,
          y,
          w: width - COV_PAD * 2,
          h: laneH,
          nodeCount: group.nodeCount,
          foldCount: group.foldCount,
          covered: group.covered,
          uncovered: group.uncovered,
          out: group.out,
        })
        group.items.forEach((node, index) => {
          positions.set(node.id, {
            x: COV_PAD + COV_GUTTER + (index % COV_COLS) * (COV_NODE_W + COV_GAP_X),
            y: y + COV_LANE_HEADER + Math.floor(index / COV_COLS) * (COV_NODE_H + COV_GAP_Y),
            w: COV_NODE_W,
            h: COV_NODE_H,
            lane: group.kind,
          })
        })
        y += laneH + COV_LANE_GAP
      }
      return {
        positions,
        lanes,
        width,
        height: Math.max(COV_PAD * 2 + COV_NODE_H, y - COV_LANE_GAP + COV_PAD),
      }
    }

    /**
     * SVG path from one node box to another.
     *
     * Two nodes in the same lane share a row: the edge leaves the source's right
     * (or left) edge and enters the target's opposite edge. Anything else is
     * drawn vertically between the facing horizontal edges, which reads as
     * containment without crossing a node box in the middle.
     * @param {object} from - source box.
     * @param {object} to - target box.
     * @returns {string} `d` attribute ('' when either box is missing).
     */
    function coverageEdgePath(from, to) {
      if (!from || !to) return ''
      const fromCx = from.x + from.w / 2
      const fromCy = from.y + from.h / 2
      const toCx = to.x + to.w / 2
      const toCy = to.y + to.h / 2
      if (from.lane === to.lane && Math.abs(fromCy - toCy) < 2) {
        const forward = fromCx <= toCx
        const x1 = forward ? from.x + from.w : from.x
        const x2 = forward ? to.x : to.x + to.w
        const midX = (x1 + x2) / 2
        return `M${x1},${fromCy} C${midX},${fromCy} ${midX},${toCy} ${x2},${toCy}`
      }
      const downward = toCy >= fromCy
      const x1 = fromCx
      const y1 = downward ? from.y + from.h : from.y
      const x2 = toCx
      const y2 = downward ? to.y : to.y + to.h
      const midY = (y1 + y2) / 2
      return `M${x1},${y1} C${x1},${midY} ${x2},${midY} ${x2},${y2}`
    }

    /** Evidence count from the finding row: count first, then asset anchors. */
    function evidenceCountOf(finding) {
      if (!finding) return 0
      if (Number.isFinite(finding.evidenceCount)) return Number(finding.evidenceCount)
      if (Array.isArray(finding.assetIds)) return finding.assetIds.length
      if (finding.evidence !== undefined && finding.evidence !== null && String(finding.evidence).trim() !== '') return 1
      return 0
    }

    /**
     * The snapshot carries no `activities`, so the overview derives its recent
     * feed from the newest slice of each node array and labels that substitution
     * in the UI (no timestamps are invented).
     */
    function recentActivityOf(snap) {
      if (!snap) return []
      const groups = [
        ['finding', (Array.isArray(snap.findings) ? snap.findings : []).slice(-3).reverse().map((item) => item?.title)],
        ['fact', (Array.isArray(snap.facts) ? snap.facts : []).slice(-3).reverse().map((item) => item?.summary)],
        ['intent', (Array.isArray(snap.intents) ? snap.intents : []).slice(-3).reverse().map((item) => item?.summary)],
        ['goal', (Array.isArray(snap.goals) ? snap.goals : []).slice(-2).reverse().map((item) => item?.text)],
      ]
      const items = []
      for (let depth = 0; depth < 4; depth += 1) {
        for (const [kind, list] of groups) {
          const text = list[depth]
          if (text === undefined || text === null || String(text).trim() === '') continue
          items.push({ key: kind + '-' + depth, kind, text: String(text) })
        }
      }
      return items.slice(0, 9)
    }

    /** Wallclock span from task creation to finish (or last update, if running). */
    function elapsedOf(meta, task) {
      const start = Date.parse(meta?.createdAt ?? task?.createdAt ?? '')
      const end = Date.parse(meta?.finishedAt ?? task?.updatedAt ?? meta?.updatedAt ?? '')
      if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) return null
      return end - start
    }

    /** Estimated per-round duration; `null` when rounds/timestamps are absent. */
    function perRoundEstimate(meta, task) {
      const rounds = Number(task?.rounds ?? 0)
      if (!Number.isFinite(rounds) || rounds <= 0) return null
      const elapsed = elapsedOf(meta, task)
      return elapsed === null ? null : Math.round(elapsed / rounds)
    }

    /** Markdown report body; a 404 is the documented "no report yet" answer. */
    async function loadReportMarkdown(sessionId, includeAll) {
      const url = API + '/report?sessionId=' + encodeURIComponent(sessionId)
        + '&format=md&includeAll=' + (includeAll ? '1' : '0')
      const response = await fetch(url, { cache: 'no-store', headers: { accept: 'text/markdown' } })
      if (response.status === 404) {
        const error = new Error('报告尚未生成')
        error.status = 404
        throw error
      }
      if (!response.ok) throw new Error('HTTP ' + response.status)
      return response.text()
    }

    /** Clipboard write with an execCommand fallback for non-secure contexts. */
    async function copyText(text) {
      if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
        await navigator.clipboard.writeText(text)
        return true
      }
      const area = document.createElement('textarea')
      area.value = text
      area.setAttribute('readonly', 'readonly')
      area.style.position = 'fixed'
      area.style.opacity = '0'
      document.body.appendChild(area)
      area.select()
      const ok = document.execCommand('copy')
      area.remove()
      return ok
    }

    /** Trigger a Blob download without a server round-trip. */
    function downloadText(filename, text, mime = 'text/markdown;charset=utf-8') {
      const blob = new Blob([text], { type: mime })
      const url = URL.createObjectURL(blob)
      const anchor = document.createElement('a')
      anchor.href = url
      anchor.download = filename
      document.body.appendChild(anchor)
      anchor.click()
      anchor.remove()
      setTimeout(() => URL.revokeObjectURL(url), 2000)
    }

    /** One row of download links under a small "导出" caption. */
    function exportLinkRow(links) {
      return h('span', { style: { display: 'inline-flex', alignItems: 'center', gap: '5px' } },
        h('span', { style: { color: muted, fontSize: '11px' } }, '导出'),
        links.map((item) => h('a', {
          key: item.key,
          href: item.href,
          download: item.download,
          title: item.title,
          style: {
            fontSize: '11px',
            color: accent,
            textDecoration: 'none',
            border: '1px solid ' + line,
            borderRadius: '5px',
            padding: '0 7px',
            lineHeight: '22px',
          },
        }, item.label)))
    }

    /**
     * Findings export links, served by `GET /api/findings/export` (Task 8).
     *
     * The route is task-scoped (`taskId` required, unknown task is a 404) and
     * renders every format from the same business projection, so a row keeps
     * its nine-state status and report in `md-single`, `md-zip`, `csv` and
     * `json`. The report route's Markdown is a task projection, not a findings
     * export, so it is not used here.
     * @param {{taskId: string}} props - owning task.
     * @returns {object} link row.
     */
    function FindingsExportLinks(props) {
      const taskId = String(props.taskId ?? '')
      const base = API + '/findings/export?taskId=' + encodeURIComponent(taskId) + '&format='
      return exportLinkRow([
        { key: 'md-single', label: 'MD', href: base + 'md-single', download: taskId + '-findings.md', title: '发现清单 Markdown（format=md-single）' },
        { key: 'md-zip', label: 'ZIP', href: base + 'md-zip', download: taskId + '-findings.zip', title: '每个发现一份 Markdown 的 zip（format=md-zip）' },
        { key: 'csv', label: 'CSV', href: base + 'csv', download: taskId + '-findings.csv', title: '发现清单 CSV（format=csv）' },
        { key: 'json', label: 'JSON', href: base + 'json', download: taskId + '-findings.json', title: '发现清单 JSON（format=json）' },
      ])
    }

    /**
     * Report-route export links: the report's own Markdown plus the
     * task-scoped findings CSV/JSON the report route also serves.
     */
    function ExportLinks(props) {
      const includeAll = props.includeAll === true
      const formats = [
        { format: 'md', label: 'MD', ext: 'md', title: 'Markdown 报告（/api/report?format=md）' },
        { format: 'csv', label: 'CSV', ext: 'csv', title: '发现清单 CSV（/api/report?format=csv）' },
        { format: 'json', label: 'JSON', ext: 'json', title: '任务 + 发现 JSON（/api/report?format=json）' },
      ]
      const query = '?sessionId=' + encodeURIComponent(props.sessionId)
        + '&includeAll=' + (includeAll ? '1' : '0') + '&format='
      return exportLinkRow(formats.map((item) => ({
        key: item.format,
        label: item.label,
        href: API + '/report' + query + item.format,
        download: props.taskId + '-report.' + item.ext,
        title: item.title,
      })))
    }

    // ── Overview tab ─────────────────────────────────────────────────────────

    /**
     * 总览: description + goals, goal CRUD, constraints, scope, health cards,
     * per-round estimate, recent activity and the report entry (spec §4.2
     * order). Reads the snapshot for live counts and `/api/tasks` for the
     * description/constraints/scope the snapshot does not project.
     */
    function OverviewTab(props) {
      // The shell owns `useTaskMeta` and injects its refetch as
      // `reloadTaskMeta`; this tab must use that exact name, otherwise the
      // destructure is `undefined` and a goal/constraint/scope write never
      // re-reads `/api/tasks`.
      const { active, snap, task, taskMeta, metaError, reloadTaskMeta, reloadSnapshot, onOpenTab } = props
      const [goalText, setGoalText] = React.useState('')
      const [goalEdit, setGoalEdit] = React.useState(null)
      const [goalDelete, setGoalDelete] = React.useState(null)
      const [constraintKind, setConstraintKind] = React.useState('allow')
      const [constraintText, setConstraintText] = React.useState('')
      // Empty by default: the kind is typed or picked from the task's own kinds,
      // never pre-filled with another profile's vocabulary.
      const [scopeKind, setScopeKind] = React.useState('')
      const [scopeKey, setScopeKey] = React.useState('')
      const [busy, setBusy] = React.useState('')
      const [notice, setNotice] = React.useState(null)
      const [pendingApprovals, setPendingApprovals] = React.useState(null)

      // The snapshot carries no approval count, so the pending figure comes
      // from the approvals route and refreshes at the overview's 5s cadence.
      const loadApprovals = React.useCallback(async () => {
        try {
          // Paged server-side: the pending figure is the page `total`, not the
          // length of a 20-row page.
          const payload = await requestJson(
            API + '/approvals?taskId=' + encodeURIComponent(task.id) + '&status=pending&size=1',
          )
          setPendingApprovals(
            Number.isFinite(payload?.total)
              ? Number(payload.total)
              : listOf(payload, 'approvals').length,
          )
        } catch {
          // An unmounted/erroring approvals route is shown as an em dash, never
          // as a fabricated zero.
          setPendingApprovals(null)
        }
      }, [task.id])
      const reloadApprovals = useActivePoll(active, 5000, loadApprovals, task.id)

      const goals = Array.isArray(snap.goals) ? snap.goals : []
      const todo = Array.isArray(snap.todo) ? snap.todo : []
      const counts = snap.counts ?? {}
      const coverage = snap.coverage ?? { unit: 'file', total: 0, covered: 0, ratio: 0 }
      const constraints = Array.isArray(taskMeta?.constraints) ? taskMeta.constraints : []
      const scope = Array.isArray(taskMeta?.scope) ? taskMeta.scope : []
      const description = taskMeta?.description || task?.description || ''
      const metGoals = goals.filter((goal) => goal.state === 'met' || goal.state === 'proven').length
      const activities = recentActivityOf(snap)
      const perRound = perRoundEstimate(taskMeta, task)
      const elapsed = elapsedOf(taskMeta, task)
      // Only kinds this task already knows: its scope rows plus the profile's
      // coverage lanes (`snap.coverage.byKind`). See `kindCandidates`.
      const scopeKindOptions = kindCandidates(
        scope.map((item) => String(item?.kind ?? '')),
        snapshotKinds(snap),
      )

      const runAction = async (label, job, successText) => {
        setBusy(label)
        setNotice(null)
        try {
          await job()
          setNotice({ tone: 'ok', text: successText })
          reloadSnapshot?.()
          reloadTaskMeta?.()
          return true
        } catch (exc) {
          setNotice({ tone: 'error', text: '动作失败：' + (exc?.message || exc) })
          return false
        } finally {
          setBusy('')
        }
      }

      const addGoal = async () => {
        const text = goalText.trim()
        if (!text) {
          setNotice({ tone: 'error', text: '请先输入目标内容' })
          return
        }
        const ok = await runAction(
          'goal-add',
          () => postJson(API + '/goals', { taskId: task.id, action: 'add', text }),
          '已追加目标（终态任务会被唤醒）',
        )
        if (ok) setGoalText('')
      }

      const saveGoalEdit = async () => {
        const text = (goalEdit?.text ?? '').trim()
        if (!goalEdit) return
        if (!text) {
          setNotice({ tone: 'error', text: '目标内容不能为空' })
          return
        }
        const ok = await runAction(
          'goal-edit',
          () => postJson(API + '/goals', { taskId: task.id, action: 'edit', goalId: goalEdit.id, text }),
          '已更新目标',
        )
        if (ok) setGoalEdit(null)
      }

      const deleteGoal = async () => {
        if (!goalDelete) return
        const ok = await runAction(
          'goal-delete',
          () => postJson(API + '/goals', { taskId: task.id, action: 'delete', goalId: goalDelete.id }),
          '已删除目标（只通知引擎，不复活任务）',
        )
        if (ok) setGoalDelete(null)
      }

      const addConstraint = async () => {
        const text = constraintText.trim()
        if (!text) {
          setNotice({ tone: 'error', text: '请先输入约束内容' })
          return
        }
        const ok = await runAction(
          'constraint-add',
          () => postJson(API + '/constraints', { taskId: task.id, action: 'add', kind: constraintKind, text }),
          '已新增 ' + constraintKind + ' 约束',
        )
        if (ok) setConstraintText('')
      }

      const addScope = async () => {
        const kind = scopeKind.trim()
        const key = scopeKey.trim()
        if (!kind || !key) {
          setNotice({ tone: 'error', text: '请填写范围类型与键' })
          return
        }
        const ok = await runAction(
          'scope-add',
          () => postJson(API + '/scope', { taskId: task.id, action: 'add', kind, key }),
          '已登记测试范围 ' + kind + ':' + key,
        )
        if (ok) setScopeKey('')
      }

      const goalsCard = h(SectionCard, {
        title: '目标',
        extra: h('span', { style: { display: 'inline-flex', alignItems: 'center', gap: '6px' } },
          h('span', { style: { color: muted, fontSize: '11px' } }, metGoals + '/' + goals.length + ' 已达成'),
          h(StatusBadge, { domain: 'task', value: task.displayStatus ?? task.state })),
      },
      goals.length === 0
        ? h(EmptyState, { title: '暂无目标', hint: '在下方输入框追加目标；新增或编辑目标会唤醒终态任务。' })
        : h('ul', { style: { margin: 0, padding: 0, listStyle: 'none' } }, goals.map((goal) => h('li', {
          key: goal.id,
          style: {
            display: 'flex',
            alignItems: 'center',
            gap: '8px',
            padding: '6px 0',
            borderTop: '1px dashed ' + line,
          },
        },
        h(StatusBadge, { domain: 'goal', value: goal.state }),
        goalEdit && goalEdit.id === goal.id
          ? h(React.Fragment, null,
            h(TextInput, {
              value: goalEdit.text,
              onChange: (value) => setGoalEdit({ id: goal.id, text: value }),
              onKeyDown: (event) => { if (event.key === 'Enter') void saveGoalEdit() },
              style: { flex: 1, minWidth: '120px' },
            }),
            h(ActionButton, { tone: 'primary', disabled: busy !== '', onClick: () => void saveGoalEdit() }, '保存'),
            h(ActionButton, { disabled: busy !== '', onClick: () => setGoalEdit(null) }, '取消'))
          : h(React.Fragment, null,
            h('span', {
              title: goal.text,
              style: { flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
            }, goal.text),
            goal.state === 'abandoned'
              ? h('span', { style: { color: muted, fontSize: '11px' } }, '已删除')
              : h(React.Fragment, null,
                h(ActionButton, {
                  title: '编辑目标（会唤醒终态任务）',
                  disabled: busy !== '',
                  onClick: () => setGoalEdit({ id: goal.id, text: goal.text }),
                }, '编辑'),
                h(ActionButton, {
                  tone: 'danger',
                  title: '删除目标（只通知，不复活）',
                  disabled: busy !== '',
                  onClick: () => setGoalDelete(goal),
                }, '删除'))),
      ))),
      h('div', { style: { display: 'flex', gap: '6px', marginTop: '8px', flexWrap: 'wrap' } },
        h(TextInput, {
          value: goalText,
          placeholder: '追加一个目标…',
          onChange: setGoalText,
          onKeyDown: (event) => { if (event.key === 'Enter') void addGoal() },
          style: { flex: 1, minWidth: '180px' },
        }),
        h(ActionButton, { tone: 'primary', disabled: busy !== '', onClick: () => void addGoal() }, busy === 'goal-add' ? '提交中…' : '新增目标')))

      const todoCard = h(SectionCard, { title: '待办', hint: '来自任务记录 task.todo' },
        todo.length === 0
          ? h(EmptyState, { title: '暂无待办' })
          : h('ul', { style: { margin: 0, padding: 0, listStyle: 'none' } }, todo.map((item, index) => h('li', {
            key: index,
            style: {
              padding: '4px 0',
              borderTop: index === 0 ? 'none' : '1px dashed ' + line,
              whiteSpace: 'pre-wrap',
              wordBreak: 'break-word',
            },
          }, '• ' + String(item)))))

      const constraintsCard = h(SectionCard, {
        title: '操作约束',
        extra: h('span', { style: { color: muted, fontSize: '11px' } }, '注入 planner / worker'),
      },
      metaError
        ? h(EmptyState, { title: '约束数据待接入', hint: metaError + '（只读回显不可用，新增仍会写入任务）' })
        : constraints.length === 0
          ? h(EmptyState, { title: '暂无约束', hint: 'allow / deny 会注入 planner 与 worker 的提示词。' })
          : h('ul', { style: { margin: 0, padding: 0, listStyle: 'none' } }, constraints.map((item, index) => h('li', {
            key: index + ':' + String(item?.kind) + ':' + String(item?.text),
            style: {
              display: 'flex',
              alignItems: 'flex-start',
              gap: '8px',
              padding: '5px 0',
              borderTop: '1px dashed ' + line,
            },
          },
          h(Chip, { tone: item?.kind === 'deny' ? 'red' : 'green', mono: true }, String(item?.kind ?? '')),
          h('span', { style: { flex: 1, minWidth: 0, wordBreak: 'break-word' } }, String(item?.text ?? ''))))),
      h('div', { style: { display: 'flex', gap: '6px', marginTop: '8px', flexWrap: 'wrap' } },
        h(SelectInput, {
          value: constraintKind,
          onChange: setConstraintKind,
          options: [{ value: 'allow', label: 'allow（允许）' }, { value: 'deny', label: 'deny（禁止）' }],
          style: { width: '128px' },
        }),
        h(TextInput, {
          value: constraintText,
          placeholder: '约束内容，例如：不得修改 src/ 以外的文件',
          onChange: setConstraintText,
          onKeyDown: (event) => { if (event.key === 'Enter') void addConstraint() },
          style: { flex: 1, minWidth: '180px' },
        }),
        h(ActionButton, { tone: 'primary', disabled: busy !== '', onClick: () => void addConstraint() }, busy === 'constraint-add' ? '提交中…' : '新增约束')))

      const scopeCard = h(SectionCard, {
        title: '测试范围',
        extra: h('span', { style: { color: muted, fontSize: '11px' } }, '覆盖分母 = 命中 scope 的实体'),
      },
      metaError
        ? h(EmptyState, { title: '范围数据待接入', hint: metaError + '（只读回显不可用，新增仍会写入 task.scope）' })
        : scope.length === 0
          ? h(EmptyState, { title: '尚未登记范围', hint: '登记实体/路径后，覆盖分母与覆盖图都会以它为基准。' })
          : h('div', { style: { display: 'flex', gap: '6px', flexWrap: 'wrap', padding: '4px 0' } }, scope.map((item, index) => h(Chip, {
            key: index + ':' + String(item?.kind) + ':' + String(item?.key),
            mono: true,
            title: String(item?.kind) + ':' + String(item?.key),
          }, String(item?.kind ?? '') + ':' + String(item?.key ?? '')))),
      h('div', { style: { display: 'flex', gap: '6px', marginTop: '8px', flexWrap: 'wrap' } },
        h(TextInput, {
          value: scopeKind,
          list: 'dsh-explore-scope-kinds',
          placeholder: 'kind（该任务的实体类型）',
          onChange: setScopeKind,
          style: { width: '130px' },
        }),
        h('datalist', { id: 'dsh-explore-scope-kinds' }, scopeKindOptions.map((kind) => h('option', { key: kind, value: kind }))),
        h(TextInput, {
          value: scopeKey,
          placeholder: '键 / 路径，例如 src/engine.js',
          onChange: setScopeKey,
          onKeyDown: (event) => { if (event.key === 'Enter') void addScope() },
          style: { flex: 1, minWidth: '180px' },
        }),
        h(ActionButton, { tone: 'primary', disabled: busy !== '', onClick: () => void addScope() }, busy === 'scope-add' ? '提交中…' : '登记范围')))

      const statsCard = h(SectionCard, {
        title: '健康统计',
        extra: h('span', { style: { color: muted, fontSize: '11px' } }, '快照 + /api/approvals'),
      },
      h('div', {
        style: {
          display: 'grid',
          gridTemplateColumns: 'repeat(auto-fit, minmax(124px, 1fr))',
          gap: '8px',
        },
      },
      h(StatCard, { label: '状态', value: h(StatusBadge, { domain: 'task', value: task.displayStatus ?? task.state }) }),
      h(StatCard, { label: '轮次', value: String(task.rounds ?? 0) + ' / ' + String(task.budget?.maxRounds ?? EM_DASH) }),
      h(StatCard, { label: '目标', value: metGoals + ' / ' + goals.length }),
      h(StatCard, {
        label: '覆盖',
        value: String(coverage.covered ?? 0) + ' / ' + String(coverage.total ?? 0),
        sub: String(coverage.unit ?? 'file'),
        bar: coverage.total > 0 ? (coverage.covered / coverage.total) : 0,
      }),
      h(StatCard, { label: '发现', value: String(counts.findings ?? 0) }),
      h(StatCard, { label: '事实', value: String(counts.facts ?? 0) }),
      h(StatCard, { label: '意图', value: String(counts.intents ?? 0) }),
      h(StatCard, { label: '实体', value: String(counts.entities ?? 0) }),
      h(StatCard, { label: '待办', value: String(todo.length) }),
      h(StatCard, { label: '待审批', value: pendingApprovals === null ? EM_DASH : String(pendingApprovals) })),
      h('div', {
        style: {
          display: 'flex',
          gap: '16px',
          flexWrap: 'wrap',
          color: muted,
          fontSize: '11px',
          marginTop: '10px',
          borderTop: '1px dashed ' + line,
          paddingTop: '8px',
        },
      },
      h('span', null, '时长 ' + (formatDuration(elapsed) ?? EM_DASH)),
      h('span', { title: '按创建→结束（运行中取最后更新时间）估算' }, '每轮耗时 ' + (formatDuration(perRound) ?? EM_DASH)),
      h('span', { title: '快照尚未提供 worker 计数' }, 'worker ' + EM_DASH),
      h('span', { title: '快照尚未提供失败计数' }, '失败 ' + EM_DASH)))

      const activityCard = h(SectionCard, {
        title: '最近活动',
        hint: '快照无 activities 字段；改用快照中 finding / fact / intent / goal 的最近写入项替代，无时间戳。',
      },
      activities.length === 0
        ? h(EmptyState, { title: '暂无活动', hint: '引擎写入事实、意图或发现后会出现在这里。' })
        : h('ul', { style: { margin: 0, padding: 0, listStyle: 'none' } }, activities.map((item) => {
          const meta = CARD_META[item.kind] ?? CARD_META.fact
          return h('li', {
            key: item.key,
            style: {
              display: 'flex',
              alignItems: 'baseline',
              gap: '8px',
              padding: '4px 0',
              borderTop: '1px dashed ' + line,
            },
          },
          h('span', {
            style: { width: '7px', height: '7px', borderRadius: '3px', background: meta.color, flexShrink: 0, alignSelf: 'center' },
          }),
          h('span', { style: { color: muted, fontSize: '11px', flexShrink: 0 } }, '[' + meta.label + ']'),
          h('span', { style: { minWidth: 0, wordBreak: 'break-word' } }, item.text))
        })))

      const reportCard = h(SectionCard, { title: '报告' },
        h('div', { style: { display: 'flex', gap: '8px', alignItems: 'center', flexWrap: 'wrap' } },
          h(ActionButton, { tone: 'primary', onClick: () => onOpenTab?.('report') }, '打开报告 tab'),
          task.reportPath
            ? h(Chip, { mono: true, title: task.reportPath }, task.reportPath)
            : h('span', { style: { color: muted, fontSize: '11.5px' } }, '尚未生成报告文件'),
          h('span', { style: { color: muted, fontSize: '11px' } }, '支持 Markdown 预览、复制、下载与 CSV/JSON 导出')))

      return h('div', {
        style: {
          flex: 1,
          minHeight: 0,
          overflow: 'auto',
          padding: '12px 16px 24px',
          boxSizing: 'border-box',
        },
      },
      h('div', { style: { display: 'flex', flexDirection: 'column', gap: '10px', maxWidth: '1080px' } },
        h('div', { style: { display: 'flex', alignItems: 'center', gap: '8px', minHeight: '18px', flexWrap: 'wrap' } },
          busy ? h('span', { style: { color: muted, fontSize: '11.5px' } }, '处理中…') : null,
          notice ? h(InlineNotice, { tone: notice.tone }, notice.text) : null,
          h('span', { style: { marginLeft: 'auto', display: 'inline-flex', alignItems: 'center', gap: '8px' } },
            h('span', { style: { color: muted, fontSize: '11px' } }, '快照 2s · 审批 5s'),
            h(ActionButton, {
              disabled: busy !== '',
              onClick: () => { reloadSnapshot?.(); reloadTaskMeta?.(); reloadApprovals() },
            }, '刷新'))),
        h(SectionCard, {
          title: '任务描述',
          extra: h('span', { style: { display: 'inline-flex', alignItems: 'center', gap: '6px' } },
            task.profile ? h(Chip, { mono: true }, task.profile) : null,
            h(Chip, { mono: true, title: task.id }, task.id)),
        },
        description
          ? h('div', { style: { whiteSpace: 'pre-wrap', wordBreak: 'break-word' } }, description)
          : h('div', { style: { color: muted } }, metaError ? '任务描述待接入（' + metaError + '）' : '暂无任务描述'),
        h('div', {
          style: { display: 'flex', gap: '14px', flexWrap: 'wrap', color: muted, fontSize: '11px', marginTop: '8px' },
        },
        h('span', { title: task.target, style: { minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis' } }, '目标：' + task.target),
        h('span', null, '创建 ' + formatTime(taskMeta?.createdAt ?? task.createdAt)),
        h('span', null, '更新 ', h(RelativeTime, { value: taskMeta?.updatedAt ?? task.updatedAt })))),
        goalsCard,
        todoCard,
        constraintsCard,
        scopeCard,
        statsCard,
        activityCard,
        reportCard),
      h(ConfirmDialog, {
        open: Boolean(goalDelete),
        title: '删除目标',
        message: goalDelete ? '确认删除目标「' + goalDelete.text + '」？删除只通知引擎，不会复活任务。' : '',
        confirmLabel: '删除',
        busy: busy === 'goal-delete',
        onCancel: () => setGoalDelete(null),
        onConfirm: () => void deleteGoal(),
      }))
    }

    // ── Findings tab ─────────────────────────────────────────────────────────

    /** Canonical finding status order from the shared client table. */
    const FINDING_STATUS_OPTIONS = Object.keys(CLIENT_STATUS.finding)
    const SEVERITY_OPTIONS = ['critical', 'high', 'medium', 'low', 'info']

    /**
     * 发现: server-filtered list, inline status PATCH, detail Sheet (report /
     * evidence / retests / approvals) and the export links. Polls at 3s while
     * active (spec §4.3).
     */
    function FindingsTab(props) {
      const { active, task, snap, findingFocus } = props
      const taskId = task.id
      const [rows, setRows] = React.useState([])
      const [loaded, setLoaded] = React.useState(false)
      const [error, setError] = React.useState('')
      const [severity, setSeverity] = React.useState('')
      const [status, setStatus] = React.useState('')
      const [page, setPage] = React.useState(1)
      const [pageSize, setPageSize] = React.useState(20)
      const [selected, setSelected] = React.useState(null)
      const [pendingId, setPendingId] = React.useState('')
      const [notice, setNotice] = React.useState(null)

      const load = React.useCallback(async () => {
        const params = new URLSearchParams({ taskId })
        if (severity) params.set('severity', severity)
        if (status) params.set('status', status)
        try {
          const payload = await requestJson(API + '/findings?' + params.toString())
          setRows(sortNewest(listOf(payload, 'findings'), 'createdAt'))
          setError('')
        } catch (exc) {
          // Keep the last good rows; the banner reports the failed poll.
          setError('发现读取失败：' + (exc?.message || exc))
        } finally {
          setLoaded(true)
        }
      }, [taskId, severity, status])

      const reload = useActivePoll(active, 3000, load, taskId + '|' + severity + '|' + status)

      React.useEffect(() => { setPage(1) }, [taskId, severity, status])

      // A retest's 「漏洞详情」 asks this tab to open one exact finding. The
      // request is applied once: the row arrives with the next list read, and
      // the tab's own filters may hide it, so they are cleared first.
      const appliedFindingFocus = React.useRef(0)
      React.useEffect(() => {
        const requested = findingFocus?.findingId
        if (!requested) return
        if (appliedFindingFocus.current === findingFocus.nonce) return
        if (severity !== '' || status !== '') {
          setSeverity('')
          setStatus('')
          return
        }
        const index = rows.findIndex((item) => item.id === requested)
        if (index < 0) return
        appliedFindingFocus.current = findingFocus.nonce
        setSelected(rows[index])
        // Land on the page that actually holds the row, so closing the Sheet
        // leaves the requested finding visible in the list.
        setPage(Math.floor(index / pageSize) + 1)
      }, [findingFocus, rows, severity, status, pageSize])

      const total = rows.length
      const pageCount = Math.max(1, Math.ceil(total / pageSize))
      const currentPage = Math.min(page, pageCount)
      const pageRows = rows.slice((currentPage - 1) * pageSize, currentPage * pageSize)
      const filtered = severity !== '' || status !== ''

      const changeStatus = async (finding, nextStatus) => {
        setPendingId(finding.id)
        setNotice(null)
        try {
          await patchJson(API + '/findings', { id: finding.id, status: nextStatus })
          setRows((current) => current.map((item) => (item.id === finding.id ? { ...item, status: nextStatus } : item)))
          setNotice({ tone: 'ok', text: '已改为「' + statusLabel('finding', nextStatus) + '」' })
          reload()
        } catch (exc) {
          const approvalId = exc?.payload?.approvalId
          setNotice({
            tone: 'error',
            text: exc?.status === 409
              ? '需要审批：高危发现确认前需人类审批' + (approvalId ? '（审批 ' + approvalId + '）' : '')
              : '动作失败：' + (exc?.message || exc),
          })
        } finally {
          setPendingId('')
        }
      }

      const columns = [
        {
          key: 'severity',
          label: '严重度',
          width: '84px',
          render: (item) => h(StatusBadge, { domain: 'severity', value: item.severity ?? 'info' }),
        },
        {
          key: 'status',
          label: '状态',
          width: '146px',
          render: (item) => h('select', {
            value: item.status ?? 'pending',
            disabled: pendingId === item.id,
            title: '行内修改处置状态（PATCH /api/findings）',
            onClick: (event) => event.stopPropagation(),
            onMouseDown: (event) => event.stopPropagation(),
            onChange: (event) => { void changeStatus(item, event.target.value) },
            style: {
              height: '24px',
              padding: '0 4px',
              borderRadius: '5px',
              border: '1px solid ' + line,
              background: surface,
              color: ink,
              fontSize: '11px',
            },
          }, FINDING_STATUS_OPTIONS.map((value) => h('option', { key: value, value }, statusLabel('finding', value)))),
        },
        {
          key: 'name',
          label: '标题',
          render: (item) => h('div', {
            title: item.summary || item.name || item.id,
            style: { maxWidth: '560px', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
          }, item.name || item.summary || item.id),
        },
        {
          // `worker` is the finding row's `payload.worker` (spec §4.3 asks for a
          // 来源 column); a legacy/synthesized row may not carry one, so the
          // cell keeps the em dash instead of inventing a producer.
          key: 'worker',
          label: '来源',
          width: '132px',
          render: (item) => {
            const worker = item?.worker ?? item?.payload?.worker ?? null
            return h('span', {
              title: worker ? '来源：' + String(worker) : '该发现未记录 worker 来源',
              style: {
                display: 'block',
                maxWidth: '122px',
                overflow: 'hidden',
                textOverflow: 'ellipsis',
                fontFamily: MONO_FONT,
                fontSize: '11px',
                color: worker ? accent : muted,
              },
            }, worker ? String(worker) : EM_DASH)
          },
        },
        {
          key: 'evidence',
          label: '证据',
          width: '52px',
          align: 'right',
          numeric: true,
          render: (item) => h('span', { title: '证据数：优先 evidenceCount，其次锚定资产数' }, String(evidenceCountOf(item))),
        },
        {
          key: 'createdAt',
          label: '时间',
          width: '104px',
          render: (item) => h(RelativeTime, { value: item.createdAt }),
        },
      ]

      return h('div', {
        style: {
          flex: 1,
          minHeight: 0,
          display: 'flex',
          flexDirection: 'column',
          padding: '12px 16px 14px',
          gap: '10px',
          boxSizing: 'border-box',
        },
      },
      h('div', { style: { display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap', flexShrink: 0 } },
        h(SelectInput, {
          value: severity,
          ariaLabel: '按严重度筛选',
          options: [{ value: '', label: '全部严重度' }, ...SEVERITY_OPTIONS.map((value) => ({ value, label: statusLabel('severity', value) }))],
          onChange: setSeverity,
          style: { width: '130px' },
        }),
        h(SelectInput, {
          value: status,
          ariaLabel: '按状态筛选',
          options: [{ value: '', label: '全部状态' }, ...FINDING_STATUS_OPTIONS.map((value) => ({ value, label: statusLabel('finding', value) }))],
          onChange: setStatus,
          style: { width: '130px' },
        }),
        h(ActionButton, { onClick: () => reload(), title: '立即刷新（自动轮询 3s）' }, '刷新'),
        h('span', { style: { marginLeft: 'auto', display: 'inline-flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap' } },
          h('span', { style: { color: muted, fontSize: '11px' } }, total + ' 条' + (filtered ? '（已筛选）' : '')),
          h(FindingsExportLinks, { taskId }))),
      notice ? h(InlineNotice, { tone: notice.tone }, notice.text) : null,
      error ? h(InlineNotice, { tone: 'error' }, error) : null,
      !loaded && !error
        ? h('div', { style: { color: muted, padding: '10px 2px' } }, '读取中…')
        : h(DataTable, {
          columns,
          rows: pageRows,
          onRowClick: (item) => setSelected(item),
          empty: filtered ? '没有符合筛选条件的发现' : '暂无发现',
          emptyHint: filtered
            ? '调整严重度 / 状态筛选后重试。'
            : 'worker 记录发现后会出现在这里；列表与筛选由 /api/findings 提供。',
          rowKey: (item) => item.id,
          footer: h(Pager, {
            page: currentPage,
            pageSize,
            total,
            onPage: setPage,
            onPageSize: (value) => { setPageSize(value); setPage(1) },
          }),
        }),
      h(FindingSheet, {
        open: Boolean(selected),
        finding: selected,
        taskId,
        graph: snap?.graph ?? null,
        onClose: () => setSelected(null),
      }))
    }

    /**
     * Finding detail Sheet: summary, evidence/PoC, report, anchored assets,
     * retest history and approval records. All three reads are independent, so
     * one failed route degrades only its own section.
     */
    function FindingSheet(props) {
      const { open, finding, taskId, graph, onClose } = props
      const findingId = finding?.id ?? ''
      const [detail, setDetail] = React.useState(null)
      const [approvals, setApprovals] = React.useState([])
      const [retests, setRetests] = React.useState([])
      const [error, setError] = React.useState('')
      const [loading, setLoading] = React.useState(false)
      const [tick, setTick] = React.useState(0)

      React.useEffect(() => {
        if (!open || !findingId) return undefined
        let cancelled = false
        setLoading(true)
        setError('')
        setDetail(null)
        setApprovals([])
        setRetests([])
        Promise.allSettled([
          requestJson(API + '/findings?id=' + encodeURIComponent(findingId)),
          // The approvals list is paged server-side and has no finding filter,
          // so this asks for the largest allowed page and narrows it here. A
          // finding older than that window shows no approval row rather than a
          // truncated one presented as complete.
          requestJson(API + '/approvals?taskId=' + encodeURIComponent(taskId) + '&page=1&size=200'),
          requestJson(API + '/retests?findingId=' + encodeURIComponent(findingId)),
        ]).then((results) => {
          if (cancelled) return
          const detailResult = results[0]
          if (detailResult.status === 'fulfilled') {
            setDetail(detailResult.value?.finding ?? null)
          } else {
            setError('发现详情读取失败：' + (detailResult.reason?.message || detailResult.reason))
          }
          if (results[1].status === 'fulfilled') {
            setApprovals(listOf(results[1].value, 'approvals').filter((row) => row.findingId === findingId))
          }
          if (results[2].status === 'fulfilled') {
            setRetests(listOf(results[2].value, 'retests'))
          }
          setLoading(false)
        })
        return () => { cancelled = true }
      }, [open, findingId, taskId, tick])

      const record = detail ?? finding ?? null
      const section = (title, content) => h('div', { style: { marginBottom: '12px' } },
        h('div', { style: { fontWeight: 600, fontSize: '11.5px', marginBottom: '4px' } }, title),
        content)
      const block = (text) => (text !== undefined && text !== null && String(text).trim() !== '')
        ? h('div', {
          style: {
            whiteSpace: 'pre-wrap',
            wordBreak: 'break-word',
            background: raised,
            border: '1px solid ' + line,
            borderRadius: '6px',
            padding: '8px 10px',
          },
        }, String(text))
        : h('div', { style: { color: muted } }, EM_DASH)

      return h(Sheet, {
        open,
        title: record?.name || '发现详情',
        subtitle: findingId,
        onClose,
        footer: h(React.Fragment, null,
          h(ActionButton, { onClick: () => setTick((value) => value + 1), disabled: loading }, '刷新'),
          h('span', { style: { marginLeft: 'auto', color: muted, fontSize: '11px' } },
            record?.updatedAt ? '更新于 ' + formatTime(record.updatedAt) : '')),
      },
      loading && !record ? h('div', { style: { color: muted } }, '读取中…') : null,
      error ? h(InlineNotice, { tone: 'error' }, error) : null,
      record
        ? h(React.Fragment, null,
          h('div', { style: { display: 'flex', gap: '6px', flexWrap: 'wrap', marginBottom: '10px' } },
            h(StatusBadge, { domain: 'severity', value: record.severity ?? 'info' }),
            h(StatusBadge, { domain: 'finding', value: record.status ?? 'pending' }),
            record.vulnclass ? h(Chip, { tone: 'violet' }, String(record.vulnclass)) : null,
            record.worker ? h(Chip, { mono: true, title: 'worker' }, String(record.worker)) : null,
            record.reportStale ? h(Chip, { tone: 'amber', title: '报告可能过期' }, '报告过期') : null,
            h(Chip, { mono: true, title: record.id }, record.id)),
          h('div', { style: { display: 'flex', gap: '16px', flexWrap: 'wrap', color: muted, fontSize: '11px', marginBottom: '10px' } },
            h('span', null, '创建 ' + formatTime(record.createdAt)),
            h('span', null, '更新 ' + formatTime(record.updatedAt))),
          section('摘要', block(record.summary)),
          section('证据 / PoC', block(record.evidence)),
          section('报告', (record.report && String(record.report).trim() !== '')
            ? h('pre', {
              style: {
                margin: 0,
                whiteSpace: 'pre-wrap',
                wordBreak: 'break-word',
                fontFamily: MONO_FONT,
                fontSize: '11.5px',
                background: raised,
                border: '1px solid ' + line,
                borderRadius: '6px',
                padding: '8px 10px',
                maxHeight: '320px',
                overflow: 'auto',
              },
            }, String(record.report))
            : h('div', { style: { color: muted } }, '暂无报告')),
          section('锚定资产', (Array.isArray(record.assetIds) && record.assetIds.length > 0)
            ? h('div', { style: { display: 'flex', gap: '4px', flexWrap: 'wrap' } },
              record.assetIds.map((id) => h(Chip, { key: String(id), mono: true }, String(id))))
            : h('div', { style: { color: muted } }, '无锚定资产')),
          section('血缘', (() => {
            const lineage = nodeLineage(graph, findingId)
            if (lineage.upstream.length === 0 && lineage.downstream.length === 0) {
              return h('div', { style: { color: muted } }, '快照中没有与该发现相连的上 / 下游节点')
            }
            const linkLine = (entry, bucket) => h('div', {
              key: bucket + ':' + entry.id + ':' + entry.relation,
              style: {
                display: 'flex',
                alignItems: 'center',
                gap: '6px',
                padding: '3px 0',
                borderTop: '1px dashed ' + line,
                minWidth: 0,
              },
            },
            h(Chip, { tone: 'slate', title: entry.relation }, REL_LABELS[entry.relation] ?? entry.relation),
            h('span', { style: { color: muted, fontSize: '10.5px', flexShrink: 0 } },
              (CARD_META[entry.kind] ?? CARD_META.fact).label),
            h('span', {
              title: entry.id,
              style: { minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
            }, entry.label))
            return h('div', { style: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(200px, 1fr))', gap: '8px' } },
              h('div', null,
                h('div', { style: { color: muted, fontSize: '10.5px' } }, '上游 · 由此而来（' + lineage.upstream.length + '）'),
                lineage.upstream.length === 0
                  ? h('div', { style: { color: muted } }, '无上游')
                  : lineage.upstream.map((entry) => linkLine(entry, 'up'))),
              h('div', null,
                h('div', { style: { color: muted, fontSize: '10.5px' } }, '下游 · 由此产生（' + lineage.downstream.length + '）'),
                lineage.downstream.length === 0
                  ? h('div', { style: { color: muted } }, '无下游')
                  : lineage.downstream.map((entry) => linkLine(entry, 'down'))))
          })()),
          section('复核记录', retests.length === 0
            ? h('div', { style: { color: muted } }, '暂无复测记录')
            : h('ul', { style: { margin: 0, padding: 0, listStyle: 'none' } }, retests.map((item) => h('li', {
              key: item.id,
              style: {
                display: 'flex',
                alignItems: 'center',
                gap: '8px',
                padding: '5px 0',
                borderTop: '1px dashed ' + line,
              },
            },
            h(StatusBadge, { domain: 'retest', value: item.status }),
            h(StatusBadge, { domain: 'verdict', value: item.verdict ?? '' }),
            h('span', {
              style: { flex: 1, minWidth: 0, color: muted, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
            }, item.notes || item.summary || EM_DASH),
            h(RelativeTime, { value: item.createdAt }))))),
          section('审批记录', approvals.length === 0
            ? h('div', { style: { color: muted } }, '暂无审批记录')
            : h('ul', { style: { margin: 0, padding: 0, listStyle: 'none' } }, approvals.map((item) => h('li', {
              key: item.id,
              style: { padding: '5px 0', borderTop: '1px dashed ' + line },
            },
            h('div', { style: { display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' } },
              h(StatusBadge, { domain: 'approval', value: item.status }),
              h(StatusBadge, { domain: 'execution', value: item.executionStatus }),
              h('span', { style: { marginLeft: 'auto' } }, h(RelativeTime, { value: item.createdAt }))),
            item.reason
              ? h('div', { style: { color: muted, fontSize: '11px', marginTop: '2px', wordBreak: 'break-word' } }, String(item.reason))
              : null)))))
        : null)
    }

    // ── Assets tab ───────────────────────────────────────────────────────────

    /**
     * 测试资产: kind tabs with counts, table (kind/key/anchors/inScope/
     * updatedAt), add Sheet, remove confirmation, pagination and detail Sheet.
     * `/api/assets` is Task 7's route; while it is unmounted the tab falls back
     * to the task's scope rows (or the snapshot graph entities) and says so
     * instead of showing a fake list.
     */
    function AssetsTab(props) {
      const { active, task, snap, taskMeta, metaError, reloadTaskMeta } = props
      const taskId = task.id
      const [assets, setAssets] = React.useState([])
      const [missingRoute, setMissingRoute] = React.useState(false)
      const [loaded, setLoaded] = React.useState(false)
      const [error, setError] = React.useState('')
      const [kindFilter, setKindFilter] = React.useState('all')
      const [page, setPage] = React.useState(1)
      const [pageSize, setPageSize] = React.useState(20)
      const [selected, setSelected] = React.useState(null)
      const [addOpen, setAddOpen] = React.useState(false)
      const [addError, setAddError] = React.useState('')
      const [removeTarget, setRemoveTarget] = React.useState(null)
      const [busy, setBusy] = React.useState('')
      const [notice, setNotice] = React.useState(null)

      const load = React.useCallback(async () => {
        try {
          const payload = await requestJson(API + '/assets?taskId=' + encodeURIComponent(taskId))
          setAssets(listOf(payload, 'assets').map(normalizeAsset))
          setMissingRoute(false)
          setError('')
        } catch (exc) {
          if (exc?.status === 404 || exc?.status === 405) {
            // Task 7 has not mounted the route yet: degrade to scope rows.
            setAssets([])
            setMissingRoute(true)
            setError('')
          } else {
            setError('资产读取失败：' + (exc?.message || exc))
          }
        } finally {
          setLoaded(true)
        }
      }, [taskId])

      useActivePoll(active, 0, load, taskId)

      React.useEffect(() => { setPage(1) }, [taskId, kindFilter])

      const scopeRows = assetRowsFromScope(taskMeta?.scope)
      const graphRows = assetRowsFromGraph(snap)
      const rows = missingRoute ? (scopeRows.length > 0 ? scopeRows : graphRows) : assets
      const usingGraphFallback = missingRoute && scopeRows.length === 0 && graphRows.length > 0
      const kinds = assetKinds(rows)
      const visible = kindFilter === 'all' ? rows : rows.filter((item) => item.kind === kindFilter)
      const total = visible.length
      const pageCount = Math.max(1, Math.ceil(total / pageSize))
      const currentPage = Math.min(page, pageCount)
      const pageRows = visible.slice((currentPage - 1) * pageSize, currentPage * pageSize)
      // Kind choices come from what this task already carries (asset rows, the
      // profile's coverage lanes, scope rows) — never a hard-coded list, and an
      // empty list is a valid state: the editor then asks for a free-form kind.
      const kindChoices = kindCandidates(
        kinds.map((entry) => entry.kind),
        snapshotKinds(snap),
        scopeRows.map((entry) => entry.kind),
      )
      const defaultKind = kindFilter === 'all' ? (kindChoices[0] ?? '') : kindFilter

      const runAssetWrite = async (action, kind, key) => {
        setBusy(action)
        setNotice(null)
        try {
          await writeAsset(taskId, action, kind, key)
          setNotice({
            tone: 'ok',
            text: action === 'add' ? '已登记 ' + kind + ':' + key : '已移出 ' + kind + ':' + key,
          })
          setSelected(null)
          setRemoveTarget(null)
          await load()
          reloadTaskMeta?.()
          return { ok: true, error: '' }
        } catch (exc) {
          // A 400 is the route refusing this exact kind/key (unknown kind for the
          // active profile, unusable path): it is reported, never replayed.
          const reason = exc?.message || exc
          const message = exc?.status === 400
            ? (action === 'add'
              ? '资产接口拒绝了该登记（400）：' + reason
              : '资产接口拒绝了该移出（400）：' + reason)
            : '动作失败：' + reason
          setNotice({ tone: 'error', text: message })
          return { ok: false, error: message }
        } finally {
          setBusy('')
        }
      }

      const columns = [
        {
          key: 'kind',
          label: '类型',
          width: '108px',
          render: (item) => h(Chip, { mono: true, title: item.kind }, item.kind),
        },
        {
          key: 'key',
          label: '键 / 路径',
          maxWidth: '620px',
          render: (item) => h('span', {
            title: item.key,
            style: {
              display: 'block',
              overflow: 'hidden',
              textOverflow: 'ellipsis',
              fontFamily: MONO_FONT,
              fontSize: '11.5px',
            },
          }, formatCell(item.key)),
        },
        {
          key: 'anchors',
          label: '锚定',
          width: '58px',
          align: 'right',
          numeric: true,
          render: (item) => (item.anchors === null ? EM_DASH : String(item.anchors)),
        },
        {
          key: 'inScope',
          label: '范围',
          width: '78px',
          render: (item) => (item.inScope === null
            ? EM_DASH
            : h(Chip, { tone: item.inScope ? 'green' : 'slate' }, item.inScope ? '范围内' : '范围外')),
        },
        {
          key: 'updatedAt',
          label: '更新',
          width: '100px',
          render: (item) => h(RelativeTime, { value: item.updatedAt }),
        },
        {
          // The remove action detaches a `task.scope` row, so an entity that is
          // already `inScope: false` has nothing to detach: the Host answers
          // `404 scope entry not found`. Such a row shows a disabled button
          // instead of offering an action that must fail.
          key: 'actions',
          label: '',
          width: '64px',
          sticky: true,
          render: (item) => {
            const removable = item.inScope !== false
            return h('span', {
              style: { display: 'inline-flex' },
              onClick: (event) => event.stopPropagation(),
              onMouseDown: (event) => event.stopPropagation(),
            }, h(ActionButton, {
              tone: 'danger',
              title: removable
                ? '只移出 scope，实体与证据保留'
                : '该资产不在 scope 内，无可移出的范围条目',
              disabled: busy !== '' || !removable,
              onClick: () => setRemoveTarget(item),
            }, removable ? '移出' : '范围外'))
          },
        },
      ]

      const kindTabs = [{ kind: 'all', count: rows.length }, ...kinds]

      return h('div', {
        style: {
          flex: 1,
          minHeight: 0,
          display: 'flex',
          flexDirection: 'column',
          padding: '12px 16px 14px',
          gap: '10px',
          boxSizing: 'border-box',
        },
      },
      h('div', { style: { display: 'flex', alignItems: 'center', gap: '4px', flexWrap: 'wrap', flexShrink: 0 } },
        kindTabs.map((entry) => h('button', {
          key: entry.kind,
          type: 'button',
          onClick: () => setKindFilter(entry.kind),
          style: {
            ...tabStyle(kindFilter === entry.kind),
            height: '26px',
            padding: '0 9px',
            fontSize: '11.5px',
          },
        },
        entry.kind === 'all' ? '全部' : entry.kind,
        h('span', { style: { color: kindFilter === entry.kind ? ink : muted, fontWeight: 400 } }, String(entry.count)))),
        h('span', { style: { marginLeft: 'auto', display: 'inline-flex', alignItems: 'center', gap: '6px' } },
          h(ActionButton, { tone: 'primary', onClick: () => { setAddError(''); setAddOpen(true) } }, '新增范围'),
          h(ActionButton, { onClick: () => { void load() } }, '刷新'))),
      notice ? h(InlineNotice, { tone: notice.tone }, notice.text) : null,
      missingRoute
        ? h(InlineNotice, null,
          usingGraphFallback
            ? '资产接口 /api/assets 待接入（Task 7）；下表来自快照图实体（快照未投影真实 kind，统一显示 entity），锚定 / 更新时间显示 ' + EM_DASH + '。'
            : '资产接口 /api/assets 待接入（Task 7）；下表来自任务 scope 登记，锚定 / 更新时间显示 ' + EM_DASH
              + '。新增与移出仍会通过 /api/scope 生效。')
        : null,
      missingRoute && metaError ? h(InlineNotice, { tone: 'error' }, '任务详情不可用：' + metaError) : null,
      error ? h(InlineNotice, { tone: 'error' }, error) : null,
      !loaded && !error
        ? h('div', { style: { color: muted, padding: '10px 2px' } }, '读取中…')
        : h(DataTable, {
          columns,
          rows: pageRows,
          onRowClick: (item) => setSelected(item),
          empty: kindFilter === 'all' ? '暂无测试资产' : '该类型暂无资产',
          emptyHint: missingRoute
            ? '资产接口待接入；在总览的范围管理登记实体后会在此回显。'
            : '用「新增范围」登记实体，覆盖分母随之变化。',
          rowKey: (item) => item.id,
          footer: h(Pager, {
            page: currentPage,
            pageSize,
            total,
            onPage: setPage,
            onPageSize: (value) => { setPageSize(value); setPage(1) },
          }),
        }),
      h(Sheet, {
        open: Boolean(selected),
        title: selected ? selected.kind + ' · ' + selected.key : '资产详情',
        subtitle: missingRoute
          ? (usingGraphFallback ? '快照图实体（/api/assets 待接入）' : 'scope 登记（/api/assets 待接入）')
          : '来自 /api/assets',
        onClose: () => setSelected(null),
        footer: selected
          ? h(React.Fragment, null,
            h(ActionButton, { onClick: () => setSelected(null) }, '关闭'),
            h('span', { style: { marginLeft: 'auto' } },
              selected.inScope === false
                ? null
                : h(ActionButton, {
                  tone: 'danger',
                  disabled: busy !== '',
                  onClick: () => setRemoveTarget(selected),
                }, '移出范围')))
          : null,
      },
      selected
        ? h('div', null,
          h('div', { style: { display: 'flex', gap: '6px', flexWrap: 'wrap', marginBottom: '10px' } },
            h(Chip, { mono: true }, selected.kind),
            h(Chip, {
              tone: selected.inScope === false ? 'slate' : selected.inScope === true ? 'green' : 'neutral',
            }, selected.inScope === false ? '范围外' : selected.inScope === true ? '范围内' : '范围未知'),
            h(Chip, { mono: true, title: selected.key }, selected.key)),
          kvRow('ID', h('span', { style: { fontFamily: MONO_FONT } }, selected.id)),
          kvRow('类型', selected.kind),
          kvRow('键 / 路径', selected.key || EM_DASH),
          kvRow('锚定证据', selected.anchors === null ? EM_DASH : String(selected.anchors)),
          kvRow('范围', selected.inScope === null ? EM_DASH : (selected.inScope ? '范围内' : '范围外')),
          kvRow('更新时间', h(RelativeTime, { value: selected.updatedAt })),
          h('div', { style: { color: muted, fontSize: '11px', marginTop: '10px' } },
            '移出只解除 scope 关联，实体与已记录的证据保留（spec §2.7）。'))
        : null),
      h(AssetAddSheet, {
        open: addOpen,
        defaultKind,
        kinds: kindChoices,
        busy: busy === 'add',
        error: addError,
        onClose: () => setAddOpen(false),
        onSubmit: (kind, key) => {
          setAddError('')
          void runAssetWrite('add', kind, key).then((result) => {
            if (result.ok) setAddOpen(false)
            else setAddError(result.error)
          })
        },
      }),
      h(ConfirmDialog, {
        open: Boolean(removeTarget),
        title: '移出测试范围',
        message: removeTarget
          ? '确认将 ' + removeTarget.kind + ':' + removeTarget.key + ' 移出 scope？实体与已记录证据保留，只解除范围关联。'
          : '',
        confirmLabel: '移出',
        busy: busy === 'delete',
        onCancel: () => setRemoveTarget(null),
        onConfirm: () => {
          // A row that is already out of scope has no scope entry to delete, so
          // the dialog can never send a request the Host must answer with 404.
          if (removeTarget && removeTarget.inScope !== false) {
            void runAssetWrite('delete', removeTarget.kind, removeTarget.key)
          }
        },
      }))
    }

    /** 新增范围 Sheet: free-form kind (with datalist) + key, POST /api/assets. */
    function AssetAddSheet(props) {
      const { open, defaultKind, kinds, busy, error, onClose, onSubmit } = props
      // No default kind is invented: the task's own kinds are offered when it
      // has any, otherwise the field stays empty and `kind` must be typed. A
      // hard-coded `file` would register the wrong kind on every other profile.
      const [kind, setKind] = React.useState(defaultKind || '')
      const [key, setKey] = React.useState('')
      const [localError, setLocalError] = React.useState('')
      React.useEffect(() => {
        if (!open) return
        setKind(defaultKind || '')
        setKey('')
        setLocalError('')
      }, [open, defaultKind])
      const submit = () => {
        const nextKind = kind.trim()
        const nextKey = key.trim()
        if (!nextKind) { setLocalError('请填写类型（kind）'); return }
        if (!nextKey) { setLocalError('请填写键（key / 路径）'); return }
        setLocalError('')
        onSubmit?.(nextKind, nextKey)
      }
      const listId = 'dsh-explore-asset-kinds'
      return h(Sheet, {
        open,
        title: '新增测试范围',
        subtitle: 'POST /api/assets（不可用时回退 /api/scope）',
        onClose,
        footer: h(React.Fragment, null,
          h(ActionButton, { onClick: onClose, disabled: busy }, '取消'),
          h('span', { style: { marginLeft: 'auto' } },
            h(ActionButton, { tone: 'primary', onClick: submit, disabled: busy }, busy ? '提交中…' : '登记'))),
      },
      h('div', { style: { display: 'flex', flexDirection: 'column', gap: '10px' } },
        h('div', null,
          h('div', { style: { color: muted, fontSize: '11px', marginBottom: '4px' } }, '类型（kind）'),
          h(TextInput, {
            value: kind,
            onChange: setKind,
            list: listId,
            placeholder: kinds.length > 0 ? '该任务已登记的类型，或自定义' : '该 profile 的实体类型',
          }),
          h('datalist', { id: listId }, kinds.map((value) => h('option', { key: value, value })))),
        h('div', null,
          h('div', { style: { color: muted, fontSize: '11px', marginBottom: '4px' } }, '键（key / 路径）'),
          h(TextInput, {
            value: key,
            onChange: setKey,
            placeholder: '例如 src/engine.js',
            onKeyDown: (event) => { if (event.key === 'Enter') submit() },
          })),
        h('div', { style: { color: muted, fontSize: '11px' } },
          '登记后写入 task.scope 并创建实体；覆盖分母随 scope 变化（spec §2.7）。'),
        localError ? h(InlineNotice, { tone: 'error' }, localError) : null,
        error ? h(InlineNotice, { tone: 'error' }, error) : null))
    }

    // ── Coverage tab ─────────────────────────────────────────────────────────

    /**
     * 资产覆盖图: a real SVG graph of `GET /api/coverage-graph`
     * (`{nodes, edges, groups}`).
     *
     * One lane per entity kind (ordered by the server's `groups[].order`), a
     * node box per entity, bezier `<path>` edges for the containment relations,
     * and the three coverage colors (covered / uncovered / out of scope). A fold
     * node is a dashed pill that expands to its hidden member ids on click; any
     * other node opens the detail Sheet. Pan, wheel zoom and 「适应」 keep large
     * graphs navigable, and the graph is read on entry and on manual refresh
     * only (spec §4.3). A missing route degrades to an explicit empty state that
     * still shows the snapshot's simplified coverage numbers.
     */
    function CoverageTab(props) {
      const { active, task, snap } = props
      const taskId = task.id
      const [graph, setGraph] = React.useState({ nodes: [], edges: [], groups: [] })
      const [missingRoute, setMissingRoute] = React.useState(false)
      const [loaded, setLoaded] = React.useState(false)
      const [error, setError] = React.useState('')
      const [selected, setSelected] = React.useState(null)
      const [expanded, setExpanded] = React.useState(() => new Set())
      const [view, setView] = React.useState({ x: 0, y: 0, k: 1 })
      const [size, setSize] = React.useState({ w: 960, h: 480 })
      const containerRef = React.useRef(null)
      const viewRef = React.useRef(view)
      const dragRef = React.useRef(null)
      const fittedRef = React.useRef('')
      viewRef.current = view

      const load = React.useCallback(async () => {
        try {
          const payload = await requestJson(API + '/coverage-graph?taskId=' + encodeURIComponent(taskId))
          setGraph(normalizeCoverageGraph(payload))
          setMissingRoute(false)
          setError('')
        } catch (exc) {
          if (exc?.status === 404 || exc?.status === 405) {
            setGraph({ nodes: [], edges: [], groups: [] })
            setMissingRoute(true)
            setError('')
          } else {
            setError('覆盖图读取失败：' + (exc?.message || exc))
          }
        } finally {
          setLoaded(true)
        }
      }, [taskId])

      const reload = useActivePoll(active, 0, load, taskId)

      const nodes = graph.nodes
      const groups = React.useMemo(() => coverageGroups(nodes, graph.groups), [nodes, graph.groups])
      const layout = React.useMemo(() => coverageLayout(groups), [groups])
      // Fold nodes are synthetic (one per folded kind), so the three coverage
      // counts describe entity nodes only and the fold pills are counted apart.
      const counts = React.useMemo(() => {
        let covered = 0
        let uncovered = 0
        let out = 0
        let folds = 0
        for (const node of nodes) {
          if (node.kind === 'fold') {
            folds += 1
            continue
          }
          const state = coverageState(node)
          if (state === 'covered') covered += 1
          else if (state === 'uncovered') uncovered += 1
          else out += 1
        }
        return { covered, uncovered, out, folds, entities: covered + uncovered + out }
      }, [nodes])
      const expandedFolds = nodes.filter((node) => node.kind === 'fold' && expanded.has(node.id))
      const selectedRelations = selected
        ? graph.edges.filter((edge) => edge.from === selected.id || edge.to === selected.id)
        : []
      const labelOf = (id) => {
        const node = nodes.find((item) => item.id === id)
        return node ? (node.label || node.id) : id
      }
      const toggleFold = (id) => {
        setExpanded((current) => {
          const next = new Set(current)
          if (next.has(id)) next.delete(id)
          else next.add(id)
          return next
        })
      }
      // A fold node's click is its expand toggle: its members are only ids the
      // Host already returned, so expanding lists them in the member strip
      // instead of pretending they are laid-out nodes. The strip carries the
      // 「详情」 action, so a fold node still reaches the detail Sheet.
      const activateNode = (node) => {
        if (node.kind === 'fold' && Array.isArray(node.members) && node.members.length > 0) {
          toggleFold(node.id)
          return
        }
        setSelected(node)
      }

      // Measure the canvas so 「适应」 can fit the whole graph into the pane.
      React.useEffect(() => {
        const element = containerRef.current
        if (!element || typeof ResizeObserver === 'undefined') return undefined
        const measure = () => setSize({
          w: element.clientWidth || 960,
          h: element.clientHeight || 480,
        })
        const observer = new ResizeObserver(measure)
        observer.observe(element)
        measure()
        return () => observer.disconnect()
      }, [active, nodes.length])

      const fit = React.useCallback(() => {
        const { width, height } = layout
        if (width <= 0 || height <= 0) return
        const k = Math.min(1.6, Math.max(0.2, Math.min((size.w - 24) / width, (size.h - 24) / height)))
        setView({
          x: Math.max(8, (size.w - width * k) / 2),
          y: Math.max(8, (size.h - height * k) / 2),
          k,
        })
      }, [layout, size.w, size.h])

      // Fit once per (task, graph, canvas size); a manual pan/zoom is never
      // overridden afterwards because this tab does not poll.
      React.useEffect(() => {
        if (!active || nodes.length === 0) return undefined
        const stamp = taskId + '#' + nodes.length + '#' + groups.length + '#' + size.w + 'x' + size.h
        if (fittedRef.current === stamp) return undefined
        const timer = setTimeout(() => {
          fit()
          fittedRef.current = stamp
        }, 60)
        return () => clearTimeout(timer)
      }, [active, taskId, nodes.length, groups.length, size.w, size.h, fit])

      // Wheel zoom at the cursor; React's wheel handler is passive, so this is
      // a native non-passive listener like the 探索链路 graph.
      React.useEffect(() => {
        const element = containerRef.current
        if (!element) return undefined
        const onWheel = (event) => {
          event.preventDefault()
          const rect = element.getBoundingClientRect()
          const current = viewRef.current
          const k = Math.min(3, Math.max(0.2, current.k * Math.exp(-event.deltaY * 0.0015)))
          const sx = event.clientX - rect.left
          const sy = event.clientY - rect.top
          setView({
            x: sx - ((sx - current.x) / current.k) * k,
            y: sy - ((sy - current.y) / current.k) * k,
            k,
          })
        }
        element.addEventListener('wheel', onWheel, { passive: false })
        return () => element.removeEventListener('wheel', onWheel)
      }, [nodes.length])

      const zoomBy = (factor) => {
        const current = viewRef.current
        const cx = size.w / 2
        const cy = size.h / 2
        const k = Math.min(3, Math.max(0.2, current.k * factor))
        setView({
          x: cx - ((cx - current.x) / current.k) * k,
          y: cy - ((cy - current.y) / current.k) * k,
          k,
        })
      }

      const onCanvasDown = (event) => {
        if (event.button !== 0) return
        if (event.target.closest?.('[data-cov-node]')) return
        const current = viewRef.current
        dragRef.current = {
          sx: event.clientX,
          sy: event.clientY,
          ox: current.x,
          oy: current.y,
        }
        event.currentTarget.setPointerCapture?.(event.pointerId)
      }
      const onCanvasMove = (event) => {
        const drag = dragRef.current
        if (!drag) return
        setView({
          x: drag.ox + (event.clientX - drag.sx),
          y: drag.oy + (event.clientY - drag.sy),
          k: viewRef.current.k,
        })
      }
      const onCanvasUp = () => { dragRef.current = null }

      const coverage = snap.coverage ?? { unit: 'file', total: 0, covered: 0 }

      return h('div', {
        style: {
          flex: 1,
          minHeight: 0,
          display: 'flex',
          flexDirection: 'column',
          padding: '12px 16px 14px',
          gap: '10px',
          boxSizing: 'border-box',
        },
      },
      h('div', { style: { display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap', flexShrink: 0 } },
        h('span', { style: { fontWeight: 600, fontSize: '12.5px' } }, '资产覆盖图'),
        Object.entries(COVERAGE_META).map(([state, meta]) => h('span', {
          key: state,
          style: { display: 'inline-flex', alignItems: 'center', gap: '4px', color: muted, fontSize: '11px' },
        },
        h('span', { style: { width: '8px', height: '8px', borderRadius: '50%', background: TONES[meta.tone].text } }),
        meta.label)),
        h(Chip, { tone: 'green' }, '已覆盖 ' + counts.covered),
        h(Chip, { tone: 'amber' }, '未覆盖 ' + counts.uncovered),
        h(Chip, { tone: 'slate' }, '范围外 ' + counts.out),
        h('span', { style: { color: muted, fontSize: '11px' } },
          '实体 ' + counts.entities + ' · 关系 ' + graph.edges.length + ' · ' + groups.length + ' 类'
            + (counts.folds > 0 ? ' · 折叠 ' + counts.folds : '')),
        h('span', { style: { marginLeft: 'auto', display: 'inline-flex', alignItems: 'center', gap: '5px' } },
          h(ActionButton, { onClick: () => zoomBy(1 / 1.25), title: '缩小' }, '−'),
          h(ActionButton, { onClick: () => zoomBy(1.25), title: '放大' }, '+'),
          h(ActionButton, { onClick: fit, title: '缩放到适合画布' }, '适应'),
          h('span', {
            title: '当前缩放',
            style: { color: muted, fontSize: '11px', fontVariantNumeric: 'tabular-nums', minWidth: '38px', textAlign: 'right' },
          }, Math.round(view.k * 100) + '%'),
          h(ActionButton, { onClick: () => { void reload() }, title: '手动刷新（本 tab 不自动轮询）' }, '刷新'))),
      error ? h(InlineNotice, { tone: 'error' }, error) : null,
      missingRoute
        ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: '10px' } },
          h(EmptyState, {
            title: '覆盖图接口不可用',
            hint: 'GET /api/coverage-graph 返回 404/405；按快照口径（简化）显示：'
              + String(coverage.covered ?? 0) + ' / ' + String(coverage.total ?? 0) + ' ' + String(coverage.unit ?? 'file')
              + '。接口恢复后此处会按 kind 分组展示节点、连线、折叠与范围外状态。',
            action: h(ActionButton, { onClick: () => { void reload() } }, '重试'),
          }),
          h('div', { style: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(140px, 1fr))', gap: '8px' } },
            h(StatCard, {
              label: '快照覆盖',
              value: String(coverage.covered ?? 0) + ' / ' + String(coverage.total ?? 0),
              sub: String(coverage.unit ?? 'file'),
              bar: coverage.total > 0 ? (coverage.covered / coverage.total) : 0,
            })))
        : !loaded
          ? h('div', { style: { color: muted, padding: '10px 2px' } }, '读取中…')
          : nodes.length === 0
            ? h(EmptyState, {
              title: '暂无覆盖节点',
              hint: 'scope 登记实体后，/api/coverage-graph 会返回按 kind 分组的节点。',
            })
            : h('div', {
              ref: containerRef,
              onPointerDown: onCanvasDown,
              onPointerMove: onCanvasMove,
              onPointerUp: onCanvasUp,
              onPointerCancel: onCanvasUp,
              style: {
                position: 'relative',
                flex: 1,
                minHeight: '300px',
                overflow: 'hidden',
                border: '1px solid ' + line,
                borderRadius: '8px',
                backgroundImage: 'radial-gradient(circle, rgba(127,127,127,0.18) 1px, transparent 1px)',
                backgroundSize: '18px 18px',
                cursor: dragRef.current ? 'grabbing' : 'grab',
                touchAction: 'none',
                userSelect: 'none',
              },
            },
            h('div', {
              style: {
                position: 'absolute',
                left: 0,
                top: 0,
                transformOrigin: '0 0',
                transform: `translate(${view.x}px, ${view.y}px) scale(${view.k})`,
              },
            },
            h('svg', {
              width: layout.width,
              height: layout.height,
              // A group, not an image: the node boxes inside are interactive
              // (each is role="button"), and role="img" would hide them.
              role: 'group',
              'aria-label': '资产覆盖图',
              style: { position: 'absolute', left: 0, top: 0, overflow: 'visible' },
            },
            // Lanes: one per entity kind, ordered by the server's group order.
            layout.lanes.map((lane) => {
              const laneLabel = covClipText(lane.label, COV_GUTTER - 16)
              const laneCounts = lane.nodeCount + ' 个'
                + (lane.foldCount > 0 ? '（折叠 ' + lane.foldCount + '）' : '')
                + ' · 已覆盖 ' + lane.covered + ' · 未覆盖 ' + lane.uncovered
                + (lane.out > 0 ? ' · 范围外 ' + lane.out : '')
              return h('g', { key: 'lane:' + lane.kind },
                h('rect', {
                  x: lane.x,
                  y: lane.y,
                  width: lane.w,
                  height: lane.h,
                  rx: 8,
                  fill: 'rgba(127,127,127,0.05)',
                  stroke: line,
                  strokeWidth: 1,
                }),
                h('text', {
                  x: lane.x + COV_GUTTER,
                  y: lane.y + 21,
                  fontSize: 11,
                  fontWeight: 600,
                  fill: ink,
                }, laneLabel),
                h('text', {
                  x: lane.x + COV_GUTTER + covTextWidth(laneLabel) + 10,
                  y: lane.y + 21,
                  fontSize: 10.5,
                  fill: muted,
                }, laneCounts))
            }),
            // Containment edges, drawn under the node boxes.
            graph.edges.map((edge) => {
              const path = coverageEdgePath(layout.positions.get(edge.from), layout.positions.get(edge.to))
              if (!path) return null
              const incident = selected
                ? (edge.from === selected.id || edge.to === selected.id)
                : false
              return h('path', {
                key: edge.from + '>' + edge.to + ':' + edge.relation,
                d: path,
                fill: 'none',
                stroke: incident ? accent : 'rgba(127,127,127,0.45)',
                strokeWidth: incident ? 1.8 : 1,
                opacity: selected && !incident ? 0.3 : 1,
              })
            }),
            // One rounded box per entity node; a fold node is a dashed pill.
            nodes.map((node) => {
              const box = layout.positions.get(node.id)
              if (!box) return null
              const isFold = node.kind === 'fold'
              const nodeState = coverageState(node)
              const palette = TONES[COVERAGE_META[nodeState].tone] ?? TONES.neutral
              const isOpen = isFold && expanded.has(node.id)
              const isSelected = selected?.id === node.id
              const text = (isFold ? (isOpen ? '▾ ' : '▸ ') : '') + (node.label || node.id)
              return h('g', {
                key: node.id,
                'data-cov-node': node.id,
                role: 'button',
                tabIndex: 0,
                'aria-label': (node.label || node.id) + '：'
                  + (isFold
                    ? '折叠 ' + String(node.memberCount ?? '') + ' 个成员，点击展开'
                    : COVERAGE_META[nodeState].label),
                style: { cursor: 'pointer' },
                onPointerDown: (event) => event.stopPropagation(),
                onClick: (event) => {
                  event.stopPropagation()
                  activateNode(node)
                },
                onKeyDown: (event) => {
                  if (event.key === 'Enter' || event.key === ' ') {
                    event.preventDefault()
                    activateNode(node)
                  }
                },
              },
              h('title', null, (node.label || node.id) + '（'
                + (isFold
                  ? '折叠节点，' + String(node.memberCount ?? node.members?.length ?? '') + ' 个成员'
                  : COVERAGE_META[nodeState].label)
                + '）'),
              h('rect', {
                x: box.x,
                y: box.y,
                width: box.w,
                height: box.h,
                rx: isFold ? box.h / 2 : 6,
                fill: isFold ? 'transparent' : palette.bg,
                stroke: isSelected ? accent : (isFold ? line : palette.border),
                strokeWidth: isSelected ? 2 : 1,
                strokeDasharray: isFold ? '4 3' : undefined,
              }),
              h('text', {
                x: box.x + 9,
                y: box.y + box.h / 2 + 4,
                fontSize: 11,
                fill: isFold ? muted : palette.text,
              }, covClipText(text, box.w - 18)))
            })),
            ),
            // An expanded fold lists the member ids the Host returned; they are
            // not laid-out nodes, so they are never drawn as if they were.
            expandedFolds.length > 0
              ? h('div', {
                style: {
                  position: 'absolute',
                  left: '8px',
                  right: '8px',
                  bottom: '8px',
                  maxHeight: '42%',
                  overflow: 'auto',
                  background: surface,
                  border: '1px solid ' + line,
                  borderRadius: '8px',
                  padding: '8px 10px',
                  fontSize: '11px',
                  boxShadow: '0 6px 18px rgba(0,0,0,0.18)',
                },
              },
              expandedFolds.map((node) => h('div', { key: node.id, style: { padding: '2px 0' } },
                h('div', { style: { display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' } },
                  h('span', { style: { fontWeight: 600 } }, node.label || node.id),
                  h('span', { style: { color: muted } },
                    '折叠 ' + String(node.members?.length ?? node.memberCount ?? 0) + ' 个'),
                  h('span', { style: { marginLeft: 'auto', display: 'inline-flex', gap: '4px' } },
                    h(ActionButton, { onClick: () => setSelected(node) }, '详情'),
                    h(ActionButton, { onClick: () => toggleFold(node.id) }, '收起'))),
                h('div', {
                  style: {
                    color: muted,
                    marginTop: '4px',
                    wordBreak: 'break-all',
                    fontFamily: MONO_FONT,
                  },
                }, (node.members ?? []).join(' / ') || EM_DASH))))
              : null
            ),
        h(Sheet, {
          open: Boolean(selected),
          title: selected ? (selected.label || selected.id) : '覆盖节点',
          subtitle: selected ? selected.kind : '',
          onClose: () => setSelected(null),
        },
        selected
          ? h('div', null,
            h('div', { style: { display: 'flex', gap: '6px', flexWrap: 'wrap', marginBottom: '10px' } },
              h(Chip, { mono: true }, selected.kind),
              h(Chip, { tone: COVERAGE_META[coverageState(selected)].tone }, COVERAGE_META[coverageState(selected)].label),
              h(Chip, { tone: selected.inScope ? 'blue' : 'slate' }, selected.inScope ? '范围内' : '范围外')),
            kvRow('ID', h('span', { style: { fontFamily: MONO_FONT } }, selected.id)),
            selected.key ? kvRow('key', selected.key) : null,
            kvRow('覆盖', selected.covered ? '有 fact 锚定' : '无 fact 锚定'),
            selected.anchors !== null ? kvRow('锚定数', String(selected.anchors)) : null,
            kvRow('更新', h(RelativeTime, { value: selected.updatedAt })),
            selected.memberCount !== null ? kvRow('折叠成员数', String(selected.memberCount)) : null,
            selected.members && selected.members.length > 0
              ? kvRow('成员 ID', selected.members.join(' / '))
              : null,
            h('div', { style: { marginTop: '12px', fontWeight: 600, fontSize: '11.5px' } },
              '关联关系（' + selectedRelations.length + '）'),
            selectedRelations.length === 0
              ? h('div', { style: { color: muted, marginTop: '4px' } }, '无连线')
              : h('ul', { style: { margin: '4px 0 0', padding: 0, listStyle: 'none' } },
                selectedRelations.map((edge) => h('li', {
                  key: edge.from + '>' + edge.to + ':' + edge.relation,
                  style: {
                    padding: '4px 0',
                    borderTop: '1px dashed ' + line,
                    wordBreak: 'break-word',
                    color: muted,
                    fontSize: '11.5px',
                  },
                }, edge.relation + ' · ' + labelOf(edge.from === selected.id ? edge.to : edge.from)))))
          : null))
    }

    // ── Report tab ───────────────────────────────────────────────────────────

    /**
     * 报告: the task's Markdown report in a `<pre>`, copy/download, the
     * `includeAll` switch and the CSV/JSON export links. The route is read on
     * entry and on manual refresh only.
     */
    /** Inline Markdown (bold / code / safe links) as React nodes; never HTML. */
    function markdownInline(text) {
      const source = String(text ?? '')
      const nodes = []
      const pattern = /(\*\*[^*]+\*\*|`[^`]+`|\[[^\]]+\]\([^)\s]+\))/g
      let last = 0
      let match
      while ((match = pattern.exec(source))) {
        if (match.index > last) nodes.push(source.slice(last, match.index))
        const token = match[0]
        const key = 'i' + match.index
        if (token.startsWith('**')) {
          nodes.push(h('strong', { key }, token.slice(2, -2)))
        } else if (token.startsWith('`')) {
          nodes.push(h('code', {
            key,
            style: {
              fontFamily: MONO_FONT,
              fontSize: '11.5px',
              background: surface,
              border: '1px solid ' + line,
              borderRadius: '4px',
              padding: '0 4px',
            },
          }, token.slice(1, -1)))
        } else {
          const link = /^\[([^\]]+)\]\(([^)]+)\)$/.exec(token)
          const href = link?.[2] ?? ''
          nodes.push(/^https?:\/\//i.test(href)
            ? h('a', {
              key,
              href,
              target: '_blank',
              rel: 'noreferrer',
              style: { color: accent, textDecoration: 'underline' },
            }, link[1])
            : (link?.[1] ?? token))
        }
        last = pattern.lastIndex
      }
      if (last < source.length) nodes.push(source.slice(last))
      return nodes
    }

    /**
     * Minimal, dependency-free Markdown document renderer.
     *
     * The report is generated by our own profile renderer, so a deliberately
     * small subset is enough: headings, paragraphs, lists, tables, fenced
     * code and inline bold/code/links. Everything is built as React nodes, so
     * report text can never inject HTML.
     * @param {{text: string}} props - raw Markdown.
     * @returns {object} rendered document.
     */
    function MarkdownView(props) {
      const lines = String(props.text ?? '').split(/\r?\n/)
      const blocks = []
      let index = 0
      let key = 0
      const blockKey = () => 'b' + (key++)
      const isTableSeparator = (value) => /^\s*\|?\s*:?-{3,}/.test(value) && value.includes('|')
      const splitRow = (value) => value.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map((cell) => cell.trim())
      const isBlockStart = (value) => (
        /^\s*#{1,4}\s+/.test(value)
        || /^\s*```/.test(value)
        || /^\s*[-*]\s+/.test(value)
        || /^\s*\d+\.\s+/.test(value)
        || /^\s*>\s?/.test(value)
        || /^\s*\|/.test(value)
      )
      while (index < lines.length) {
        const line = lines[index]
        if (line.trim() === '') { index += 1; continue }
        const fence = /^\s*```/.exec(line)
        if (fence) {
          const code = []
          index += 1
          while (index < lines.length && !/^\s*```/.test(lines[index])) {
            code.push(lines[index])
            index += 1
          }
          if (index < lines.length) index += 1
          blocks.push(h('pre', {
            key: blockKey(),
            style: {
              margin: '8px 0',
              padding: '9px 11px',
              background: surface,
              border: '1px solid ' + line,
              borderRadius: '7px',
              overflow: 'auto',
              fontFamily: MONO_FONT,
              fontSize: '11.5px',
              lineHeight: 1.55,
            },
          }, code.join('\n')))
          continue
        }
        const heading = /^\s*(#{1,4})\s+(.*)$/.exec(line)
        if (heading) {
          const level = heading[1].length
          const size = level === 1 ? '17px' : level === 2 ? '14.5px' : '13px'
          blocks.push(h('div', {
            key: blockKey(),
            style: {
              fontSize: size,
              fontWeight: 700,
              lineHeight: 1.4,
              margin: level === 1 ? '4px 0 10px' : '14px 0 6px',
              paddingBottom: level <= 2 ? '4px' : 0,
              borderBottom: level <= 2 ? '1px solid ' + line : 'none',
            },
          }, markdownInline(heading[2])))
          index += 1
          continue
        }
        if (/^\s*\|/.test(line) && index + 1 < lines.length && isTableSeparator(lines[index + 1])) {
          const header = splitRow(line)
          index += 2
          const rows = []
          while (index < lines.length && /^\s*\|/.test(lines[index])) {
            rows.push(splitRow(lines[index]))
            index += 1
          }
          blocks.push(h('div', {
            key: blockKey(),
            style: { overflowX: 'auto', margin: '6px 0 10px' },
          }, h('table', {
            style: { borderCollapse: 'collapse', width: '100%', fontSize: '11.5px' },
          },
          h('thead', null, h('tr', null, header.map((cell, cellIndex) => h('th', {
            key: 'h' + cellIndex,
            style: {
              textAlign: 'left',
              padding: '5px 8px',
              borderBottom: '1px solid ' + line,
              background: surface,
              whiteSpace: 'nowrap',
            },
          }, markdownInline(cell))))),
          h('tbody', null, rows.map((row, rowIndex) => h('tr', { key: 'r' + rowIndex },
            row.map((cell, cellIndex) => h('td', {
              key: 'c' + cellIndex,
              style: {
                padding: '5px 8px',
                borderBottom: '1px solid ' + line,
                verticalAlign: 'top',
                wordBreak: 'break-word',
              },
            }, markdownInline(cell)))))))))
          continue
        }
        if (/^\s*[-*]\s+/.test(line)) {
          const items = []
          while (index < lines.length && /^\s*[-*]\s+/.test(lines[index])) {
            items.push(lines[index].replace(/^\s*[-*]\s+/, ''))
            index += 1
          }
          blocks.push(h('ul', {
            key: blockKey(),
            style: { margin: '4px 0 8px', paddingLeft: '20px', lineHeight: 1.7 },
          }, items.map((item, itemIndex) => h('li', { key: 'l' + itemIndex }, markdownInline(item)))))
          continue
        }
        if (/^\s*\d+\.\s+/.test(line)) {
          const items = []
          while (index < lines.length && /^\s*\d+\.\s+/.test(lines[index])) {
            items.push(lines[index].replace(/^\s*\d+\.\s+/, ''))
            index += 1
          }
          blocks.push(h('ol', {
            key: blockKey(),
            style: { margin: '4px 0 8px', paddingLeft: '22px', lineHeight: 1.7 },
          }, items.map((item, itemIndex) => h('li', { key: 'o' + itemIndex }, markdownInline(item)))))
          continue
        }
        if (/^\s*>\s?/.test(line)) {
          const quote = []
          while (index < lines.length && /^\s*>\s?/.test(lines[index])) {
            quote.push(lines[index].replace(/^\s*>\s?/, ''))
            index += 1
          }
          blocks.push(h('blockquote', {
            key: blockKey(),
            style: {
              margin: '6px 0',
              padding: '4px 10px',
              borderLeft: '3px solid ' + line,
              color: muted,
              lineHeight: 1.65,
            },
          }, markdownInline(quote.join('\n'))))
          continue
        }
        const paragraph = [line]
        index += 1
        while (index < lines.length && lines[index].trim() !== '' && !isBlockStart(lines[index])) {
          paragraph.push(lines[index])
          index += 1
        }
        blocks.push(h('p', {
          key: blockKey(),
          style: { margin: '4px 0 8px', lineHeight: 1.7, whiteSpace: 'pre-wrap', wordBreak: 'break-word' },
        }, markdownInline(paragraph.join('\n'))))
      }
      return h('div', { style: { fontSize: '12.5px', color: ink } }, blocks)
    }

    function ReportTab(props) {
      const { active, task, sessionId } = props
      const [text, setText] = React.useState('')
      const [loaded, setLoaded] = React.useState(false)
      const [error, setError] = React.useState('')
      const [includeAll, setIncludeAll] = React.useState(false)
      const [busy, setBusy] = React.useState(false)
      const [copied, setCopied] = React.useState('')
      const [rendered, setRendered] = React.useState(true)
      const reportRef = React.useRef(null)
      useIndependentWheel(reportRef)

      const load = React.useCallback(async () => {
        setBusy(true)
        try {
          const markdown = await loadReportMarkdown(sessionId, includeAll)
          setText(markdown)
          setError('')
        } catch (exc) {
          // A 404 means the projection no longer exists (no task / no report),
          // so the previous body is stale evidence: drop it instead of showing
          // it under an error banner as if it were current.
          if (exc?.status === 404) {
            setText('')
            setError('报告尚未生成')
          } else {
            setError('报告读取失败：' + (exc?.message || exc))
          }
        } finally {
          setBusy(false)
          setLoaded(true)
        }
      }, [sessionId, includeAll])

      const reload = useActivePoll(active, 0, load, sessionId + '|' + (includeAll ? 'all' : 'scoped'))

      const copy = async () => {
        if (!text) return
        try {
          const ok = await copyText(text)
          setCopied(ok ? '已复制' : '复制失败')
        } catch {
          setCopied('复制失败')
        }
        setTimeout(() => setCopied(''), 1800)
      }

      return h('div', {
        style: {
          flex: '1 1 auto',
          height: '100%',
          minHeight: '420px',
          minWidth: 0,
          overflow: 'hidden',
          display: 'flex',
          flexDirection: 'column',
          padding: '12px 16px 16px',
          gap: '10px',
          boxSizing: 'border-box',
        },
      },
      h('div', { style: { display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap', flexShrink: 0 } },
        h('span', { style: { fontWeight: 600, fontSize: '12.5px' } }, '审计报告'),
        h('span', {
          role: 'group',
          'aria-label': '报告显示方式',
          style: { display: 'inline-flex', border: '1px solid ' + line, borderRadius: '7px', overflow: 'hidden' },
        },
        h('button', {
          type: 'button',
          'aria-pressed': rendered,
          onClick: () => setRendered(true),
          style: {
            height: '26px',
            padding: '0 10px',
            border: 'none',
            cursor: 'pointer',
            background: rendered ? accent : 'transparent',
            color: rendered ? '#fff' : ink,
            fontSize: '11px',
          },
        }, '渲染'),
        h('button', {
          type: 'button',
          'aria-pressed': !rendered,
          onClick: () => setRendered(false),
          style: {
            height: '26px',
            padding: '0 10px',
            border: 'none',
            cursor: 'pointer',
            background: !rendered ? accent : 'transparent',
            color: !rendered ? '#fff' : ink,
            fontSize: '11px',
          },
        }, '源码')),
        h(CheckInput, {
          checked: includeAll,
          onChange: setIncludeAll,
          label: '包含全部记录（includeAll）',
          title: '作为 query 参数透传；后端未实现时不影响内容',
        }),
        h(ActionButton, { onClick: () => { void reload() }, disabled: busy }, busy ? '读取中…' : '刷新'),
        h(ActionButton, { onClick: () => void copy(), disabled: !text }, copied || '复制'),
        h(ActionButton, { onClick: () => downloadText(task.id + '-report.md', text), disabled: !text }, '下载'),
        h('span', { style: { marginLeft: 'auto' } }, h(ExportLinks, { sessionId, taskId: task.id, includeAll }))),
      h('div', { style: { color: muted, fontSize: '11px', flexShrink: 0 } },
        '默认渲染 Markdown；切换「源码」可查看原始文本。复制与下载始终使用原文。'),
      error && !text
        ? h(EmptyState, {
          title: error,
          hint: '任务尚未产出报告，或报告接口返回 404。稍后再点「刷新」重试。',
          action: h(ActionButton, { onClick: () => { void reload() }, disabled: busy }, '重试'),
        })
        : null,
      error && text ? h(InlineNotice, { tone: 'error' }, error + '（显示上次内容）') : null,
      !loaded && !text && !error ? h('div', { style: { color: muted } }, '读取中…') : null,
      loaded && !text && !error
        ? h(EmptyState, { title: '报告为空', hint: '报告由 profile.report 生成；任务尚无 finding 时可能为空。' })
        : null,
      text
        ? h('div', {
          style: {
            flex: 1,
            minHeight: 0,
            display: 'flex',
            flexDirection: 'column',
            border: '1px solid ' + line,
            borderRadius: '8px',
            background: raised,
            overflow: 'hidden',
          },
        },
        h('div', { style: { display: 'flex', alignItems: 'center', gap: '8px', padding: '6px 10px', borderBottom: '1px solid ' + line, flexWrap: 'wrap' } },
          h(Chip, { tone: 'slate' }, rendered ? '渲染视图' : 'Markdown 源码'),
          h('span', { style: { color: muted, fontSize: '10.5px' } },
            rendered ? '标题、列表、表格、代码块已渲染；无 HTML 注入。' : '原始 Markdown；复制与下载使用该文本。')),
        h('div', {
          ref: reportRef,
          style: {
            flex: 1,
            minHeight: 0,
            overflow: 'auto',
            overscrollBehavior: 'contain',
            padding: rendered ? '12px 16px 18px' : '12px 14px',
            boxSizing: 'border-box',
          },
        }, rendered
          ? h(MarkdownView, { text })
          : h('pre', {
            style: {
              margin: 0,
              whiteSpace: 'pre-wrap',
              wordBreak: 'break-word',
              fontFamily: MONO_FONT,
              fontSize: '12px',
              lineHeight: '1.6',
            },
          }, text)))
        : null)
    }

    // ── Task 11 shared projections (sessions / broadcast / retests / approvals)

    /** Session ledger groups, in display order (spec §2.6). */
    const SESSION_GROUPS = Object.freeze([
      { key: 'main', label: '主 Agent' },
      { key: 'planner', label: '规划 Planner' },
      { key: 'worker', label: 'Workers' },
      { key: 'system', label: '系统审计' },
    ])

    /** Session states the task/intent tables do not carry (legacy/audit rows). */
    const SESSION_STATE_EXTRA = Object.freeze({
      unknown: ['状态未知', 'neutral'],
    })

    /**
     * Label + tone for one session row state.
     *
     * A ledger row mixes three vocabularies: `main` carries a task status,
     * planner/worker rows carry intent states (plus the task terminal states a
     * failing round degrades to), and audit rows are `unknown`. The domain is
     * chosen by role first: the main Agent's `running` must read as the task
     * word (运行中), while a planner/worker `running` is its intent (执行中).
     * @param {string} state - row status.
     * @param {string} [role] - ledger group (main / planner / worker / system).
     * @returns {{label: string, tone: string}} display metadata.
     */
    function sessionStateMeta(state, role) {
      const value = String(state ?? '')
      const tables = role === 'main'
        ? [CLIENT_STATUS.task, CLIENT_STATUS.intent]
        : [CLIENT_STATUS.intent, CLIENT_STATUS.task]
      for (const table of tables) {
        const meta = table[value]
        if (meta) return { label: meta[0], tone: meta[1] }
      }
      const extra = SESSION_STATE_EXTRA[value]
      if (extra) return { label: extra[0], tone: extra[1] }
      return { label: value === '' ? EM_DASH : value, tone: 'neutral' }
    }

    /** Compact session-state badge (tinted dot + label). */
    function SessionStateBadge(props) {
      const meta = sessionStateMeta(props.value, props.role)
      const palette = TONES[meta.tone] ?? TONES.neutral
      return h('span', {
        title: props.title ?? ('会话状态：' + String(props.value ?? '')),
        style: {
          display: 'inline-flex',
          alignItems: 'center',
          gap: '5px',
          borderRadius: '999px',
          border: '1px solid ' + palette.border,
          padding: '0 7px',
          fontSize: '10.5px',
          lineHeight: '17px',
          fontWeight: 600,
          background: palette.bg,
          color: palette.text,
          whiteSpace: 'nowrap',
          flexShrink: 0,
        },
      },
      h('span', {
        style: {
          width: '5px',
          height: '5px',
          borderRadius: '999px',
          background: palette.text,
          flexShrink: 0,
        },
      }),
      meta.label)
    }

    /** Which intent states each control action may start from (mirrors src/sessions.js). */
    const INTENT_CONTROL_FROM = Object.freeze({
      pause: Object.freeze(['running']),
      resume: Object.freeze(['paused']),
      cancel: Object.freeze(['open', 'running', 'paused']),
      rerun: Object.freeze(['blocked', 'exhausted', 'stopped']),
    })

    /**
     * Whether one control action may start from one intent state. The client
     * only decides whether a button is enabled; the Host re-checks with a CAS.
     * @param {string} state - intent state.
     * @param {string} action - pause | resume | cancel | rerun.
     * @returns {boolean} true when the action is offered.
     */
    function canControlIntent(state, action) {
      if (typeof state !== 'string' || typeof action !== 'string') return false
      const allowed = INTENT_CONTROL_FROM[action]
      return Array.isArray(allowed) && allowed.includes(state)
    }

    /** Chinese group label of one session role. */
    function sessionGroupLabel(role) {
      const found = SESSION_GROUPS.find((group) => group.key === role)
      return found ? found.label : '会话'
    }

    /** Right-column title of one session row. */
    function sessionDisplay(row) {
      if (!row) return ''
      if (row.role === 'worker') return row.label || 'Worker 执行会话'
      if (row.role === 'planner') return row.label || '规划 Planner'
      if (row.role === 'system') return row.label || '系统审计'
      return row.label || '主 Agent'
    }

    /** Event-kind labels of the normalized transcript rows (spec §2.6). */
    const TRANSCRIPT_KIND_META = Object.freeze({
      text: { label: '回复', tone: 'blue' },
      result: { label: '结果', tone: 'green' },
      round: { label: '轮次', tone: 'slate' },
      user: { label: '人类 / 意图', tone: 'violet' },
      system: { label: '系统', tone: 'slate' },
      tool_use: { label: '工具调用', tone: 'amber' },
      tool_result: { label: '工具输出', tone: 'green' },
    })

    /** Label + tone of one transcript kind; unknown kinds echo themselves. */
    function transcriptKindMeta(kind) {
      return TRANSCRIPT_KIND_META[kind] ?? { label: String(kind || '事件'), tone: 'neutral' }
    }

    /** Serialize one value as display text; never throws. */
    function safeStringify(value) {
      if (typeof value === 'string') return value
      try {
        const text = JSON.stringify(value)
        return text === undefined ? String(value) : text
      } catch {
        return String(value)
      }
    }

    /** Pretty-print a JSON-looking string; unparseable text is returned as-is. */
    function prettyJson(value) {
      if (value === null || value === undefined) return ''
      const text = safeStringify(value)
      if (text.trim() === '') return ''
      try {
        return JSON.stringify(JSON.parse(text), null, 2)
      } catch {
        return text
      }
    }

    /** First non-blank line of a body, clipped to `max` characters. */
    function firstLine(text, max = 140) {
      const line = String(text ?? '').split(/\r?\n/).find((part) => part.trim() !== '') ?? ''
      return line.length > max ? line.slice(0, max) + '…' : line
    }

    /**
     * Normalize one `/api/sessions/events` payload.
     * The route answers `{events, total, nextBefore, hasMore, unavailable}`; the
     * brief's `available` spelling is accepted as the same read state, and both
     * `unavailable: true` and `available: false` mean "no host session log".
     * @param {any} payload - response body.
     * @returns {{rows: object[], unavailable: boolean, nextBefore: number|null, hasMore: boolean, total: number}} page.
     */
    function transcriptPage(payload) {
      const rows = listOf(payload, 'events')
        .filter((row) => row && typeof row === 'object')
        .map((row) => ({
          kind: typeof row.kind === 'string' && row.kind !== '' ? row.kind : 'text',
          tool: typeof row.tool === 'string' && row.tool !== '' ? row.tool : null,
          toolUseId: typeof row.toolUseId === 'string' && row.toolUseId !== '' ? row.toolUseId : null,
          summary: typeof row.summary === 'string' ? row.summary : '',
          detail: typeof row.detail === 'string' ? row.detail : null,
          isError: row.isError === true,
          at: typeof row.at === 'string' && row.at !== '' ? row.at : null,
        }))
      return {
        rows,
        unavailable: payload?.unavailable === true || payload?.available === false,
        nextBefore: Number.isFinite(payload?.nextBefore) ? Number(payload.nextBefore) : null,
        hasMore: payload?.hasMore === true,
        total: Number.isFinite(payload?.total) ? Number(payload.total) : rows.length,
      }
    }

    /** Stable identity of a transcript row (expansion state and tail merge). */
    function transcriptKey(row) {
      return [
        row?.kind ?? '',
        row?.at ?? '',
        row?.tool ?? '',
        row?.toolUseId ?? '',
        String(row?.summary ?? '').slice(0, 120),
        String(row?.detail ?? '').length,
      ].join('\u0001')
    }

    /**
     * Append the unseen tail of a freshly fetched newest page.
     *
     * The wire page is newest-first; the caller passes it chronological. The
     * newest known row is located in the incoming page (last match, so duplicate
     * rows keep their order); everything after it is new. When the log moved
     * past the loaded window the rows are not comparable, so only strictly newer
     * timestamps are appended instead of duplicating the whole window.
     * @param {object[]} known - chronological rows already rendered.
     * @param {object[]} incoming - chronological rows of the newest page.
     * @returns {object[]} merged chronological rows.
     */
    function mergeTranscriptTail(known, incoming) {
      if (incoming.length === 0) return known
      if (known.length === 0) return incoming
      const lastKey = transcriptKey(known[known.length - 1])
      let matched = -1
      for (let index = incoming.length - 1; index >= 0; index -= 1) {
        if (transcriptKey(incoming[index]) === lastKey) {
          matched = index
          break
        }
      }
      if (matched !== -1) return known.concat(incoming.slice(matched + 1))
      const newestMs = Date.parse(known[known.length - 1]?.at ?? '')
      return known.concat(incoming.filter((row) => {
        const stamp = Date.parse(row?.at ?? '')
        return Number.isFinite(newestMs) && Number.isFinite(stamp) ? stamp > newestMs : true
      }))
    }

    /** Readable body of one transcript row; detail wins only when it adds text. */
    function transcriptBody(row) {
      const summary = typeof row?.summary === 'string' ? row.summary : ''
      const detail = typeof row?.detail === 'string' ? row.detail : ''
      if (detail.trim() === '') return summary
      if (summary.trim() === '' || summary.trim() === detail.trim()) return detail
      return summary + '\n\n' + detail
    }

    /**
     * Fold each tool result into its tool call.
     *
     * The Host normalizes a call and its result into two independent rows. ARTEX
     * shows one folded execution line per call, so a result with a matching
     * `toolUseId` is attached as `result` and omitted from the list; an orphan
     * result (its call scrolled out of the loaded window) stays its own row.
     * @param {object[]} rows - chronological transcript rows.
     * @returns {object[]} rows where a tool call may carry `result`.
     */
    function pairTranscriptEvents(rows) {
      const resultByUse = new Map()
      const useIds = new Set()
      for (const row of Array.isArray(rows) ? rows : []) {
        if (row?.kind === 'tool_result' && row.toolUseId) resultByUse.set(row.toolUseId, row)
        if (row?.kind === 'tool_use' && row.toolUseId) useIds.add(row.toolUseId)
      }
      const output = []
      for (const row of Array.isArray(rows) ? rows : []) {
        if (row?.kind === 'tool_use') {
          output.push({ ...row, result: row.toolUseId ? resultByUse.get(row.toolUseId) ?? null : null })
          continue
        }
        if (row?.kind === 'tool_result' && row.toolUseId && useIds.has(row.toolUseId)) {
          continue
        }
        output.push({ ...row, result: null })
      }
      return output
    }

    /**
     * Whether one transcript row carries readable content.
     *
     * The Host also emits control-plane bookkeeping (`turn/start`, `step/start`,
     * `permission/preset`, `agent/inbox/spliced`, ...). Those rows have no
     * user-visible body, so rendering each as an empty bubble only adds noise.
     * Keep human turns, rounds and tool calls unconditionally; drop everything
     * else that has no readable body.
     * @param {object} row - normalized transcript row.
     * @returns {boolean} true when the row is worth showing.
     */
    function isTranscriptRowReadable(row) {
      if (!row) return false
      if (row.kind === 'user' || row.kind === 'round') return true
      if (row.kind === 'tool_use' || row.kind === 'tool_result') return true
      return transcriptBody(row).trim() !== ''
    }

    /** Local `HH:MM:SS` for an instant; '' when it cannot be parsed. */
    function formatClock(value) {
      const stamp = Date.parse(value ?? '')
      if (!Number.isFinite(stamp)) return ''
      const date = new Date(stamp)
      const pad = (part) => String(part).padStart(2, '0')
      return pad(date.getHours()) + ':' + pad(date.getMinutes()) + ':' + pad(date.getSeconds())
    }

    /** Local calendar-day key (`YYYY-MM-DD`) of one instant. */
    function dayKeyOf(value) {
      const stamp = Date.parse(value ?? '')
      if (!Number.isFinite(stamp)) return 'unknown'
      const date = new Date(stamp)
      return date.getFullYear() + '-' + String(date.getMonth() + 1).padStart(2, '0') + '-' + String(date.getDate()).padStart(2, '0')
    }

    /** Chinese day heading: 今天 / 昨天 / M 月 D 日 (year added cross-year). */
    function dayLabelOf(value) {
      const stamp = Date.parse(value ?? '')
      if (!Number.isFinite(stamp)) return '时间未知'
      const date = new Date(stamp)
      const now = new Date()
      const startOfDay = (input) => new Date(input.getFullYear(), input.getMonth(), input.getDate()).getTime()
      const days = Math.round((startOfDay(now) - startOfDay(date)) / 86400000)
      if (days === 0) return '今天'
      if (days === 1) return '昨天'
      const label = (date.getMonth() + 1) + ' 月 ' + date.getDate() + ' 日'
      return date.getFullYear() === now.getFullYear() ? label : date.getFullYear() + ' 年 ' + label
    }

    /** Split ordered rows into consecutive same-day sections. */
    function groupRowsByDay(rows) {
      const groups = []
      for (const row of rows) {
        const stamp = row?.createdAt ?? row?.at
        const key = dayKeyOf(stamp)
        const group = groups[groups.length - 1]
        if (group && group.key === key) group.rows.push(row)
        else groups.push({ key, label: dayLabelOf(stamp), rows: [row] })
      }
      return groups
    }

    /** One-line error text for a failed session/intent action. */
    function actionErrorMessage(exc, verb) {
      const status = exc?.status
      const text = String(exc?.message ?? exc ?? '')
      if (status === 409) return '状态已变化，请刷新后重试：' + text
      if (status === 404) return '目标不存在：' + text
      if (status === 503) return '宿主服务不可用：' + text
      if (status === 400) return '请求被拒绝：' + text
      return verb + '失败：' + (text || '未知错误')
    }

    /** Short id for dense cells (`approval_abc…` stays readable). */
    function shortId(value, max = 12) {
      const text = String(value ?? '')
      return text.length > max ? text.slice(0, max) + '…' : text
    }

    /**
     * One transcript row: right-aligned bubble for human/intent input, a divider
     * for a round, a muted pill for system notes, and a folded execution line for
     * tool calls/output whose input and output open on click.
     */
    function TranscriptItem(props) {
      const { row } = props
      const expanded = props.expanded === true
      const meta = transcriptKindMeta(row?.kind)
      const body = transcriptBody(row)
      const preStyle = {
        margin: 0,
        whiteSpace: 'pre-wrap',
        wordBreak: 'break-word',
        fontFamily: MONO_FONT,
        fontSize: '11px',
        lineHeight: '1.55',
        maxHeight: '320px',
        overflow: 'auto',
        background: surface,
        border: '1px solid ' + line,
        borderRadius: '6px',
        padding: '7px 8px',
      }
      if (row?.kind === 'round') {
        return h('div', {
          style: { display: 'flex', alignItems: 'center', gap: '8px', margin: '3px 0', color: muted, fontSize: '10.5px' },
        },
        h('span', { style: { flex: 1, height: '1px', background: line } }),
        h('span', { style: { whiteSpace: 'nowrap' } }, row.summary || '轮次'),
        h('span', { style: { flex: 1, height: '1px', background: line } }))
      }
      if (row?.kind === 'user') {
        return h('div', {
          style: { display: 'flex', flexDirection: 'column', alignItems: 'flex-end', gap: '3px' },
        },
        h('div', { style: { display: 'flex', alignItems: 'center', gap: '6px' } },
          h(Chip, { tone: 'violet' }, meta.label),
          row.at ? h(RelativeTime, { value: row.at }) : null),
        h('div', {
          style: {
            maxWidth: '85%',
            background: accent,
            color: '#ffffff',
            borderRadius: '10px',
            borderTopRightRadius: '2px',
            padding: '7px 10px',
            whiteSpace: 'pre-wrap',
            wordBreak: 'break-word',
            lineHeight: '1.6',
            boxShadow: '0 1px 2px rgba(0,0,0,0.12)',
          },
        }, body || '（空消息）'))
      }
      if (row?.kind === 'system') {
        return h('div', {
          style: {
            alignSelf: 'center',
            maxWidth: '92%',
            border: '1px dashed ' + line,
            borderRadius: '999px',
            padding: '2px 10px',
            color: muted,
            fontSize: '10.5px',
            whiteSpace: 'pre-wrap',
            wordBreak: 'break-word',
            textAlign: 'center',
          },
        }, body || '（系统事件）')
      }
      if (row?.kind === 'tool_use' || row?.kind === 'tool_result') {
        const isUse = row.kind === 'tool_use'
        // A tool call owns its matching result (pairTranscriptEvents); an orphan
        // result renders on its own.
        const result = isUse && row.result && typeof row.result === 'object' ? row.result : null
        const isError = row.isError === true || result?.isError === true
        const outputText = result ? transcriptBody(result) : (isUse ? '' : transcriptBody(row))
        const inputText = isUse ? row.summary : ''
        const outputInDetail = !isUse && typeof row.detail === 'string' && row.detail.trim() !== ''
          && row.detail.trim() !== String(row.summary ?? '').trim()
        const statusIcon = result || !isUse ? (isError ? '✕ 失败' : '✓') : '…'
        return h('div', {
          style: { border: '1px solid ' + line, borderRadius: '7px', background: raised, overflow: 'hidden' },
        },
        h('button', {
          type: 'button',
          'aria-expanded': expanded,
          onClick: props.onToggle,
          style: {
            display: 'flex',
            alignItems: 'center',
            gap: '7px',
            width: '100%',
            padding: '5px 8px',
            background: 'transparent',
            border: 'none',
            color: ink,
            cursor: 'pointer',
            textAlign: 'left',
            fontSize: '11.5px',
            minWidth: 0,
          },
        },
        h('span', { style: { color: muted, width: '10px', flexShrink: 0 } }, expanded ? '▾' : '▸'),
        h(Chip, { tone: isUse ? 'amber' : 'green' }, isUse ? '调用' : '输出'),
        h('span', {
          style: {
            fontFamily: MONO_FONT,
            color: isError ? '#dc2626' : accent,
            flexShrink: 0,
            fontWeight: 600,
          },
        }, row.tool || (isUse ? '工具' : '输出')),
        h('span', {
          style: {
            flex: 1,
            minWidth: 0,
            overflow: 'hidden',
            textOverflow: 'ellipsis',
            whiteSpace: 'nowrap',
            color: muted,
            fontFamily: MONO_FONT,
          },
        }, firstLine(isUse ? (inputText || outputText) : outputText, 160) || '（无参数）'),
        h('span', {
          title: statusIcon === '…' ? '结果尚未出现在已加载的 transcript 中' : (isError ? '失败' : '完成'),
          style: {
            flexShrink: 0,
            color: isError ? '#dc2626' : statusIcon === '…' ? muted : '#16a34a',
            fontWeight: 600,
          },
        }, statusIcon),
        row.at ? h(RelativeTime, { value: row.at }) : null),
        expanded
          ? h('div', {
            style: {
              borderTop: '1px solid ' + line,
              padding: '7px 9px',
              display: 'flex',
              flexDirection: 'column',
              gap: '6px',
            },
          },
          isUse
            ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: '3px' } },
              h('div', { style: { color: muted, fontSize: '10.5px' } }, '输入 / 参数'),
              h('pre', { style: preStyle }, prettyJson(inputText) || '（无参数）'))
            : null,
          isUse
            ? (result || outputInDetail
              ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: '3px' } },
                h('div', { style: { color: muted, fontSize: '10.5px' } }, '输出'),
                h('pre', { style: preStyle }, prettyJson(outputText || row.detail || '') || '（无内容）'))
              : h('div', { style: { color: muted, fontSize: '10.5px' } }, '输出尚未出现在已加载的 transcript 中'))
            : h('pre', { style: preStyle }, prettyJson(outputText) || '（无内容）'),
          row.toolUseId
            ? h('div', {
              style: { color: muted, fontSize: '10px', fontFamily: MONO_FONT, wordBreak: 'break-all' },
            }, 'id ' + row.toolUseId)
            : null)
          : null)
      }
      return h('div', {
        style: { display: 'flex', flexDirection: 'column', gap: '3px', alignItems: 'flex-start' },
      },
      h('div', { style: { display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' } },
        h(Chip, { tone: meta.tone }, meta.label),
        row.tool ? h('span', { style: { fontFamily: MONO_FONT, color: accent, fontSize: '11px' } }, row.tool) : null,
        row.at ? h(RelativeTime, { value: row.at }) : null),
      h('div', {
        style: {
          maxWidth: '92%',
          background: raised,
          border: '1px solid ' + line,
          borderRadius: '10px',
          borderTopLeftRadius: '2px',
          padding: '7px 10px',
          whiteSpace: 'pre-wrap',
          wordBreak: 'break-word',
          lineHeight: '1.6',
        },
      }, body || '（空消息）'))
    }

    /**
     * Single-field prompt on the shared modal shell. `ConfirmDialog` cannot
     * carry free text, and both the worker delete (reason required) and the
     * retest start (optional notes) need one.
     */
    function ReasonDialog(props) {
      if (!props.open) return null
      const busy = props.busy === true
      const value = props.value ?? ''
      return h('div', {
        style: {
          position: 'fixed',
          inset: 0,
          zIndex: 1300,
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          background: 'rgba(0,0,0,0.36)',
        },
        onMouseDown: (event) => {
          if (event.target === event.currentTarget && !busy) props.onCancel?.()
        },
      },
      h('div', {
        role: 'dialog',
        'aria-modal': 'true',
        'aria-label': props.title,
        style: {
          width: 'min(460px, 92vw)',
          background: surface,
          border: '1px solid ' + line,
          borderRadius: '10px',
          boxShadow: '0 16px 40px rgba(0,0,0,0.28)',
          padding: '14px 16px',
        },
      },
      h('div', { style: { fontWeight: 600, fontSize: '13px', marginBottom: '6px' } }, props.title),
      props.description
        ? h('div', {
          style: { color: muted, fontSize: '11.5px', marginBottom: '8px', whiteSpace: 'pre-wrap', wordBreak: 'break-word' },
        }, props.description)
        : null,
      h('textarea', {
        value,
        placeholder: props.placeholder,
        maxLength: props.maxLength ?? 4000,
        rows: props.rows ?? 3,
        autoFocus: true,
        'aria-label': props.title,
        onChange: (event) => props.onChange?.(event.target.value),
        onKeyDown: (event) => {
          if (event.key === 'Escape' && !busy) props.onCancel?.()
          if (event.key === 'Enter' && (event.metaKey || event.ctrlKey) && !busy) props.onConfirm?.()
        },
        style: {
          width: '100%',
          boxSizing: 'border-box',
          borderRadius: '6px',
          border: '1px solid ' + line,
          background: raised,
          color: ink,
          fontSize: '12px',
          lineHeight: '1.6',
          padding: '8px 10px',
          resize: 'vertical',
          minHeight: '64px',
          fontFamily: 'inherit',
        },
      }),
      props.hint
        ? h('div', { style: { color: muted, fontSize: '11px', marginTop: '4px' } }, props.hint)
        : null,
      props.error ? h('div', { style: { marginTop: '6px' } }, h(InlineNotice, { tone: 'error' }, props.error)) : null,
      h('div', { style: { display: 'flex', justifyContent: 'flex-end', gap: '8px', marginTop: '12px' } },
        h(ActionButton, { onClick: props.onCancel, disabled: busy }, '取消'),
        h(ActionButton, {
          tone: props.tone ?? 'primary',
          onClick: props.onConfirm,
          disabled: busy,
        }, busy ? (props.busyLabel ?? '处理中…') : (props.confirmLabel ?? '确认'))) ))
    }

    // ── 会话 tab ─────────────────────────────────────────────────────────────

    /**
     * 会话: the task console. Four ledger groups on the left, the selected
     * session's normalized transcript on the right, steer/interrupt above it and
     * the intent controls (pause/resume/delete/rerun) for a worker row.
     *
     * The transcript pages backwards with the route's `before` cursor: loading
     * an older page prepends rows, while the 10s tail poll only appends unseen
     * events, so scrolling history is never thrown away by a refresh. A ref from
     * another tab that is not in the ledger (a retest verifier session) is still
     * readable, but only in view-only mode.
     */
    /**
     * A scroll pane that consumes wheel events at its own boundary, so the
     * pane under the pointer scrolls and the rest of the page does not. The
     * listener is native and non-passive: it scrolls the nearest scrollable
     * descendant (or the pane itself) and always cancels the page scroll, so
     * hovering decides the target with no click.
     * @param {{current: HTMLElement|null}} ref - pane element ref.
     */
    function useIndependentWheel(ref) {
      React.useEffect(() => {
        const element = ref.current
        if (!element) return undefined
        const scrollable = (node) => (
          node instanceof HTMLElement
          && (node.scrollHeight > node.clientHeight + 1 || node.scrollWidth > node.clientWidth + 1)
        )
        const onWheel = (event) => {
          let target = event.target
          while (target && target !== element && !scrollable(target)) target = target.parentElement
          const pane = target && target !== element && scrollable(target) ? target : element
          if (pane !== element || scrollable(element)) {
            pane.scrollTop += event.deltaY
            pane.scrollLeft += event.deltaX
          }
          if (event.cancelable) event.preventDefault()
          event.stopPropagation()
        }
        element.addEventListener('wheel', onWheel, { passive: false })
        return () => element.removeEventListener('wheel', onWheel)
      }, [ref])
    }

    const SCROLL_PANE_PROPS = Object.freeze({
      overscrollBehavior: 'contain',
    })

    function SessionsTab(props) {
      const { active, task, focus } = props
      const taskId = task.id
      const [ledger, setLedger] = React.useState(null)
      const [loaded, setLoaded] = React.useState(false)
      const [error, setError] = React.useState('')
      const [selectedId, setSelectedId] = React.useState('')
      const [manualRef, setManualRef] = React.useState('')
      const [events, setEvents] = React.useState([])
      const [nextBefore, setNextBefore] = React.useState(null)
      const [hasMore, setHasMore] = React.useState(false)
      const [eventsLoaded, setEventsLoaded] = React.useState(false)
      const [eventsError, setEventsError] = React.useState('')
      const [eventsUnavailable, setEventsUnavailable] = React.useState(false)
      // A ref the Host does not know inside this task's ledger (a retest
      // verifier session that is not ledgered yet) answers 404 on the events
      // route. That is a "not readable yet" state, not a page failure.
      const [eventsMissing, setEventsMissing] = React.useState(false)
      const [loadingOlder, setLoadingOlder] = React.useState(false)
      const [message, setMessage] = React.useState('')
      const [notice, setNotice] = React.useState(null)
      const [busy, setBusy] = React.useState('')
      const [expanded, setExpanded] = React.useState(() => new Set())
      const [transcriptVersion, setTranscriptVersion] = React.useState(0)
      const [deleteTarget, setDeleteTarget] = React.useState(null)
      const appliedFocus = React.useRef(null)
      const streamRef = React.useRef('')
      const scrollRef = React.useRef(null)
      const listRef = React.useRef(null)
      useIndependentWheel(listRef)
      useIndependentWheel(scrollRef)

      const loadSessions = React.useCallback(async () => {
        try {
          const payload = await requestJson(API + '/sessions?taskId=' + encodeURIComponent(taskId))
          setLedger(payload ?? null)
          setError('')
        } catch (exc) {
          setError('会话台账读取失败：' + (exc?.message || exc))
        } finally {
          setLoaded(true)
        }
      }, [taskId])

      useActivePoll(active, 5000, loadSessions, taskId)

      const groups = React.useMemo(() => {
        const rawGroups = ledger?.groups
        const flat = Array.isArray(ledger?.sessions) ? ledger.sessions : []
        const result = {}
        for (const group of SESSION_GROUPS) {
          const rows = Array.isArray(rawGroups?.[group.key])
            ? rawGroups[group.key]
            : flat.filter((row) => row?.role === group.key)
          result[group.key] = rows.filter((row) => row && typeof row === 'object')
        }
        return result
      }, [ledger])

      const allRows = React.useMemo(() => SESSION_GROUPS.flatMap((group) => groups[group.key]), [groups])
      const counts = ledger?.counts ?? null
      const selected = manualRef === ''
        ? (allRows.find((row) => row.id === selectedId) ?? allRows[0] ?? null)
        : null
      const viewing = manualRef !== ''
        ? {
          id: 'external:' + manualRef,
          role: 'system',
          ref: manualRef,
          refKnown: true,
          status: 'unknown',
          label: '外部会话',
          startedAt: null,
          endedAt: null,
          durationMs: null,
          lastActivityAt: null,
          lastActivity: null,
          activityCount: 0,
          intentId: null,
          error: null,
        }
        : selected
      const ref = manualRef !== ''
        ? manualRef
        : (viewing && viewing.refKnown !== false && typeof viewing.ref === 'string' && viewing.ref !== 'unknown'
          ? viewing.ref
          : '')
      const worker = manualRef === '' && viewing?.role === 'worker' ? viewing : null
      const workerState = worker?.status ?? ''
      const workerIntentId = worker?.intentId ?? ''

      // A transcript focus requested by the retests tab: select the matching
      // ledger row, or fall back to a view-only ad-hoc ref. The nonce guard keeps
      // a 5s ledger refresh from stealing a manually selected session.
      React.useEffect(() => {
        if (!focus?.ref) return
        if (appliedFocus.current === focus.nonce) return
        const requested = String(focus.ref)
        // A failed ledger read still lets the requested transcript open: the
        // events route takes any ref and does not depend on the ledger.
        if (!ledger) {
          if (!loaded) return
          appliedFocus.current = focus.nonce
          setSelectedId('')
          setManualRef(requested)
          return
        }
        const match = allRows.find((row) => row.refKnown !== false && row.ref === requested)
          ?? allRows.find((row) => row.ref === requested)
        if (match) {
          setSelectedId(match.id)
          setManualRef('')
        } else {
          setSelectedId('')
          setManualRef(requested)
        }
        appliedFocus.current = focus.nonce
      }, [focus, ledger, allRows, loaded])

      // The transcript route is task-scoped: `taskId` is mandatory, because a
      // ref is only addressable through the task whose ledger recorded it
      // (`sessionInTask`). Without it the route answers 400.
      const fetchNewest = React.useCallback(async () => {
        const params = new URLSearchParams({ taskId, ref, before: '0', limit: '50' })
        const payload = await requestJson(API + '/sessions/events?' + params.toString())
        return transcriptPage(payload)
      }, [taskId, ref])

      // Reset + first page whenever the ref changes or an action asks for a
      // fresh read (`transcriptVersion`). `active` is deliberately NOT a
      // dependency: this tab stays mounted across tab switches, so re-entering
      // it must keep every older page the user already paged in. Liveness is the
      // tail poll's job (below), not the reset's.
      React.useEffect(() => {
        streamRef.current = ref
        setEvents([])
        setNextBefore(null)
        setHasMore(false)
        setEventsError('')
        setEventsUnavailable(false)
        setEventsMissing(false)
        setEventsLoaded(false)
        setExpanded(new Set())
        if (!ref) {
          setEventsLoaded(true)
          return undefined
        }
        let cancelled = false
        const run = async () => {
          try {
            const page = await fetchNewest()
            if (cancelled) return
            setEventsUnavailable(page.unavailable)
            setNextBefore(page.nextBefore)
            setHasMore(page.hasMore && !page.unavailable)
            setEvents(page.unavailable ? [] : page.rows.slice().reverse())
          } catch (exc) {
            if (cancelled) return
            if (exc?.status === 404) {
              // Not a failure of this tab: the ref has no readable host log in
              // this task (yet). Keep the panel quiet and explain it.
              setEventsMissing(true)
              setEventsError('')
            } else {
              setEventsError('transcript 读取失败：' + (exc?.message || exc))
            }
          } finally {
            if (!cancelled) setEventsLoaded(true)
          }
        }
        void run()
        return () => { cancelled = true }
      }, [ref, transcriptVersion, fetchNewest])

      // Tail poll: the newest page is merged into the loaded window, never
      // replacing older pages the user already paged in. It only runs while this
      // tab is active, and returning to the tab pulls once immediately (same ref
      // only — a new ref already got its first page from the reset effect).
      const tailRef = React.useRef('')
      React.useEffect(() => {
        if (!active || !ref) return undefined
        const pull = () => {
          if (streamRef.current !== ref) return
          void fetchNewest().then((page) => {
            if (streamRef.current !== ref) return
            if (page.unavailable) {
              setEventsUnavailable(true)
              return
            }
            setEvents((current) => mergeTranscriptTail(current, page.rows.slice().reverse()))
          }).catch(() => {})
        }
        if (tailRef.current === ref) pull()
        else tailRef.current = ref
        const timer = setInterval(pull, 10000)
        return () => clearInterval(timer)
      }, [active, ref, fetchNewest])

      // Keep the newest row in view when a session is opened, but never yank the
      // scroll position on a background poll.
      React.useEffect(() => {
        const node = scrollRef.current
        if (!node) return
        node.scrollTop = node.scrollHeight
      }, [ref, eventsLoaded])

      const loadOlder = async () => {
        if (!ref || loadingOlder || !hasMore || nextBefore === null) return
        setLoadingOlder(true)
        try {
          const params = new URLSearchParams({
            taskId,
            ref,
            before: String(nextBefore),
            limit: '50',
          })
          const payload = await requestJson(API + '/sessions/events?' + params.toString())
          const page = transcriptPage(payload)
          if (page.unavailable) {
            setEventsUnavailable(true)
            setHasMore(false)
            return
          }
          const older = page.rows.slice().reverse()
          setEvents((current) => older.concat(current))
          setNextBefore(page.nextBefore)
          setHasMore(page.hasMore)
          setEventsError('')
        } catch (exc) {
          if (exc?.status === 404) {
            setEventsMissing(true)
            setEventsError('')
            setHasMore(false)
          } else {
            setEventsError('更早记录读取失败：' + (exc?.message || exc))
          }
        } finally {
          setLoadingOlder(false)
        }
      }

      const toggleExpanded = (key) => {
        setExpanded((current) => {
          const next = new Set(current)
          if (next.has(key)) next.delete(key)
          else next.add(key)
          return next
        })
      }

      const noticeFor = (tone, text) => setNotice({ tone, text })

      const canSteer = manualRef === '' && Boolean(viewing) && viewing.refKnown !== false
        && ref !== '' && viewing.role !== 'main'
        && (viewing.status === 'running' || viewing.status === 'paused')

      const steerReason = manualRef !== ''
        ? '该 ref 不在任务的会话台账中（复测 verifier 等），仅可查看 transcript。'
        : !viewing
          ? '选择左侧一个会话查看 transcript。'
          : viewing.refKnown === false
            ? '该会话没有可用的宿主 session id（旧记录），无法发送消息。'
            : viewing.role === 'main'
              ? '主 Agent 会话不能通过该面板 steer 或中断。'
              : (viewing.status !== 'running' && viewing.status !== 'paused')
                  ? '仅运行中 / 暂停中的子会话可 steer 或中断（当前：' + sessionStateMeta(viewing.status, viewing.role).label + '）。'
                  : 'Enter 发送；中断会把输入框内容作为原因（留空则记 user）。'

      const sendMessage = async () => {
        if (!canSteer) return
        const text = message.trim()
        if (text === '') {
          noticeFor('error', '请输入要发送的消息')
          return
        }
        if (text.length > 4000) {
          noticeFor('error', '消息不能超过 4000 个字符')
          return
        }
        setBusy('message')
        setNotice(null)
        try {
          // `POST /api/sessions/message` accepts exactly `{taskId, ref, message}`
          // and rejects any other key with a 400.
          await postJson(API + '/sessions/message', { taskId, ref, message: text })
          setMessage('')
          noticeFor('ok', '消息已发送给 ' + sessionDisplay(viewing))
          setTranscriptVersion((value) => value + 1)
          void loadSessions()
        } catch (exc) {
          noticeFor('error', actionErrorMessage(exc, '发送消息'))
        } finally {
          setBusy('')
        }
      }

      const interrupt = async () => {
        if (!canSteer) return
        setBusy('interrupt')
        setNotice(null)
        try {
          const reason = message.trim()
          // `POST /api/sessions/interrupt` accepts exactly `{taskId, ref,
          // reason?}`; `reason` is optional, `taskId` is not.
          const body = reason !== '' ? { taskId, ref, reason } : { taskId, ref }
          await postJson(API + '/sessions/interrupt', body)
          noticeFor('ok', '已发送中断请求')
          setTranscriptVersion((value) => value + 1)
          void loadSessions()
        } catch (exc) {
          noticeFor('error', actionErrorMessage(exc, '中断'))
        } finally {
          setBusy('')
        }
      }

      // Verified against src/sessions.js `controlIntent`: the body accepts only
      // `intentId/action/mode/reason` and rejects any other key with a 400, so
      // `taskId` is deliberately not sent — the intent id already names the task
      // that owns it (`node.taskId`).
      const runControl = async (action) => {
        if (!workerIntentId) return
        setBusy(action)
        setNotice(null)
        try {
          const body = { intentId: workerIntentId, action }
          if (action === 'cancel') body.mode = 'soft'
          // pause/resume/rerun need no reason; only the delete dialog records one.
          await postJson(API + '/intents/control', body)
          const notices = {
            pause: 'Worker 已暂停',
            resume: '已恢复，等待重新领取',
            cancel: '已删除（原因已记录，规划者将据此重新规划）',
            rerun: '已重跑，等待重新领取',
          }
          if (action === 'resume' || action === 'cancel') setMessage('')
          noticeFor('ok', notices[action] ?? '已提交')
          setTranscriptVersion((value) => value + 1)
          void loadSessions()
        } catch (exc) {
          noticeFor('error', actionErrorMessage(exc, '意图控制'))
        } finally {
          setBusy('')
        }
      }

      const confirmDelete = async () => {
        if (!deleteTarget) return
        const reason = String(deleteTarget.value ?? '').trim()
        if (reason === '') {
          setDeleteTarget((current) => (current ? { ...current, error: '请填写删除原因' } : current))
          return
        }
        setDeleteTarget((current) => (current ? { ...current, busy: true, error: '' } : current))
        try {
          await postJson(API + '/intents/control', {
            intentId: deleteTarget.intentId,
            action: 'cancel',
            mode: 'soft',
            reason,
          })
          setDeleteTarget(null)
          noticeFor('ok', '已删除（原因已记录，规划者将据此重新规划）')
          setTranscriptVersion((value) => value + 1)
          void loadSessions()
        } catch (exc) {
          setDeleteTarget((current) => (current
            ? { ...current, busy: false, error: actionErrorMessage(exc, '删除') }
            : current))
        }
      }

      const renderSessionItem = (row) => {
        const meta = sessionStateMeta(row.status, row.role)
        const palette = TONES[meta.tone] ?? TONES.neutral
        const isSelected = manualRef === '' && viewing?.id === row.id
        return h('button', {
          key: row.id,
          type: 'button',
          role: 'option',
          'aria-selected': isSelected,
          title: row.lastActivity || row.label || row.ref,
          onClick: () => {
            setManualRef('')
            setSelectedId(row.id)
          },
          style: {
            display: 'flex',
            flexDirection: 'column',
            gap: '2px',
            width: '100%',
            textAlign: 'left',
            padding: '6px 8px',
            borderRadius: '6px',
            cursor: 'pointer',
            border: '1px solid ' + (isSelected ? accent : 'transparent'),
            borderLeft: '3px solid ' + (isSelected ? accent : palette.text),
            background: isSelected ? raised : 'transparent',
            color: ink,
            fontSize: '11.5px',
            minWidth: 0,
            boxSizing: 'border-box',
          },
        },
        h('div', { style: { display: 'flex', alignItems: 'center', gap: '6px', minWidth: 0 } },
          h('span', {
            style: { width: '7px', height: '7px', borderRadius: '999px', background: palette.text, flexShrink: 0 },
          }),
          h('span', {
            style: {
              flex: 1,
              minWidth: 0,
              overflow: 'hidden',
              textOverflow: 'ellipsis',
              whiteSpace: 'nowrap',
              fontWeight: isSelected ? 600 : 500,
            },
          }, row.label || row.ref || '未命名会话'),
          row.refKnown === false
            ? h(Chip, { tone: 'slate', title: '宿主未记录该子会话 id（旧记录）' }, '无 ref')
            : null),
        h('div', {
          style: { display: 'flex', alignItems: 'center', gap: '6px', color: muted, fontSize: '10.5px', minWidth: 0 },
        },
        h('span', { style: { color: palette.text, fontWeight: 600, flexShrink: 0 } }, meta.label),
        row.intentId
          ? h('span', { title: row.intentId, style: { fontFamily: MONO_FONT, flexShrink: 0 } },
            '#' + String(row.intentId).slice(-8))
          : null,
        row.activityCount > 0 ? h('span', { style: { flexShrink: 0 } }, row.activityCount + ' 步') : null,
        h('span', { style: { marginLeft: 'auto', flexShrink: 0 } },
          h(RelativeTime, { value: row.lastActivityAt }))))
      }

      const groupSections = SESSION_GROUPS.map((group) => {
        const rows = groups[group.key] ?? []
        return h('div', { key: group.key, style: { display: 'flex', flexDirection: 'column', gap: '2px' } },
          h('div', {
            style: {
              display: 'flex',
              alignItems: 'center',
              gap: '6px',
              padding: '6px 2px 2px',
              color: muted,
              fontSize: '10.5px',
              fontWeight: 600,
            },
          },
          h('span', null, group.label),
          h('span', { style: { marginLeft: 'auto', fontVariantNumeric: 'tabular-nums' } }, String(rows.length))),
          rows.length === 0
            ? h('div', { style: { color: muted, fontSize: '10.5px', padding: '2px 8px 4px' } },
              group.key === 'worker' ? '暂无运行中的 Worker 会话' : '暂无记录')
            : rows.map(renderSessionItem))
      })

      // One folded execution row per tool call (its result folded in), so the
      // transcript reads as steps instead of paired host events.
      const transcriptRows = pairTranscriptEvents(events).filter(isTranscriptRowReadable)

      const workerControls = worker && workerIntentId
        ? h('div', {
          style: {
            display: 'flex',
            alignItems: 'center',
            gap: '6px',
            flexWrap: 'wrap',
            padding: '6px 10px',
            borderTop: '1px solid ' + line,
            background: raised,
          },
        },
        h('span', { style: { color: muted, fontSize: '10.5px' } }, '意图控制'),
        h(SessionStateBadge, { value: workerState, role: 'worker' }),
        h(ActionButton, {
          disabled: !canControlIntent(workerState, 'pause') || busy !== '',
          title: '暂停运行中的意图（会中止当前执行）',
          onClick: () => { void runControl('pause') },
        }, busy === 'pause' ? '暂停中…' : '暂停'),
        h(ActionButton, {
          disabled: !canControlIntent(workerState, 'resume') || busy !== '',
          title: '恢复已暂停的意图（回到待领）',
          onClick: () => { void runControl('resume') },
        }, busy === 'resume' ? '恢复中…' : '恢复'),
        h(ActionButton, {
          tone: 'danger',
          disabled: !canControlIntent(workerState, 'cancel') || busy !== '',
          title: '软删除：保留意图与产出，需要填写原因',
          onClick: () => setDeleteTarget({
            intentId: workerIntentId,
            label: worker.label || workerIntentId,
            value: '',
            error: '',
            busy: false,
          }),
        }, '删除'),
        h(ActionButton, {
          disabled: !canControlIntent(workerState, 'rerun') || busy !== '',
          title: '重跑已结束的意图（阻塞 / 耗尽 / 已停止）',
          onClick: () => { void runControl('rerun') },
        }, busy === 'rerun' ? '重跑中…' : '重跑'),
        h('span', { style: { marginLeft: 'auto', color: muted, fontSize: '10px' } }, '按意图状态启用'))
        : null

      const totals = counts && Number.isFinite(counts.total)
        ? '主 ' + counts.main + ' · Planner ' + counts.planner + ' · Worker ' + counts.worker + ' · 系统 ' + counts.system
        : '共 ' + allRows.length + ' 个会话'

      const rightHeader = viewing
        ? h('div', {
          style: {
            flexShrink: 0,
            display: 'flex',
            flexDirection: 'column',
            gap: '2px',
            padding: '8px 10px',
            borderBottom: '1px solid ' + line,
          },
        },
        h('div', { style: { display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap', minWidth: 0 } },
          h('span', {
            style: {
              fontWeight: 600,
              fontSize: '12.5px',
              minWidth: 0,
              overflow: 'hidden',
              textOverflow: 'ellipsis',
              whiteSpace: 'nowrap',
            },
          }, sessionDisplay(viewing)),
          manualRef !== ''
            ? h(Chip, { tone: 'slate' }, '外部会话')
            : h(Chip, { tone: 'slate' }, sessionGroupLabel(viewing.role)),
          h(SessionStateBadge, { value: viewing.status, role: viewing.role }),
          viewing.error ? h(Chip, { tone: 'red', title: viewing.error }, '异常返回') : null),
        h('div', {
          style: { display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap', color: muted, fontSize: '10.5px' },
        },
        h('span', {
          title: viewing.ref || '',
          style: {
            fontFamily: MONO_FONT,
            maxWidth: '240px',
            overflow: 'hidden',
            textOverflow: 'ellipsis',
            whiteSpace: 'nowrap',
          },
        }, viewing.ref || '无 session ref'),
        h('span', { title: '运行时长（首步 → 末步）' }, '时长 ' + (formatDuration(viewing.durationMs) ?? EM_DASH)),
        h('span', null, '步骤 ' + (viewing.activityCount ?? 0)),
        h('span', { style: { display: 'inline-flex', alignItems: 'center', gap: '4px' } },
          '最近 ',
          h(RelativeTime, { value: viewing.lastActivityAt })),
        viewing.error ? h('span', { style: { color: '#dc2626' } }, viewing.error) : null))
        : null

      const steerBar = h('div', {
        style: {
          flexShrink: 0,
          display: 'flex',
          flexDirection: 'column',
          gap: '4px',
          padding: '6px 10px',
          borderBottom: '1px solid ' + line,
        },
      },
      h('div', { style: { display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' } },
        h(TextInput, {
          value: message,
          placeholder: canSteer
            ? '给 ' + sessionDisplay(viewing) + ' 发消息，或填写中断原因…'
            : '当前会话不可 steer',
          disabled: !canSteer || busy !== '',
          ariaLabel: 'steer 消息或中断原因',
          onChange: setMessage,
          onKeyDown: (event) => {
            if (event.key === 'Enter' && !event.shiftKey) void sendMessage()
          },
          style: { flex: 1, minWidth: '160px' },
        }),
        h(ActionButton, {
          tone: 'primary',
          disabled: !canSteer || busy !== '',
          onClick: () => { void sendMessage() },
        }, busy === 'message' ? '发送中…' : '发送'),
        h(ActionButton, {
          tone: 'danger',
          disabled: !canSteer || busy !== '',
          title: '中断该子会话；输入框内容会作为中断原因',
          onClick: () => { void interrupt() },
        }, busy === 'interrupt' ? '中断中…' : '中断')),
      h('div', { style: { color: muted, fontSize: '10px' } }, steerReason))

      return h('div', {
        style: {
          flex: '1 1 auto',
          // The two panes below own their scrolling. A viewport-relative height
          // keeps the page itself still, so reading a worker transcript never
          // drags the session list along with it.
          height: '100%',
          minHeight: '420px',
          minWidth: 0,
          overflow: 'hidden',
          display: 'flex',
          flexDirection: 'column',
          padding: '12px 16px 14px',
          gap: '8px',
          boxSizing: 'border-box',
        },
      },
      h('div', { style: { display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap', flexShrink: 0 } },
        h('span', { style: { fontWeight: 600, fontSize: '12.5px' } }, '会话'),
        h('span', { style: { color: muted, fontSize: '11px' } }, totals),
        h(ActionButton, { onClick: () => { void loadSessions() }, title: '台账每 5s 轮询' }, '刷新'),
        h('span', { style: { marginLeft: 'auto', color: muted, fontSize: '10.5px' } },
          'transcript 反向分页 · 自动尾随 10s')),
      notice ? h(InlineNotice, { tone: notice.tone }, notice.text) : null,
      error ? h(InlineNotice, { tone: 'error' }, error) : null,
      !loaded && !error
        ? h('div', { style: { color: muted, padding: '8px 2px' } }, '读取会话台账…')
        : null,
      h('div', {
        style: {
          flex: 1,
          minHeight: 0,
          display: 'flex',
          gap: '10px',
          alignItems: 'stretch',
          minWidth: 0,
        },
      },
      // Left: the four ledger groups.
      h('div', {
        style: {
          flex: '0 0 clamp(13rem, 22%, 18rem)',
          minWidth: 0,
          minHeight: 0,
          display: 'flex',
          flexDirection: 'column',
          border: '1px solid ' + line,
          borderRadius: '8px',
          overflow: 'hidden',
        },
      },
      h('div', {
        style: {
          flexShrink: 0,
          display: 'flex',
          alignItems: 'center',
          gap: '6px',
          padding: '6px 10px',
          borderBottom: '1px solid ' + line,
          background: raised,
          fontSize: '11px',
          fontWeight: 600,
        },
      },
      h('span', null, '会话列表'),
      h('span', { style: { marginLeft: 'auto', color: muted, fontWeight: 400 } }, String(allRows.length))),
      h('div', {
        ref: listRef,
        role: 'listbox',
        'aria-label': '会话列表',
        ...SCROLL_PANE_PROPS,
        style: {
          flex: 1,
          minHeight: 0,
          overflow: 'auto',
          padding: '4px 6px 8px',
          display: 'flex',
          flexDirection: 'column',
          gap: '2px',
        },
      }, groupSections)),
      // Right: session header, steer, intent controls, transcript.
      h('div', {
        style: {
          flex: 1,
          minWidth: 0,
          minHeight: 0,
          display: 'flex',
          flexDirection: 'column',
          border: '1px solid ' + line,
          borderRadius: '8px',
          overflow: 'hidden',
        },
      },
      rightHeader,
      steerBar,
      workerControls,
      h('div', {
        ref: scrollRef,
        ...SCROLL_PANE_PROPS,
        style: {
          flex: 1,
          minHeight: 0,
          overflow: 'auto',
          padding: '10px 12px',
          display: 'flex',
          flexDirection: 'column',
          gap: '8px',
        },
      },
      !ref
        ? h(EmptyState, {
          // A selected legacy row has no host ref, which is a different state
          // from "nothing selected": saying 选择左侧一个会话 would be false.
          title: viewing && viewing.refKnown === false ? '该会话没有可用的 session ref' : '选择左侧一个会话',
          hint: viewing && viewing.refKnown === false
            ? '宿主未记录该子会话的 session id（旧记录），因此读不到它的 transcript；其他会话不受影响。'
            : '主 Agent / Planner / Workers / 系统审计都可查看；没有 session ref 的旧记录无法读取宿主日志。',
        })
        : eventsUnavailable
          ? h(EmptyState, {
            title: 'transcript 不可用',
            hint: '宿主没有提供 sessionQuery（或读取失败），该会话无法显示真实步骤。',
            action: h(ActionButton, {
              onClick: () => setTranscriptVersion((value) => value + 1),
            }, '重试'),
          })
          : eventsMissing
            ? h(EmptyState, {
              title: '该复测会话暂不可读',
              hint: '这个 session ref 还没有进入本任务的会话台账（复测 verifier 会话正在补录），'
                + '宿主因此暂时无法提供它的 transcript。台账补齐后点「重试」即可看到记录；'
                + '这不影响复测本身的结论。',
              action: h(ActionButton, {
                onClick: () => setTranscriptVersion((value) => value + 1),
              }, '重试'),
            })
            : h(React.Fragment, null,
            hasMore
              ? h('div', { style: { display: 'flex', justifyContent: 'center' } },
                h(ActionButton, {
                  onClick: () => { void loadOlder() },
                  disabled: loadingOlder,
                }, loadingOlder ? '加载更早历史…' : '↑ 加载更早历史'))
              : null,
            eventsError ? h(InlineNotice, { tone: 'error' }, eventsError) : null,
            !eventsLoaded && eventsError === ''
              ? h('div', { style: { color: muted } }, '读取 transcript…')
              : null,
            eventsLoaded && transcriptRows.length === 0 && eventsError === '' && !eventsUnavailable
              ? h(EmptyState, { title: '暂无活动记录', hint: '该会话还没有可读的 transcript 事件。' })
              : null,
            transcriptRows.map((row, index) => h(TranscriptItem, {
              key: transcriptKey(row) + ':' + index,
              row,
              expanded: expanded.has(transcriptKey(row)),
              onToggle: () => toggleExpanded(transcriptKey(row)),
            })))))),
      h(ReasonDialog, {
        open: Boolean(deleteTarget),
        title: deleteTarget ? '删除 Worker 意图？' : '',
        description: deleteTarget
          ? '软删除会保留意图、血缘与产出，只把它置为已删除；规划者会据此重新规划。'
          : '',
        placeholder: '删除原因（必填）',
        value: deleteTarget?.value ?? '',
        error: deleteTarget?.error ?? '',
        busy: deleteTarget?.busy === true,
        confirmLabel: '确认删除',
        tone: 'danger',
        hint: '原因会写入意图记录（delete_reason）。',
        onChange: (value) => setDeleteTarget((current) => (current ? { ...current, value } : current)),
        onCancel: () => setDeleteTarget(null),
        onConfirm: () => { void confirmDelete() },
      }))
    }

    // ── 播报板 tab ───────────────────────────────────────────────────────────

    /** Broadcast node types: the six kinds plus the `origin` fact subtype. */
    const BROADCAST_TYPES = Object.freeze({
      origin: { label: '起点', tone: 'slate', color: '#64748b' },
      task: { label: '根任务', tone: 'slate', color: '#475569' },
      goal: { label: '目标', tone: 'blue', color: '#3b82f6' },
      intent: { label: '意图', tone: 'violet', color: '#8b5cf6' },
      fact: { label: '事实', tone: 'green', color: '#22c55e' },
      finding: { label: '漏洞', tone: 'rose', color: '#f43f5e' },
      hint: { label: '提示', tone: 'violet', color: '#a855f7' },
      digest: { label: '压缩', tone: 'slate', color: '#14b8a6' },
    })

    /** Type metadata of one broadcast node (`origin` is a fact state, not a kind). */
    function broadcastTypeMeta(node) {
      const type = node?.kind === 'fact' && node?.state === 'origin' ? 'origin' : String(node?.kind ?? '')
      return BROADCAST_TYPES[type] ?? { label: type || '节点', tone: 'neutral', color: '#64748b' }
    }

    /** Filter chips (spec §2.8): 起点 rides along with 事实. */
    const BROADCAST_KIND_FILTERS = Object.freeze([
      { value: 'goal', label: '目标' },
      { value: 'intent', label: '意图' },
      { value: 'fact', label: '事实' },
      { value: 'finding', label: '漏洞' },
      { value: 'hint', label: '提示' },
      { value: 'digest', label: '压缩' },
    ])

    /** Short Chinese relation labels used by the expanded row. */
    const BROADCAST_RELATION_LABELS = Object.freeze({
      spawns: '派生',
      derived_from: '意图链',
      yields: '产出',
      proves: '证明',
      covers: '压缩',
      anchors: '锚定',
    })

    /** Relation label; unknown relations echo themselves. */
    function broadcastRelationLabel(relation) {
      return BROADCAST_RELATION_LABELS[relation] ?? String(relation ?? '')
    }

    /** Node states that are not task/intent states (broadcast board §1.3). */
    const BROADCAST_STATE_META = Object.freeze({
      // Goals are broadcast nodes too, and their vocabulary is the goal domain
      // (met / proven / asserted / abandoned), never the raw graph state.
      goal: Object.freeze({ ...CLIENT_STATUS.goal }),
      finding: { confirmed: ['已确认', 'red'], dismissed: ['已排除', 'slate'] },
      fact: { confirmed: ['已确认', 'green'], dismissed: ['已否定', 'slate'], origin: ['起点', 'slate'] },
      hint: { active: ['待采纳', 'violet'], consumed: ['已采纳', 'slate'] },
      digest: { active: ['生效中', 'green'], superseded: ['已替代', 'slate'] },
    })

    /** Label + tone of one node state; falls back to the shared domain tables. */
    function broadcastStateMeta(node) {
      const kind = String(node?.kind ?? '')
      const state = String(node?.state ?? '')
      const table = BROADCAST_STATE_META[kind]
      if (table && table[state]) return { label: table[state][0], tone: table[state][1] }
      const shared = CLIENT_STATUS[kind]?.[state]
      if (shared) return { label: shared[0], tone: shared[1] }
      return { label: state === '' ? EM_DASH : state, tone: 'neutral' }
    }

    /** Display title of one broadcast node (the route's `label` wins). */
    function broadcastTitle(node) {
      const payload = node?.payload && typeof node.payload === 'object' ? node.payload : {}
      return String(node?.label || payload.text || payload.summary || payload.title || payload.name || node?.id || '')
    }

    /** Pretty payload body of one node; an empty payload is stated, not hidden. */
    function broadcastPayloadText(node) {
      const payload = node?.payload && typeof node.payload === 'object' ? node.payload : {}
      if (Object.keys(payload).length === 0) return '（无 payload）'
      try {
        return JSON.stringify(payload, null, 2)
      } catch {
        return '（payload 无法序列化）'
      }
    }

    /**
     * Upstream / downstream neighbours of one page node.
     * Edges are undirected in storage, so `to === id` is an upstream link and
     * `from === id` a downstream one; anchor edges belong to the asset list and
     * are skipped here.
     * @param {string} nodeId - the page node.
     * @param {object[]} edges - page edges.
     * @param {object} refs - id → node summary map.
     * @returns {{upstream: object[], downstream: object[]}} neighbours.
     */
    function broadcastLinksOf(nodeId, edges, refs) {
      const upstream = []
      const downstream = []
      for (const edge of Array.isArray(edges) ? edges : []) {
        if (!edge || edge.relation === 'anchors') continue
        const collect = (otherId, bucket) => {
          if (!otherId || otherId === nodeId) return
          const ref = refs?.[otherId] ?? {}
          bucket.push({
            id: otherId,
            relation: edge.relation,
            label: ref.label || otherId,
            kind: ref.kind ?? '',
            state: ref.state ?? '',
          })
        }
        if (edge.to === nodeId) collect(edge.from, upstream)
        else if (edge.from === nodeId) collect(edge.to, downstream)
      }
      return { upstream, downstream }
    }

    /** One broadcast timeline row: clock + dot + collapsible content. */
    function BroadcastRow(props) {
      const { node } = props
      const type = broadcastTypeMeta(node)
      const state = broadcastStateMeta(node)
      const payload = node?.payload && typeof node.payload === 'object' ? node.payload : {}
      const priority = Number(payload.priority)
      const title = broadcastTitle(node)
      const nodeAssets = Array.isArray(props.assets)
        ? props.assets.filter((asset) => asset && asset.nodeId === node.id)
        : []
      const links = broadcastLinksOf(node.id, props.edges, props.refs)
      const deleteReason = payload.delete_reason || payload.deleteReason || ''
      const expanded = props.expanded === true
      const linkLine = (entry, bucket) => h('div', {
        key: bucket + ':' + entry.id + ':' + entry.relation,
        style: { display: 'flex', alignItems: 'center', gap: '6px', padding: '2px 0', minWidth: 0 },
      },
      h(Chip, { tone: 'slate', title: entry.relation }, broadcastRelationLabel(entry.relation)),
      h('span', {
        style: {
          fontFamily: MONO_FONT,
          fontSize: '10px',
          color: muted,
          flexShrink: 0,
        },
      }, '#' + shortId(entry.id, 10)),
      h('span', {
        style: { flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
      }, entry.label || entry.id),
      entry.kind
        ? h('span', { style: { color: muted, fontSize: '10px', flexShrink: 0 } }, broadcastTypeMeta(entry).label)
        : null)
      return h('div', {
        style: {
          display: 'grid',
          gridTemplateColumns: '78px 26px minmax(0, 1fr)',
          alignItems: 'stretch',
          columnGap: '2px',
        },
      },
      // Clock column: HH:MM:SS + relative time.
      h('div', {
        style: {
          display: 'flex',
          flexDirection: 'column',
          alignItems: 'flex-end',
          gap: '1px',
          paddingTop: '7px',
          color: muted,
          fontSize: '10px',
        },
      },
      h('span', {
        style: { fontFamily: MONO_FONT, fontVariantNumeric: 'tabular-nums', color: ink, fontSize: '10.5px' },
      }, formatClock(node.createdAt) || EM_DASH),
      h(RelativeTime, { value: node.createdAt })),
      // Timeline column: continuous line + one solid type dot.
      h('div', {
        style: { position: 'relative', display: 'flex', justifyContent: 'center', paddingTop: '9px' },
      },
      h('div', {
        style: { position: 'absolute', top: 0, bottom: 0, left: '50%', width: '1px', background: line },
      }),
      h('div', {
        title: type.label,
        style: {
          position: 'relative',
          width: '11px',
          height: '11px',
          borderRadius: '999px',
          background: type.color,
          boxShadow: '0 0 0 4px ' + surface,
          flexShrink: 0,
        },
      })),
      // Content column.
      h('div', {
        style: {
          borderBottom: '1px solid ' + line,
          padding: '4px 0 8px',
          minWidth: 0,
          background: props.fresh ? 'rgba(77,141,255,0.07)' : 'transparent',
        },
      },
      h('button', {
        type: 'button',
        'aria-expanded': expanded,
        onClick: props.onToggle,
        title: '展开 / 收起上下游与 payload',
        style: {
          display: 'flex',
          alignItems: 'flex-start',
          gap: '6px',
          width: '100%',
          padding: '2px 0',
          background: 'transparent',
          border: 'none',
          color: ink,
          cursor: 'pointer',
          textAlign: 'left',
          fontSize: '12px',
          minWidth: 0,
        },
      },
      h('span', { style: { color: muted, width: '10px', flexShrink: 0, lineHeight: '18px' } }, expanded ? '▾' : '▸'),
      h(Chip, { tone: type.tone, title: '节点类型' }, type.label),
      h('span', {
        title: node.id,
        style: {
          fontFamily: MONO_FONT,
          fontSize: '10.5px',
          color: muted,
          flexShrink: 0,
          maxWidth: '130px',
          overflow: 'hidden',
          textOverflow: 'ellipsis',
          whiteSpace: 'nowrap',
        },
      }, '#' + shortId(node.id, 12)),
      h(Chip, { tone: state.tone, title: '节点状态' }, state.label),
      node.kind === 'goal' || node.kind === 'intent'
        ? (Number.isFinite(priority) && priority > 0 ? h(Chip, { tone: 'amber', title: '优先级' }, 'P' + priority) : null)
        : null,
      props.fresh ? h(Chip, { tone: 'blue', title: '本次轮询新增' }, '新') : null,
      h('span', {
        style: {
          flex: 1,
          minWidth: 0,
          lineHeight: '1.5',
          ...(expanded
            ? { whiteSpace: 'pre-wrap', wordBreak: 'break-word' }
            : {
              display: '-webkit-box',
              WebkitLineClamp: 2,
              WebkitBoxOrient: 'vertical',
              overflow: 'hidden',
              wordBreak: 'break-word',
            }),
        },
      }, title || '（无摘要）')),
      expanded
        ? h('div', {
          style: { display: 'flex', flexDirection: 'column', gap: '5px', marginTop: '6px', paddingLeft: '16px' },
        },
        kvRow('节点', h('span', { style: { fontFamily: MONO_FONT, fontSize: '10.5px', wordBreak: 'break-all' } }, node.id)),
        kvRow('类型', type.label),
        kvRow('来源', String(payload.origin ?? payload.source ?? 'system')),
        kvRow('时间', formatTime(node.createdAt)),
        deleteReason
          ? h('div', {
            style: {
              border: '1px solid rgba(239,68,68,0.4)',
              background: 'rgba(239,68,68,0.08)',
              borderRadius: '6px',
              padding: '5px 8px',
              color: '#dc2626',
              fontSize: '11px',
              wordBreak: 'break-word',
            },
          }, '删除原因：' + String(deleteReason))
          : null,
        nodeAssets.length > 0
          ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: '3px' } },
            h('div', { style: { color: muted, fontSize: '10.5px' } }, '涉及资产 · ' + nodeAssets.length),
            h('div', { style: { display: 'flex', flexWrap: 'wrap', gap: '4px' } },
              nodeAssets.map((asset) => h(Chip, {
                key: asset.id,
                tone: 'blue',
                title: asset.kind,
              }, String(asset.label || asset.key || asset.id)))))
          : null,
        h('div', {
          style: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))', gap: '8px' },
        },
        h('div', null,
          h('div', { style: { color: muted, fontSize: '10.5px', marginBottom: '2px' } },
            '上游 · 由此而来（' + links.upstream.length + '）'),
          links.upstream.length === 0
            ? h('div', { style: { color: muted, fontSize: '11px' } }, '无上游')
            : links.upstream.map((entry) => linkLine(entry, 'up'))),
        h('div', null,
          h('div', { style: { color: muted, fontSize: '10.5px', marginBottom: '2px' } },
            '下游 · 由此产生（' + links.downstream.length + '）'),
          links.downstream.length === 0
            ? h('div', { style: { color: muted, fontSize: '11px' } }, '无下游')
            : links.downstream.map((entry) => linkLine(entry, 'down')))),
        h('div', null,
          h('div', { style: { color: muted, fontSize: '10.5px', marginBottom: '2px' } }, 'payload'),
          h('pre', {
            style: {
              margin: 0,
              whiteSpace: 'pre-wrap',
              wordBreak: 'break-word',
              fontFamily: MONO_FONT,
              fontSize: '10.5px',
              lineHeight: '1.5',
              maxHeight: '220px',
              overflow: 'auto',
              background: raised,
              border: '1px solid ' + line,
              borderRadius: '6px',
              padding: '6px 8px',
            },
          }, broadcastPayloadText(node))))
        : null))
    }

    /**
     * 播报板: the exploration nodes read as a day-grouped timeline instead of a
     * topology. Search / kind chips / order feed the server page; the 8s poll
     * only refreshes the first page while it is the live position (newest first)
     * and otherwise only accumulates the unread count, so reading history is
     * never interrupted by a list replacement.
     */
    function BroadcastTab(props) {
      const { active, task } = props
      const taskId = task.id
      const [rows, setRows] = React.useState([])
      const [total, setTotal] = React.useState(0)
      const [edges, setEdges] = React.useState([])
      const [refs, setRefs] = React.useState({})
      const [assets, setAssets] = React.useState([])
      const [page, setPage] = React.useState(1)
      const [size, setSize] = React.useState(20)
      const [order, setOrder] = React.useState('desc')
      const [kind, setKind] = React.useState('')
      const [search, setSearch] = React.useState('')
      const [q, setQ] = React.useState('')
      const [auto, setAuto] = React.useState(true)
      const [expanded, setExpanded] = React.useState(() => new Set())
      const [freshIds, setFreshIds] = React.useState(() => new Set())
      const [pending, setPending] = React.useState(0)
      const [loaded, setLoaded] = React.useState(false)
      const [loading, setLoading] = React.useState(false)
      const [error, setError] = React.useState('')
      const seen = React.useRef(new Set())
      const requestSeq = React.useRef(0)
      const streamKey = kind + '|' + q + '|' + order + '|' + size

      const resetStream = React.useCallback(() => {
        seen.current = new Set()
        setFreshIds(new Set())
        setPending(0)
        setExpanded(new Set())
      }, [])

      // A different task is a different stream.
      React.useEffect(() => {
        resetStream()
        setPage(1)
        setKind('')
        setSearch('')
        setQ('')
        setOrder('desc')
      }, [taskId, resetStream])

      // Search is debounced so typing does not page-hit on every keystroke; a
      // different query is a different stream, so it always folds back to page 1
      // (otherwise a page number from the previous query would stick).
      React.useEffect(() => {
        const timer = setTimeout(() => {
          const next = search.trim()
          if (next === q) return
          resetStream()
          setPage(1)
          setQ(next)
        }, 300)
        return () => clearTimeout(timer)
      }, [search, q, resetStream])

      const fetchPage = React.useCallback(async (pageNumber, pageSize, orderValue, kindValue, query) => {
        const params = new URLSearchParams({
          taskId,
          page: String(pageNumber),
          size: String(pageSize),
          order: orderValue,
        })
        if (kindValue) params.set('kind', kindValue)
        if (query) params.set('q', query)
        const payload = await requestJson(API + '/nodes?' + params.toString())
        return {
          rows: listOf(payload, 'items').filter((row) => row && typeof row === 'object'),
          total: Number.isFinite(payload?.total) ? Number(payload.total) : 0,
          edges: Array.isArray(payload?.edges) ? payload.edges : [],
          refs: payload?.refs && typeof payload.refs === 'object' ? payload.refs : {},
          assets: Array.isArray(payload?.assets) ? payload.assets : [],
        }
      }, [taskId])

      const load = React.useCallback(async () => {
        const seq = requestSeq.current + 1
        requestSeq.current = seq
        setLoading(true)
        try {
          const data = await fetchPage(page, size, order, kind, q)
          if (requestSeq.current !== seq) return
          setRows(data.rows)
          setTotal(data.total)
          setEdges(data.edges)
          setRefs(data.refs)
          setAssets(data.assets)
          setError('')
          const live = order === 'desc' && page === 1
          if (live) {
            const known = seen.current
            const ids = data.rows.map((row) => String(row.id))
            const fresh = known.size === 0 ? [] : ids.filter((id) => !known.has(id))
            ids.forEach((id) => known.add(id))
            setFreshIds(new Set(fresh))
            setPending(0)
          } else if (seen.current.size === 0) {
            // Prime the unread baseline from page 1 so leaving the live position
            // never reports the rows already on screen as unread.
            const probePage = await fetchPage(1, size, 'desc', kind, q)
            if (requestSeq.current !== seq) return
            probePage.rows.forEach((row) => seen.current.add(String(row.id)))
          }
        } catch (exc) {
          if (requestSeq.current === seq) setError('播报读取失败：' + (exc?.message || exc))
        } finally {
          if (requestSeq.current === seq) {
            setLoading(false)
            setLoaded(true)
          }
        }
      }, [fetchPage, page, size, order, kind, q])

      useActivePoll(active, 0, load, streamKey + '|' + page)

      const probe = React.useCallback(async () => {
        try {
          const data = await fetchPage(1, size, 'desc', kind, q)
          const known = seen.current
          const ids = data.rows.map((row) => String(row.id))
          if (known.size === 0) {
            ids.forEach((id) => known.add(id))
            setPending(0)
            return
          }
          const unseen = ids.filter((id) => !known.has(id))
          setPending(unseen.length)
        } catch {
          // A failed poll keeps the last values (spec §4.3).
        }
      }, [fetchPage, size, kind, q])

      React.useEffect(() => {
        if (!active || !auto) return undefined
        const live = order === 'desc' && page === 1
        const timer = setInterval(() => { void (live ? load() : probe()) }, 8000)
        return () => clearInterval(timer)
      }, [active, auto, order, page, load, probe])

      const pageCount = Math.max(1, Math.ceil(total / size))
      React.useEffect(() => {
        if (page > pageCount) setPage(pageCount)
      }, [page, pageCount])

      const toggleExpanded = (id) => {
        setExpanded((current) => {
          const next = new Set(current)
          if (next.has(id)) next.delete(id)
          else next.add(id)
          return next
        })
      }

      const changeKind = (value) => {
        resetStream()
        setKind(value)
        setPage(1)
      }

      const changeOrder = (value) => {
        resetStream()
        setOrder(value)
        setPage(1)
      }

      const changeSize = (value) => {
        resetStream()
        setSize(value)
        setPage(1)
      }

      const backToLive = () => {
        setOrder('desc')
        setPage(1)
        setAuto(true)
        setPending(0)
      }

      const groups = groupRowsByDay(rows)
      const filtered = kind !== '' || q !== ''
      const kindChipStyle = (value) => {
        const activeKind = kind === value
        const meta = BROADCAST_TYPES[value] ?? BROADCAST_TYPES.fact
        const palette = TONES[meta.tone] ?? TONES.neutral
        return {
          height: '24px',
          padding: '0 9px',
          borderRadius: '999px',
          border: '1px solid ' + (activeKind ? palette.border : line),
          background: activeKind ? palette.bg : 'transparent',
          color: activeKind ? palette.text : muted,
          fontSize: '11px',
          fontWeight: activeKind ? 600 : 400,
          cursor: 'pointer',
          whiteSpace: 'nowrap',
          flexShrink: 0,
        }
      }

      return h('div', {
        style: {
          flex: 1,
          minHeight: 0,
          display: 'flex',
          flexDirection: 'column',
          padding: '12px 16px 14px',
          gap: '8px',
          boxSizing: 'border-box',
        },
      },
      h('div', { style: { display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap', flexShrink: 0 } },
        h(TextInput, {
          value: search,
          placeholder: '搜索内容 / 来源 / 节点 id',
          ariaLabel: '搜索播报内容',
          onChange: setSearch,
          style: { width: 'min(260px, 40vw)' },
        }),
        BROADCAST_KIND_FILTERS.map((item) => h('button', {
          key: item.value,
          type: 'button',
          'aria-pressed': kind === item.value,
          title: '只看「' + item.label + '」节点',
          onClick: () => changeKind(kind === item.value ? '' : item.value),
          style: kindChipStyle(item.value),
        }, item.label)),
        filtered
          ? h(ActionButton, {
            title: '清除类型与搜索筛选',
            onClick: () => {
              resetStream()
              setKind('')
              setSearch('')
              setQ('')
              setPage(1)
            },
          }, '清除')
          : null,
        h('span', { style: { marginLeft: 'auto', display: 'inline-flex', alignItems: 'center', gap: '6px' } },
          h(ActionButton, {
            title: order === 'desc' ? '切换到最早在前' : '切换到最新在前',
            onClick: () => changeOrder(order === 'desc' ? 'asc' : 'desc'),
          }, order === 'desc' ? '最新在前' : '最早在前'),
          h(ActionButton, {
            title: auto ? '暂停自动刷新' : '恢复自动刷新（仅第一页最新）',
            onClick: () => {
              const next = !auto
              setAuto(next)
              // Resuming the live position should not wait one 8s tick.
              if (next) void load()
            },
          }, auto ? '自动刷新' : '已暂停'),
          h(ActionButton, { onClick: () => { void load() }, disabled: loading }, loading ? '读取中…' : '刷新'))),
      pending > 0
        ? h('button', {
          type: 'button',
          onClick: backToLive,
          style: {
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            gap: '6px',
            width: '100%',
            padding: '5px 10px',
            borderRadius: '7px',
            border: '1px solid ' + accent,
            background: 'rgba(77,141,255,0.1)',
            color: accent,
            fontSize: '11.5px',
            fontWeight: 600,
            cursor: 'pointer',
            flexShrink: 0,
          },
        }, '↑ ' + pending + ' 条新播报 · 回到最新')
        : null,
      h('div', {
        style: {
          flex: 1,
          minHeight: 0,
          overflow: 'auto',
          border: '1px solid ' + line,
          borderRadius: '8px',
          padding: '8px 12px 10px',
          boxSizing: 'border-box',
        },
      },
      error ? h('div', { style: { marginBottom: '6px' } }, h(InlineNotice, { tone: 'error' }, error)) : null,
      !loaded && loading
        ? h('div', { style: { color: muted, padding: '10px 2px' } }, '读取播报…')
        : null,
      loaded && rows.length === 0 && !error
        ? h(EmptyState, {
          title: filtered ? '没有符合条件的播报' : '这个任务还没有产生探索节点',
          hint: filtered
            ? '调整搜索或类型筛选，或点「清除」查看全部节点。'
            : 'planner / worker 写入节点后，这里会按日期产生时间轴。',
        })
        : null,
      groups.map((group) => h('div', { key: group.key },
        h('div', {
          style: {
            display: 'flex',
            alignItems: 'center',
            gap: '8px',
            padding: '8px 0 3px 104px',
            color: muted,
            fontSize: '10.5px',
            fontWeight: 600,
          },
        },
        h('span', null, group.label),
        h('span', {
          style: { flex: 1, height: '1px', background: line },
        })),
        group.rows.map((node) => h(BroadcastRow, {
          key: node.id,
          node,
          edges,
          refs,
          assets,
          fresh: freshIds.has(String(node.id)),
          expanded: expanded.has(node.id),
          onToggle: () => toggleExpanded(node.id),
        }))))),
      h('div', { style: { flexShrink: 0, display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' } },
        h(Pager, {
          page,
          pageSize: size,
          total,
          disabled: loading,
          onPage: setPage,
          onPageSize: changeSize,
        }),
        h('span', { style: { color: muted, fontSize: '10.5px' } },
          '8s 轮询仅第一页最新；离开后累计未读')))
    }

    // ── 复测 tab ─────────────────────────────────────────────────────────────

    /** Page size of the retest master list (spec §2.5 hard-codes 20). */
    const RETEST_PAGE_SIZE = 20

    /**
     * 复测: master-detail. The left card picks a finding (client paging over the
     * task's findings), the right card shows that finding's retest history and
     * starts a new independent verifier run.
     *
     * At most one active retest per finding is a Host invariant: the button is
     * disabled while one is `pending`/`running`, and a 200 response (the reused
     * row) is reported as such instead of pretending a second run started.
     */
    function RetestsTab(props) {
      const { active, task, onOpenSession, onOpenTab, onOpenFinding } = props
      const taskId = task.id
      const [findings, setFindings] = React.useState([])
      const [findingsError, setFindingsError] = React.useState('')
      const [findingsLoaded, setFindingsLoaded] = React.useState(false)
      const [selectedId, setSelectedId] = React.useState('')
      const [page, setPage] = React.useState(1)
      const [retests, setRetests] = React.useState([])
      const [activeRetests, setActiveRetests] = React.useState([])
      const [retestsError, setRetestsError] = React.useState('')
      const [retestsLoaded, setRetestsLoaded] = React.useState(false)
      const [dialog, setDialog] = React.useState(null)
      const [notice, setNotice] = React.useState(null)

      const loadFindings = React.useCallback(async () => {
        try {
          const payload = await requestJson(API + '/findings?taskId=' + encodeURIComponent(taskId))
          setFindings(sortNewest(listOf(payload, 'findings'), 'createdAt'))
          setFindingsError('')
        } catch (exc) {
          setFindingsError('漏洞列表读取失败：' + (exc?.message || exc))
        } finally {
          setFindingsLoaded(true)
        }
      }, [taskId])

      const reloadFindings = useActivePoll(active, 5000, loadFindings, taskId)

      const pageCount = Math.max(1, Math.ceil(findings.length / RETEST_PAGE_SIZE))
      const currentPage = Math.min(page, pageCount)
      React.useEffect(() => {
        if (page > pageCount) setPage(pageCount)
      }, [page, pageCount])
      React.useEffect(() => {
        setPage(1)
      }, [taskId])

      const pageFindings = findings.slice((currentPage - 1) * RETEST_PAGE_SIZE, currentPage * RETEST_PAGE_SIZE)
      const selected = findings.find((item) => item.id === selectedId) ?? findings[0] ?? null
      const selectedFindingId = selected?.id ?? ''

      React.useEffect(() => {
        if (findings.length === 0) {
          setSelectedId('')
          return
        }
        if (!findings.some((item) => item.id === selectedId)) setSelectedId(findings[0].id)
      }, [findings, selectedId])

      // Switching the selected finding must never show the previous finding's
      // rows: clear the panel first, then let the keyed poll load the new id.
      const requestedRetestId = React.useRef('')
      const findingsPaneRef = React.useRef(null)
      const historyPaneRef = React.useRef(null)
      useIndependentWheel(findingsPaneRef)
      useIndependentWheel(historyPaneRef)
      React.useEffect(() => {
        requestedRetestId.current = selectedFindingId
        setRetests([])
        setActiveRetests([])
        setRetestsError('')
        setRetestsLoaded(false)
      }, [selectedFindingId])

      const loadRetests = React.useCallback(async () => {
        if (!selectedFindingId) {
          setRetests([])
          setActiveRetests([])
          setRetestsLoaded(true)
          return
        }
        const targetId = selectedFindingId
        // The history and the task's active rows are independent reads: one
        // failed route degrades only its own section.
        const results = await Promise.allSettled([
          requestJson(API + '/retests?findingId=' + encodeURIComponent(targetId)),
          requestJson(API + '/retests/active?taskId=' + encodeURIComponent(taskId)),
        ])
        // A response for a finding the user already left is dropped instead of
        // overwriting the new selection's (still empty) panel.
        if (requestedRetestId.current !== targetId) return
        if (results[0].status === 'fulfilled') {
          setRetests(sortNewest(listOf(results[0].value, 'retests'), 'createdAt'))
          setRetestsError('')
        } else {
          // Keep the panel empty on failure: the previous finding's history is
          // not evidence for this one.
          setRetests([])
          setRetestsError('复测记录读取失败：' + (results[0].reason?.message || results[0].reason))
        }
        setActiveRetests(results[1].status === 'fulfilled'
          ? listOf(results[1].value, 'retests').filter((row) => row.findingId === targetId)
          : [])
        setRetestsLoaded(true)
      }, [selectedFindingId, taskId])

      const reloadRetests = useActivePoll(active, 3000, loadRetests, selectedFindingId)

      // Belt and braces: even if a stale array ever survives, only this
      // finding's rows (or rows without an owning finding id) are rendered.
      const selectedRetests = retests.filter(
        (row) => row?.findingId === undefined || row?.findingId === null || row.findingId === selectedFindingId,
      )

      const activeRetest = activeRetests.find((row) => row.findingId === selectedFindingId)
        ?? selectedRetests.find((row) => row.status === 'pending' || row.status === 'running')
        ?? null

      const openDialog = () => {
        if (!selected) return
        if (activeRetest) {
          setNotice({
            tone: 'error',
            text: '该漏洞已有进行中的复测' + (activeRetest.sessionRef ? '，可点击「复测中」查看会话' : ''),
          })
          return
        }
        setDialog({ value: '', error: '', busy: false })
      }

      const startRetest = async () => {
        if (!selected || !dialog) return
        setDialog((current) => (current ? { ...current, busy: true, error: '' } : current))
        try {
          // The route accepts only findingId and notes; taskId is derived from
          // the finding, so it is deliberately not sent.
          const payload = await postJson(API + '/retests', {
            findingId: selected.id,
            notes: String(dialog.value ?? '').trim(),
          })
          const created = payload?.created !== false
          const retest = payload?.retest ?? null
          setDialog(null)
          setNotice({
            tone: 'ok',
            text: created
              ? '复测已启动' + (retest?.sessionRef ? '，可点击「复测中」查看会话' : '')
              : '该漏洞已有进行中的复测，已复用现有记录'
                + (payload?.notesApplied === false ? '（备注未覆盖）' : ''),
          })
          if (retest) {
            setRetests((current) => [retest, ...current.filter((row) => row.id !== retest.id)])
          }
          void reloadRetests()
          void reloadFindings()
        } catch (exc) {
          if (exc?.status === 409) {
            setDialog(null)
            setNotice({ tone: 'error', text: '该漏洞已有进行中的复测，已刷新列表' })
            void reloadRetests()
            return
          }
          setDialog((current) => (current
            ? { ...current, busy: false, error: '发起复测失败：' + (exc?.message || exc) }
            : current))
        }
      }

      const findingName = (item) => item?.name || item?.summary || item?.id || '未命名漏洞'
      const verdictBadge = (row) => {
        const status = String(row?.status ?? '')
        const verdict = String(row?.verdict ?? '')
        if (status === 'completed' && verdict !== '') {
          const tone = verdict === 'reproduced' ? 'red' : verdict === 'fixed' ? 'green' : 'amber'
          return h(Chip, { tone, title: '复测结论' }, statusLabel('verdict', verdict))
        }
        return h(StatusBadge, { domain: 'retest', value: status || 'pending' })
      }

      const renderRetest = (row) => {
        const evidenceText = String(row.evidence ?? '').trim()
        const summaryText = String(row.summary ?? '').trim()
        const notesText = String(row.notes ?? '').trim()
        const errorText = String(row.error ?? '').trim()
        return h('div', {
          key: row.id,
          style: {
            border: '1px solid ' + line,
            borderRadius: '8px',
            padding: '8px 10px',
            background: raised,
            display: 'flex',
            flexDirection: 'column',
            gap: '4px',
            minWidth: 0,
          },
        },
        h('div', { style: { display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap', minWidth: 0 } },
          verdictBadge(row),
          row.verdict && row.status !== 'completed'
            ? h(Chip, { tone: 'slate', title: '过程状态' }, statusLabel('retest', row.status))
            : null,
          h('span', {
            title: row.id,
            style: {
              fontFamily: MONO_FONT,
              fontSize: '10.5px',
              color: muted,
              overflow: 'hidden',
              textOverflow: 'ellipsis',
              whiteSpace: 'nowrap',
            },
          }, '#' + shortId(row.id, 14)),
          h(RelativeTime, { value: row.createdAt }),
          h('span', { style: { marginLeft: 'auto' } },
            row.sessionRef
              ? h(ActionButton, {
                title: '在会话 tab 打开该复测的 verifier 会话',
                onClick: () => onOpenSession?.(row.sessionRef),
              }, '查看会话')
              : h('span', { style: { color: muted, fontSize: '10.5px' } }, '会话未关联'))),
        summaryText ? h('div', { style: { wordBreak: 'break-word', lineHeight: '1.6' } }, summaryText) : null,
        errorText
          ? h('div', {
            style: {
              border: '1px solid rgba(239,68,68,0.4)',
              background: 'rgba(239,68,68,0.08)',
              borderRadius: '6px',
              padding: '5px 8px',
              color: '#dc2626',
              fontSize: '11px',
              wordBreak: 'break-word',
            },
          }, errorText)
          : null,
        notesText
          ? h('div', { style: { color: muted, fontSize: '11px', wordBreak: 'break-word' } }, '补充说明：' + notesText)
          : null,
        evidenceText
          ? h('details', { style: { marginTop: '2px' } },
            h('summary', {
              style: { cursor: 'pointer', color: accent, fontSize: '11px', userSelect: 'none' },
            }, '复测证据'),
            h('pre', {
              style: {
                margin: '4px 0 0',
                whiteSpace: 'pre-wrap',
                wordBreak: 'break-word',
                fontFamily: MONO_FONT,
                fontSize: '11px',
                lineHeight: '1.55',
                maxHeight: '260px',
                overflow: 'auto',
                background: surface,
                border: '1px solid ' + line,
                borderRadius: '6px',
                padding: '7px 8px',
              },
            }, evidenceText))
          : null,
        h('div', { style: { color: muted, fontSize: '10px', display: 'flex', gap: '10px', flexWrap: 'wrap' } },
          h('span', null, '创建 ' + formatTime(row.createdAt)),
          row.startedAt ? h('span', null, '开始 ' + formatTime(row.startedAt)) : null,
          row.finishedAt ? h('span', null, '完成 ' + formatTime(row.finishedAt)) : null))
      }

      const carrier = selected
        ? h('div', {
          style: {
            border: '1px solid ' + line,
            borderRadius: '8px',
            padding: '9px 11px',
            display: 'flex',
            flexDirection: 'column',
            gap: '4px',
            minWidth: 0,
          },
        },
        h('div', { style: { display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap', minWidth: 0 } },
          h('span', {
            style: {
              fontWeight: 600,
              fontSize: '13px',
              minWidth: 0,
              overflow: 'hidden',
              textOverflow: 'ellipsis',
              whiteSpace: 'nowrap',
            },
          }, findingName(selected)),
          h(StatusBadge, { domain: 'severity', value: selected.severity ?? 'info' }),
          h(StatusBadge, { domain: 'finding', value: selected.status ?? 'pending' }),
          h('span', { style: { marginLeft: 'auto' } },
            h(ActionButton, {
              title: '切到「发现」tab 并选中该记录',
              onClick: () => {
                // Selecting the finding is the point of the link; opening the tab
                // without it would leave the user hunting the list again.
                if (typeof onOpenFinding === 'function') onOpenFinding(selected.id)
                else onOpenTab?.('findings')
              },
            }, '漏洞详情 ↗'))),
        h('div', {
          title: selected.summary || '',
          style: {
            color: muted,
            fontSize: '11px',
            lineHeight: '1.5',
            display: '-webkit-box',
            WebkitLineClamp: 3,
            WebkitBoxOrient: 'vertical',
            overflow: 'hidden',
            wordBreak: 'break-word',
          },
        }, selected.summary || '（无摘要）'),
        h('div', { style: { color: muted, fontSize: '10px', fontFamily: MONO_FONT, wordBreak: 'break-all' } },
          selected.id))
        : null

      const historyPanel = selected
        ? h('div', {
          style: {
            flex: 1,
            minHeight: 0,
            display: 'flex',
            flexDirection: 'column',
            border: '1px solid ' + line,
            borderRadius: '8px',
            overflow: 'hidden',
          },
        },
        h('div', {
          style: {
            flexShrink: 0,
            display: 'flex',
            alignItems: 'center',
            gap: '8px',
            flexWrap: 'wrap',
            padding: '7px 10px',
            borderBottom: '1px solid ' + line,
            background: raised,
          },
        },
        h('span', { style: { fontWeight: 600, fontSize: '12px' } }, '漏洞复测'),
        h('span', { style: { color: muted, fontSize: '10.5px' } },
          '在独立会话中验证当前状态，保留每次复测的结论与证据。'),
        h('span', { style: { marginLeft: 'auto', display: 'inline-flex', gap: '6px' } },
          activeRetest
            ? h(ActionButton, {
              tone: 'primary',
              title: '查看正在进行的复测会话',
              onClick: () => {
                if (activeRetest.sessionRef) onOpenSession?.(activeRetest.sessionRef)
                else setNotice({ tone: 'error', text: '该复测还没有关联会话' })
              },
            }, '复测中')
            : h(ActionButton, {
              tone: 'primary',
              onClick: openDialog,
              title: '为当前漏洞发起一次独立复测',
            }, '发起复测'),
          h(ActionButton, {
            onClick: () => { void reloadRetests() },
            disabled: retestsLoaded === false,
          }, '刷新'))),
        h('div', {
          ref: historyPaneRef,
          ...SCROLL_PANE_PROPS,
          style: {
            flex: 1,
            minHeight: 0,
            overflow: 'auto',
            padding: '8px 10px',
            display: 'flex',
            flexDirection: 'column',
            gap: '6px',
          },
        },
        notice ? h(InlineNotice, { tone: notice.tone }, notice.text) : null,
        retestsError ? h(InlineNotice, { tone: 'error' }, retestsError) : null,
        !retestsLoaded && !retestsError
          ? h('div', { style: { color: muted, padding: '6px 0' } }, '读取复测记录…')
          : null,
        retestsLoaded && selectedRetests.length === 0 && !retestsError
          ? h(EmptyState, {
            title: '暂无复测记录',
            hint: '修复部署完成后，可发起复测并比较新旧证据。',
            action: activeRetest
              ? null
              : h(ActionButton, { onClick: openDialog }, '发起复测'),
          })
          : null,
        selectedRetests.map(renderRetest)))
        : h(EmptyState, {
          title: '选择左侧一个漏洞',
          hint: '本任务发现漏洞后，可在这里查看复测记录或发起新的复测。',
        })

      return h('div', {
        style: {
          flex: '1 1 auto',
          height: '100%',
          minHeight: '420px',
          minWidth: 0,
          overflow: 'hidden',
          display: 'flex',
          flexDirection: 'column',
          padding: '12px 16px 14px',
          gap: '8px',
          boxSizing: 'border-box',
        },
      },
      findingsError ? h(InlineNotice, { tone: 'error' }, findingsError) : null,
      h('div', {
        style: { flex: 1, minHeight: 0, display: 'flex', gap: '10px', alignItems: 'stretch', minWidth: 0 },
      },
      // Left: finding picker, paged client-side.
      h('div', {
        style: {
          flex: '0 0 clamp(15rem, 26%, 22rem)',
          minWidth: 0,
          minHeight: 0,
          display: 'flex',
          flexDirection: 'column',
          border: '1px solid ' + line,
          borderRadius: '8px',
          overflow: 'hidden',
        },
      },
      h('div', {
        style: {
          flexShrink: 0,
          padding: '7px 10px',
          borderBottom: '1px solid ' + line,
          background: raised,
        },
      },
      h('div', { style: { fontWeight: 600, fontSize: '12px' } }, '选择漏洞 · ' + findings.length),
      h('div', { style: { color: muted, fontSize: '10.5px' } },
        '查看本任务漏洞的复测记录，或发起新的复测。')),
      h('div', {
        ref: findingsPaneRef,
        ...SCROLL_PANE_PROPS,
        style: {
          flex: 1,
          minHeight: 0,
          overflow: 'auto',
          padding: '6px',
          display: 'flex',
          flexDirection: 'column',
          gap: '4px',
        },
      },
      !findingsLoaded && !findingsError
        ? h('div', { style: { color: muted, padding: '6px 6px' } }, '读取漏洞列表…')
        : null,
      findingsLoaded && findings.length === 0 && !findingsError
        ? h(EmptyState, {
          title: '暂无可复测漏洞',
          hint: '本任务发现漏洞后，可在这里手动发起复测。',
        })
        : null,
      pageFindings.map((item) => {
        const isSelected = selected?.id === item.id
        const name = findingName(item)
        return h('button', {
          key: item.id,
          type: 'button',
          'aria-pressed': isSelected,
          'aria-label': '选择漏洞：' + name,
          title: name,
          onClick: () => {
            setSelectedId(item.id)
            setNotice(null)
          },
          style: {
            display: 'flex',
            flexDirection: 'column',
            alignItems: 'flex-start',
            gap: '4px',
            width: '100%',
            padding: '7px 8px',
            borderRadius: '7px',
            cursor: 'pointer',
            textAlign: 'left',
            border: '1px solid ' + (isSelected ? accent : 'transparent'),
            background: isSelected ? raised : 'transparent',
            color: ink,
            fontSize: '11.5px',
            boxSizing: 'border-box',
            minWidth: 0,
          },
        },
        h('span', {
          style: {
            lineHeight: '1.45',
            display: '-webkit-box',
            WebkitLineClamp: 2,
            WebkitBoxOrient: 'vertical',
            overflow: 'hidden',
            wordBreak: 'break-word',
            fontWeight: isSelected ? 600 : 400,
          },
        }, name),
        h('div', { style: { display: 'flex', alignItems: 'center', gap: '5px', flexWrap: 'wrap' } },
          h(StatusBadge, { domain: 'severity', value: item.severity ?? 'info' }),
          h(StatusBadge, { domain: 'finding', value: item.status ?? 'pending' })))
      })),
      h('div', {
        style: {
          flexShrink: 0,
          display: 'flex',
          alignItems: 'center',
          gap: '8px',
          padding: '6px 10px',
          borderTop: '1px solid ' + line,
          background: raised,
          color: muted,
          fontSize: '10.5px',
        },
      },
      h('span', { style: { fontVariantNumeric: 'tabular-nums' } },
        '第 ' + currentPage + ' / ' + pageCount + ' 页'),
      h('span', { style: { marginLeft: 'auto', display: 'inline-flex', gap: '4px' } },
        h(ActionButton, {
          disabled: currentPage <= 1,
          title: '上一页漏洞',
          onClick: () => setPage(Math.max(1, currentPage - 1)),
        }, '‹'),
        h(ActionButton, {
          disabled: currentPage >= pageCount,
          title: '下一页漏洞',
          onClick: () => setPage(Math.min(pageCount, currentPage + 1)),
        }, '›')))),
      // Right: finding header + retest history.
      h('div', {
        style: {
          flex: 1,
          minWidth: 0,
          minHeight: 0,
          display: 'flex',
          flexDirection: 'column',
          gap: '8px',
        },
      },
      carrier,
      historyPanel)),
      h(ReasonDialog, {
        open: Boolean(dialog),
        title: selected ? '复测漏洞：' + findingName(selected) : '',
        description: '该漏洞会在一个独立 verifier 子会话中被重新验证，结论写回本次复测记录。',
        placeholder: '例如：使用原测试账号验证原接口；修复版本为 v2。',
        hint: '可补充修复版本、测试条件或本次限制（可选，最多 4000 字）。',
        maxLength: 4000,
        value: dialog?.value ?? '',
        error: dialog?.error ?? '',
        busy: dialog?.busy === true,
        confirmLabel: '开始复测',
        busyLabel: '正在创建…',
        onChange: (value) => setDialog((current) => (current ? { ...current, value } : current)),
        onCancel: () => setDialog(null),
        onConfirm: () => { void startRetest() },
      }))
    }

    // ── 拦截审批 tab ─────────────────────────────────────────────────────────

    /** Approval-status filter order from the shared vocabulary. */
    const APPROVAL_STATUS_OPTIONS = Object.freeze(Object.keys(CLIENT_STATUS.approval))

    /** Chinese label of one approval decision source. */
    function decisionSourceLabel(value) {
      if (value === 'human') return '人工'
      if (value === 'rule') return '规则'
      if (value === 'model') return '模型'
      return '来源未知'
    }

    /**
     * 拦截审批: the task's approval records as an expandable table.
     *
     * Rows are decided in place (允许 / 拒绝 + optional note); the expanded row
     * joins the guarded finding's evidence lazily, so opening one record costs
     * one read. The tab reports the pending count to the parent so the tab-bar
     * badge stays in sync after every load and decision.
     */
    function ApprovalsTab(props) {
      const { active, task, onPendingChange } = props
      const taskId = task.id
      const [rows, setRows] = React.useState([])
      const [total, setTotal] = React.useState(0)
      const [pendingCount, setPendingCount] = React.useState(null)
      const [status, setStatus] = React.useState('')
      const [page, setPage] = React.useState(1)
      const [pageSize, setPageSize] = React.useState(20)
      const [loaded, setLoaded] = React.useState(false)
      const [error, setError] = React.useState('')
      const [expandedId, setExpandedId] = React.useState('')
      const [notes, setNotes] = React.useState({})
      const [busyId, setBusyId] = React.useState('')
      const [notice, setNotice] = React.useState(null)
      const [findings, setFindings] = React.useState({})

      // `/api/approvals` is paged server-side: it answers
      // `{approvals: <current page>, total, page, size}` (size defaults to 20 and
      // is capped at 200). The tab therefore sends `page/size/status` and pages
      // with the server's `total` instead of slicing a locally accumulated list.
      const load = React.useCallback(async () => {
        const params = new URLSearchParams({
          taskId,
          page: String(page),
          size: String(pageSize),
        })
        if (status) params.set('status', status)
        try {
          const payload = await requestJson(API + '/approvals?' + params.toString())
          const nextRows = sortNewest(listOf(payload, 'approvals'), 'createdAt')
          const nextTotal = Number.isFinite(payload?.total) ? Number(payload.total) : nextRows.length
          setRows(nextRows)
          setTotal(nextTotal)
          // A delete/decision can shrink the list under the current page; fold
          // back to the last real page and let the page-keyed poll refetch.
          const pageCount = Math.max(1, Math.ceil(nextTotal / pageSize))
          if (page > pageCount) {
            setPage(pageCount)
            return
          }
          // The badge is task-wide, so it reads the pending total from its own
          // `status=pending&size=1` page rather than counting the rows of the
          // current (possibly filtered/other) page.
          let count
          if (status === 'pending') {
            count = nextTotal
          } else {
            const pendingPayload = await requestJson(
              API + '/approvals?taskId=' + encodeURIComponent(taskId) + '&status=pending&size=1',
            )
            count = Number.isFinite(pendingPayload?.total)
              ? Number(pendingPayload.total)
              : listOf(pendingPayload, 'approvals').filter((row) => row.status === 'pending').length
          }
          setPendingCount(count)
          onPendingChange?.(count)
          setError('')
        } catch (exc) {
          setError('审批记录读取失败：' + (exc?.message || exc))
        } finally {
          setLoaded(true)
        }
      }, [taskId, status, page, pageSize, onPendingChange])

      const reload = useActivePoll(active, 5000, load, taskId + '|' + status + '|' + page + '|' + pageSize)

      React.useEffect(() => {
        setPage(1)
        setExpandedId('')
      }, [status, taskId])

      // The server already returns exactly one page: no client-side slicing.
      const pageRows = rows

      const loadFinding = React.useCallback(async (findingId) => {
        if (!findingId) return
        setFindings((current) => ({ ...current, [findingId]: { loading: true } }))
        try {
          const payload = await requestJson(API + '/findings?id=' + encodeURIComponent(findingId))
          setFindings((current) => ({
            ...current,
            [findingId]: { loading: false, finding: payload?.finding ?? null },
          }))
        } catch (exc) {
          setFindings((current) => ({
            ...current,
            [findingId]: { loading: false, error: exc?.message || String(exc) },
          }))
        }
      }, [])

      const toggleRow = (row) => {
        const next = expandedId === row.id ? '' : row.id
        setExpandedId(next)
        const cached = findings[row.findingId]
        if (next && (!cached || cached.error)) void loadFinding(row.findingId)
      }

      const decide = async (row, decision) => {
        if (busyId !== '') return
        setBusyId(row.id)
        setNotice(null)
        try {
          const note = String(notes[row.id] ?? '').trim()
          // The route accepts only id/decision/note; anything else is a 400.
          await postJson(API + '/approvals/decide', note !== ''
            ? { id: row.id, decision, note }
            : { id: row.id, decision })
          setNotice({
            tone: 'ok',
            text: decision === 'allowed'
              ? '已允许：finding 将置为「已确认」'
              : '已拒绝：finding 将置为「误报」',
          })
          setFindings((current) => {
            const next = { ...current }
            delete next[row.findingId]
            return next
          })
          // The decided record is still expanded: re-read its finding so the
          // evidence panel shows the status the decision just wrote back.
          if (expandedId === row.id) void loadFinding(row.findingId)
          await load()
        } catch (exc) {
          setNotice({
            tone: 'error',
            text: exc?.status === 409
              ? '该审批已被处理：' + (exc?.message || exc)
              : '审批失败：' + (exc?.message || exc),
          })
          if (exc?.status === 409) await load()
        } finally {
          setBusyId('')
        }
      }

      const findingEvidence = (row) => {
        const entry = findings[row.findingId]
        if (!entry) return h('div', { style: { color: muted, fontSize: '11px' } }, '展开时读取 finding 证据…')
        if (entry.loading) return h('div', { style: { color: muted, fontSize: '11px' } }, '读取 finding 证据…')
        if (entry.error) {
          return h('div', { style: { color: '#dc2626', fontSize: '11px', wordBreak: 'break-word' } },
            '证据读取失败：' + entry.error)
        }
        const finding = entry.finding
        if (!finding) return h('div', { style: { color: muted, fontSize: '11px' } }, '该 finding 已不在当前任务中。')
        return h('div', { style: { display: 'flex', flexDirection: 'column', gap: '5px', minWidth: 0 } },
          h('div', { style: { display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' } },
            h(StatusBadge, { domain: 'severity', value: finding.severity ?? 'info' }),
            h(StatusBadge, { domain: 'finding', value: finding.status ?? 'pending' }),
            h('span', { style: { fontWeight: 600, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } },
              finding.name || finding.id)),
          h('div', { style: { color: muted, fontSize: '10.5px' } }, '摘要'),
          h('div', { style: { whiteSpace: 'pre-wrap', wordBreak: 'break-word', fontSize: '11.5px', lineHeight: '1.55' } },
            finding.summary || '（无摘要）'),
          h('div', { style: { color: muted, fontSize: '10.5px' } }, '证据 / PoC'),
          h('pre', {
            style: {
              margin: 0,
              whiteSpace: 'pre-wrap',
              wordBreak: 'break-word',
              fontFamily: MONO_FONT,
              fontSize: '11px',
              lineHeight: '1.55',
              maxHeight: '240px',
              overflow: 'auto',
              background: surface,
              border: '1px solid ' + line,
              borderRadius: '6px',
              padding: '7px 8px',
            },
          }, String(finding.evidence ?? '').trim() || '（未记录证据）'))
      }

      const columns = [
        { key: 'expand', label: '', width: '26px' },
        { key: 'status', label: '状态', width: '92px' },
        { key: 'finding', label: 'finding', width: 'auto' },
        { key: 'severity', label: '严重度', width: '78px' },
        { key: 'source', label: '来源', width: '128px' },
        { key: 'reason', label: '理由', width: '18%' },
        { key: 'decisionSource', label: '决策来源', width: '82px' },
        { key: 'executionStatus', label: '执行状态', width: '104px' },
        { key: 'createdAt', label: '时间', width: '104px' },
      ]

      const cell = (row, column, index) => {
        if (column.key === 'expand') {
          return h('span', { style: { color: muted, fontSize: '11px' } }, expandedId === row.id ? '▾' : '▸')
        }
        if (column.key === 'status') return h(StatusBadge, { domain: 'approval', value: row.status })
        if (column.key === 'finding') {
          return h('div', { style: { display: 'flex', flexDirection: 'column', gap: '1px', minWidth: 0 } },
            h('span', {
              title: row.findingName || row.findingId,
              style: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
            }, row.findingName || row.findingId || EM_DASH),
            h('span', {
              style: {
                fontFamily: MONO_FONT,
                fontSize: '10px',
                color: muted,
                overflow: 'hidden',
                textOverflow: 'ellipsis',
                whiteSpace: 'nowrap',
              },
            }, String(row.findingId ?? '')))
        }
        if (column.key === 'severity') {
          return h(StatusBadge, {
            domain: 'severity',
            value: row.findingSeverity || row.severity || 'info',
          })
        }
        if (column.key === 'source') {
          return row.taskId
            ? h('span', {
              title: row.taskId,
              style: {
                fontFamily: MONO_FONT,
                fontSize: '10.5px',
                color: muted,
                display: 'block',
                overflow: 'hidden',
                textOverflow: 'ellipsis',
                whiteSpace: 'nowrap',
              },
            }, '任务 ' + shortId(row.taskId, 10))
            : h('span', { style: { color: muted } }, EM_DASH)
        }
        if (column.key === 'reason') {
          return h('span', {
            title: row.reason || '未记录理由',
            style: {
              display: 'block',
              overflow: 'hidden',
              textOverflow: 'ellipsis',
              whiteSpace: 'nowrap',
              color: row.reason ? ink : muted,
            },
          }, row.reason || '未记录理由')
        }
        if (column.key === 'decisionSource') {
          return h(Chip, {
            tone: row.decisionSource === 'human' ? 'blue' : row.decisionSource ? 'violet' : 'slate',
            title: String(row.decisionSource ?? ''),
          }, decisionSourceLabel(row.decisionSource))
        }
        if (column.key === 'executionStatus') {
          return h(StatusBadge, { domain: 'execution', value: row.executionStatus || 'not_started' })
        }
        if (column.key === 'createdAt') return h(RelativeTime, { value: row.createdAt })
        return h('span', { title: row[column.key] }, formatCell(row[column.key]))
      }

      const detail = (row) => h('tr', { key: row.id + ':detail' },
        h('td', {
          colSpan: columns.length,
          style: { padding: '0 10px 10px', background: raised, borderTop: '1px dashed ' + line },
        },
        h('div', {
          style: {
            display: 'grid',
            gridTemplateColumns: 'repeat(auto-fit, minmax(280px, 1fr))',
            gap: '12px',
            padding: '10px 2px 2px',
          },
        },
        // Left: the approval record itself.
        h('div', { style: { display: 'flex', flexDirection: 'column', gap: '4px', minWidth: 0 } },
          h('div', { style: { fontWeight: 600, fontSize: '11.5px' } }, '审批记录'),
          kvRow('审批 ID', h('span', { style: { fontFamily: MONO_FONT, fontSize: '10.5px', wordBreak: 'break-all' } }, row.id)),
          kvRow('状态', h(StatusBadge, { domain: 'approval', value: row.status })),
          kvRow('决策来源', h(Chip, { tone: row.decisionSource === 'human' ? 'blue' : 'violet' },
            decisionSourceLabel(row.decisionSource))),
          kvRow('执行状态', h(StatusBadge, { domain: 'execution', value: row.executionStatus || 'not_started' })),
          kvRow('来源', row.taskId ? '任务 ' + row.taskId : EM_DASH),
          kvRow('申请时间', formatTime(row.createdAt)),
          kvRow('决定时间', row.decidedAt ? formatTime(row.decidedAt) : EM_DASH),
          h('div', { style: { color: muted, fontSize: '10.5px', marginTop: '4px' } }, '审批理由 / 备注'),
          h('div', {
            style: {
              whiteSpace: 'pre-wrap',
              wordBreak: 'break-word',
              fontSize: '11.5px',
              background: surface,
              border: '1px solid ' + line,
              borderRadius: '6px',
              padding: '6px 8px',
            },
          }, row.reason || '未记录审批理由'),
          h('div', { style: { color: muted, fontSize: '10px', marginTop: '2px' } },
            '允许会把 finding 置为「已确认」，拒绝置为「误报」；执行状态由 Host 在写入后回填。')),
        // Right: the guarded finding's evidence.
        h('div', { style: { display: 'flex', flexDirection: 'column', gap: '4px', minWidth: 0 } },
          h('div', { style: { fontWeight: 600, fontSize: '11.5px' } }, 'finding 证据'),
          findingEvidence(row))),
        // Actions: only a pending record may be decided.
        h('div', { style: { display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap', marginTop: '10px' } },
          row.status === 'pending'
            ? h(React.Fragment, null,
              h(TextInput, {
                value: notes[row.id] ?? '',
                placeholder: '备注（可选，写入审批理由）· Ctrl/Cmd+Enter 允许',
                ariaLabel: '审批备注',
                onChange: (value) => setNotes((current) => ({ ...current, [row.id]: value })),
                onKeyDown: (event) => {
                  // A bare Enter never decides anything. The note is free text,
                  // and approving is a destructive, audit-relevant action that
                  // must stay an explicit click (the 允许 button) or an explicit
                  // Ctrl/Cmd+Enter — never an accidental newline keypress.
                  if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) {
                    event.preventDefault()
                    void decide(row, 'allowed')
                  }
                },
                style: { flex: 1, minWidth: '180px' },
              }),
              h(ActionButton, {
                tone: 'primary',
                disabled: busyId !== '',
                onClick: () => { void decide(row, 'allowed') },
              }, busyId === row.id ? '处理中…' : '允许'),
              h(ActionButton, {
                tone: 'danger',
                disabled: busyId !== '',
                onClick: () => { void decide(row, 'denied') },
              }, '拒绝'),
              h('span', { style: { flexBasis: '100%', color: muted, fontSize: '10px' } },
                '回车不会放行：只有点「允许」或按 Ctrl/Cmd+Enter 才会批准；'
                + '高危 / 严重 finding 建议显式点按钮后再核对备注。'))
            : h('span', { style: { color: muted, fontSize: '10.5px' } },
              '该审批已结束（' + statusLabel('approval', row.status) + '），不可再次决定。'))))

      return h('div', {
        style: {
          flex: 1,
          minHeight: 0,
          display: 'flex',
          flexDirection: 'column',
          padding: '12px 16px 14px',
          gap: '8px',
          boxSizing: 'border-box',
        },
      },
      h('div', { style: { display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap', flexShrink: 0 } },
        h('span', { style: { fontWeight: 600, fontSize: '13px' } }, '拦截审批'),
        pendingCount === null
          ? null
          : h(Chip, {
            tone: pendingCount > 0 ? 'amber' : 'slate',
            title: '任务级待审批数量（每 5s 轮询）',
          }, (pendingCount > 99 ? '99+' : String(pendingCount)) + ' 待审批'),
        h(SelectInput, {
          value: status,
          ariaLabel: '按审批状态筛选',
          options: [
            { value: '', label: '全部状态' },
            ...APPROVAL_STATUS_OPTIONS.map((value) => ({ value, label: statusLabel('approval', value) })),
          ],
          onChange: setStatus,
          style: { width: '130px' },
        }),
        status !== ''
          ? h(ActionButton, {
            title: '清除状态筛选',
            onClick: () => setStatus(''),
          }, '清除筛选')
          : null,
        h(ActionButton, { onClick: () => { void reload() }, disabled: loaded === false }, '刷新'),
        h('span', { style: { marginLeft: 'auto', color: muted, fontSize: '10.5px' } },
          '展开记录查看工具请求、裁决与 finding 证据')),
      h('div', { style: { color: muted, fontSize: '10.5px' } },
        '高危 / 严重 finding 从「待处理」进入「已确认」前会生成一条审批；这里允许或拒绝会影响 finding 状态。'),
      notice ? h(InlineNotice, { tone: notice.tone }, notice.text) : null,
      error ? h(InlineNotice, { tone: 'error' }, error) : null,
      !loaded && !error
        ? h('div', { style: { color: muted, padding: '8px 2px' } }, '读取审批记录…')
        : null,
      h('div', {
        style: {
          flex: 1,
          minHeight: 0,
          overflow: 'auto',
          border: '1px solid ' + line,
          borderRadius: '8px',
        },
      },
      h('table', { style: { width: '100%', borderCollapse: 'collapse', fontSize: '12px', tableLayout: 'fixed' } },
        h('thead', null,
          h('tr', null, columns.map((column) => h('th', {
            key: column.key,
            style: {
              position: 'sticky',
              top: 0,
              zIndex: 1,
              textAlign: 'left',
              fontWeight: 600,
              fontSize: '11px',
              color: muted,
              padding: '7px 10px',
              borderBottom: '1px solid ' + line,
              background: surface,
              whiteSpace: 'nowrap',
              width: column.width,
            },
          }, column.label)))),
        h('tbody', null,
          pageRows.length === 0
            ? h('tr', null, h('td', { colSpan: columns.length, style: { padding: '16px 14px' } },
              h(EmptyState, {
                title: status !== '' ? '没有符合筛选条件的审批记录' : '暂无审批记录',
                hint: status !== ''
                  ? '调整审批状态筛选，或点「清除筛选」查看全部记录。'
                  : '高危 finding 进入确认态前会在这里生成审批记录。',
              })))
            : pageRows.map((row) => h(React.Fragment, { key: row.id },
              h('tr', {
                tabIndex: 0,
                'aria-expanded': expandedId === row.id,
                title: '展开 / 收起详情',
                onClick: () => toggleRow(row),
                onKeyDown: (event) => {
                  if (event.key === 'Enter') toggleRow(row)
                },
                style: {
                  borderTop: '1px solid ' + line,
                  cursor: 'pointer',
                  background: expandedId === row.id ? raised : 'transparent',
                },
              }, columns.map((column, index) => h('td', {
                key: column.key,
                style: {
                  padding: '7px 10px',
                  verticalAlign: 'middle',
                  color: ink,
                  overflow: column.key === 'finding' || column.key === 'reason' ? 'hidden' : undefined,
                  whiteSpace: column.key === 'finding' || column.key === 'reason' ? 'normal' : 'nowrap',
                },
              }, cell(row, column, index))),
              expandedId === row.id ? detail(row) : null)))))),


      h('div', {
        style: { flexShrink: 0, display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' },
      },
      h(Pager, {
        page,
        pageSize,
        total,
        disabled: loaded === false,
        onPage: setPage,
        onPageSize: (value) => {
          setPageSize(value)
          setPage(1)
        },
      })))
    }

    /** All ten detail tabs; an id absent here still renders the placeholder. */
    const TAB_VIEWS = {
      sessions: SessionsTab,
      overview: OverviewTab,
      broadcast: BroadcastTab,
      findings: FindingsTab,
      retests: RetestsTab,
      assets: AssetsTab,
      coverage: CoverageTab,
      approvals: ApprovalsTab,
      report: ReportTab,
    }

    /** Uniform placeholder for a tab whose data lands in a later task. */
    function TabPlaceholder(props) {
      const { tab } = props
      return h('div', { style: { flex: 1, minHeight: 0, overflow: 'auto', padding: '20px 16px 28px' } },
        h('div', {
          style: {
            maxWidth: '520px',
            border: `1px dashed ${line}`,
            borderRadius: '10px',
            padding: '18px 20px',
            background: raised,
          },
        },
        h('div', { style: { fontSize: '13px', fontWeight: 600, marginBottom: '6px' } }, tab.label),
        h('div', { style: { color: muted } }, '该维度将在后续任务接入'),
        ))
    }

    /** Main-area view: full-bleed detail header + switchable tab bodies. */
    /**
     * Host contract used by full-height conversation views (the Git plugin
     * rides the same one): `data-conversation-composer-overlay` makes the host
     * give the view the whole conversation height and turn the composer seat
     * into an overlay; our rule then hides the plain composer. Approvals,
     * questions and plan reviews stay visible because they mount inside the
     * same seat under their own markers.
     */
    function ensureComposerOverlayCss() {
      if (typeof document === 'undefined') return
      const styleId = 'dsh-explore-composer-overlay'
      if (document.getElementById(styleId)) return
      const style = document.createElement('style')
      style.id = styleId
      style.textContent = [
        'body[data-dsh-explore-immersive="1"] [data-composer-seat]:not(:has([data-approval-key],[data-question-key],[data-plan-review-key])){display:none}',
        'body[data-dsh-explore-immersive="1"] [data-width-handle]{display:none}',
        '[data-conversation-scroll]:has(.dsh-explore-seat[data-immersive="1"]) > [data-composer-seat]:not(:has([data-approval-key],[data-question-key],[data-plan-review-key])){display:none}',
        '[data-conversation-scroll]:has(.dsh-explore-seat[data-immersive="1"]) ~ [data-width-handle]{display:none}',
      ].join('\n')
      document.head.appendChild(style)
    }

    /**
     * First-run form for a session with no exploration task. Replaces the old
     * "go type /explore start" instruction: target, goals, profile and the
     * budget are ordinary form fields.
     * @param {{sessionId: string, onCreated: Function}} props - session and refresh callback.
     * @returns {object} panel.
     */
    function NewTaskPanel(props) {
      const { sessionId, onCreated } = props
      const [config, setConfig] = React.useState(null)
      const [configError, setConfigError] = React.useState('')
      const [busy, setBusy] = React.useState(false)
      const [error, setError] = React.useState('')
      const [form, setForm] = React.useState({
        target: '',
        description: '',
        goals: '',
        hints: '',
        profile: 'code-audit',
        rounds: 20,
        intents: 50,
        workers: 3,
        wallclockHours: 2,
      })
      const update = (key, value) => setForm((current) => ({ ...current, [key]: value }))
      React.useEffect(() => {
        let alive = true
        requestJson('/dsh-explore/api/task-config?sessionId=' + encodeURIComponent(sessionId))
          .then((payload) => {
            if (!alive) return
            setConfig(payload)
            setForm((current) => ({
              ...current,
              target: current.target || payload?.cwd || '',
              profile: payload?.profiles?.[0]?.id ?? current.profile,
              rounds: payload?.defaults?.rounds ?? current.rounds,
              intents: payload?.defaults?.intents ?? current.intents,
              workers: Math.max(2, payload?.defaults?.workers ?? current.workers),
              wallclockHours: Math.max(1, Math.round((payload?.defaults?.wallclockMs ?? 7200000) / 3600000)),
            }))
          })
          .catch((exc) => { if (alive) setConfigError(String(exc?.message ?? exc)) })
        return () => { alive = false }
      }, [sessionId])

      const submit = async () => {
        if (busy) return
        if (String(form.target).trim() === '') { setError('目标目录不能为空'); return }
        setBusy(true)
        setError('')
        try {
          const payload = await postJson('/dsh-explore/api/tasks/new', {
            sessionId,
            target: form.target,
            description: form.description,
            profile: form.profile,
            goals: form.goals.split(/\r?\n/).map((line) => line.trim()).filter(Boolean),
            hints: form.hints.split(/\r?\n/).map((line) => line.trim()).filter(Boolean),
            rounds: Number(form.rounds),
            intents: Number(form.intents),
            workers: Number(form.workers),
            wallclockMs: Math.max(1, Number(form.wallclockHours)) * 3600000,
          })
          await onCreated?.(payload)
        } catch (exc) {
          setError(exc?.message ?? String(exc))
        } finally {
          setBusy(false)
        }
      }

      const fieldStyle = {
        width: '100%',
        boxSizing: 'border-box',
        border: '1px solid ' + line,
        borderRadius: '7px',
        background: raised,
        color: ink,
        padding: '7px 9px',
        fontSize: '12px',
        lineHeight: 1.5,
      }
      const labelStyle = { display: 'flex', flexDirection: 'column', gap: '4px', fontSize: '11px', color: muted }
      return h('div', {
        style: {
          height: '100%',
          overflow: 'auto',
          display: 'flex',
          alignItems: 'flex-start',
          justifyContent: 'center',
          padding: '28px 20px 40px',
          boxSizing: 'border-box',
        },
      },
      h('div', {
        style: {
          width: 'min(760px, 100%)',
          border: '1px solid ' + line,
          borderRadius: '12px',
          background: raised,
          padding: '18px 20px 20px',
          display: 'flex',
          flexDirection: 'column',
          gap: '12px',
          boxShadow: '0 10px 30px rgba(0,0,0,0.06)',
        },
      },
      h('div', null,
        h('div', { style: { fontWeight: 700, fontSize: '15px', marginBottom: '3px' } }, '新建探索任务'),
        h('div', { style: { color: muted, fontSize: '11.5px' } },
          '配置会直接生效；创建后 planner 立即开始，不需要再输入命令。')),
      configError ? h(InlineNotice, { tone: 'error' }, '读取默认配置失败：' + configError) : null,
      h('label', { style: labelStyle }, '目标目录',
        h(TextInput, {
          value: form.target,
          placeholder: '例如 F:\\stoneheart\\fix_project',
          ariaLabel: '目标目录',
          onChange: (value) => update('target', value),
          style: fieldStyle,
        })),
      h('label', { style: labelStyle }, '任务描述（可选）',
        h(TextInput, {
          value: form.description,
          placeholder: '一句话说明这次探索要交付什么',
          ariaLabel: '任务描述',
          onChange: (value) => update('description', value),
          style: fieldStyle,
        })),
      h('div', { style: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(260px, 1fr))', gap: '10px' } },
        h('label', { style: labelStyle }, '目标（每行一条）',
          h('textarea', {
            value: form.goals,
            rows: 6,
            placeholder: '例如：\n读完交接文档并产出范围规格\n产出 fork 差异表，逐类给证据',
            'aria-label': '目标列表',
            onChange: (event) => update('goals', event.target.value),
            style: { ...fieldStyle, resize: 'vertical', fontFamily: 'inherit' },
          })),
        h('div', { style: { display: 'flex', flexDirection: 'column', gap: '10px' } },
          h('label', { style: labelStyle }, '任务类型（Profile 模板）',
            h('select', {
              value: form.profile,
              'aria-label': '任务类型',
              onChange: (event) => update('profile', event.target.value),
              style: fieldStyle,
            }, (config?.profiles ?? [{ id: 'code-audit', title: '代码审计' }, { id: 'doc-research', title: '文档调研' }, { id: 'generic', title: '通用任务' }])
              .map((profile) => h('option', { key: profile.id, value: profile.id }, profile.title))),
          h('div', { style: { display: 'grid', gridTemplateColumns: 'repeat(2, minmax(0, 1fr))', gap: '8px' } },
            h('label', { style: labelStyle }, '轮数',
              h(TextInput, { value: String(form.rounds), ariaLabel: '轮数', onChange: (value) => update('rounds', value), style: fieldStyle })),
            h('label', { style: labelStyle }, '意图上限',
              h(TextInput, { value: String(form.intents), ariaLabel: '意图上限', onChange: (value) => update('intents', value), style: fieldStyle })),
            h('label', { style: labelStyle }, '并发 Worker',
              h(TextInput, { value: String(form.workers), ariaLabel: '并发 Worker', onChange: (value) => update('workers', value), style: fieldStyle })),
            h('label', { style: labelStyle }, '墙钟上限（小时）',
              h(TextInput, { value: String(form.wallclockHours), ariaLabel: '墙钟上限小时', onChange: (value) => update('wallclockHours', value), style: fieldStyle }))))),
      h('label', { style: labelStyle }, '提示 / 约束（每行一条，可选）',
        h('textarea', {
          value: form.hints,
          rows: 3,
          placeholder: '例如：只读原版游戏目录\n新代码只写 cleanroom/',
          'aria-label': '提示与约束',
          onChange: (event) => update('hints', event.target.value),
          style: { ...fieldStyle, resize: 'vertical', fontFamily: 'inherit' },
        })),
      error ? h(InlineNotice, { tone: 'error' }, error) : null,
      h('div', { style: { display: 'flex', alignItems: 'center', gap: '8px', justifyContent: 'flex-end' } },
        h(ActionButton, { onClick: () => { void submit() }, disabled: busy, tone: 'primary' },
          busy ? '创建中…' : '创建并开始探索')))))
    }

    function ExploreView(props) {
      const { sessionId } = props
      const rootRef = React.useRef(null)
      const [immersive, setImmersive] = React.useState(false)
      // The host may keep a conversation view mounted while another view is
      // active; only the visible one may claim the composer overlay.
      React.useEffect(() => {
        const node = rootRef.current
        if (!node || typeof window === 'undefined') return undefined
        let frame = 0
        const raf = typeof window.requestAnimationFrame === 'function'
          ? window.requestAnimationFrame.bind(window)
          : (callback) => window.setTimeout(callback, 0)
        const cancel = typeof window.cancelAnimationFrame === 'function'
          ? window.cancelAnimationFrame.bind(window)
          : window.clearTimeout.bind(window)
        const sync = () => {
          cancel(frame)
          frame = raf(() => {
            const visible = node.isConnected && node.getClientRects().length > 0
            setImmersive((current) => (current === visible ? current : visible))
          })
        }
        sync()
        const observer = new MutationObserver(sync)
        observer.observe(document.body, { subtree: true, attributes: true })
        window.addEventListener('resize', sync)
        return () => {
          cancel(frame)
          observer.disconnect()
          window.removeEventListener('resize', sync)
        }
      }, [])
      const { snap, error, reload: reloadSnapshot } = useSnapshot(sessionId)
      const { meta: taskMeta, metaError, reload: reloadTaskMeta } = useTaskMeta(snap?.task?.id ?? '')
      const [busy, setBusy] = React.useState('')
      const [actionError, setActionError] = React.useState('')
      const [history, setHistory] = React.useState(null)
      const [showHistory, setShowHistory] = React.useState(false)
      // 会话 is the default landing tab (ARTEX parity); 探索链路 (`graph`) stays
      // one click away and is not part of TAB_VIEWS, since it renders from the
      // snapshot instead of its own route.
      const [activeTab, setActiveTab] = React.useState(DEFAULT_TAB)
      // Tabs are mounted lazily on first visit and then kept mounted (display
      // toggled), so filters, pages and Sheets survive switching. A tab only
      // fetches while active, so an unvisited tab costs nothing. The default tab
      // is seeded as visited, otherwise the body would be blank until the user
      // clicked its already-selected tab.
      const [visitedTabs, setVisitedTabs] = React.useState(() => new Set([DEFAULT_TAB]))
      const openTab = (id) => {
        setActiveTab(id)
        setVisitedTabs((current) => (current.has(id) ? current : new Set([...current, id])))
      }
      // The approvals tab reports the task-wide pending count so the tab-bar
      // badge stays truthful after every decision (the snapshot carries none).
      const [pendingApprovalOverride, setPendingApprovalOverride] = React.useState(null)
      // A session ref requested by another tab (a retest's verifier session).
      const [sessionFocus, setSessionFocus] = React.useState(null)
      const focusSeq = React.useRef(0)
      const openSession = React.useCallback((ref) => {
        if (typeof ref !== 'string' || ref.trim() === '') return
        focusSeq.current += 1
        setSessionFocus({ ref: ref.trim(), nonce: focusSeq.current })
        setActiveTab('sessions')
        setVisitedTabs((current) => (current.has('sessions') ? current : new Set([...current, 'sessions'])))
      }, [])
      // A finding handed over by the 复测 tab: 发现 opens on that exact record.
      const [findingFocus, setFindingFocus] = React.useState(null)
      const findingFocusSeq = React.useRef(0)
      const openFinding = React.useCallback((findingId) => {
        if (typeof findingId !== 'string' || findingId.trim() === '') return
        findingFocusSeq.current += 1
        setFindingFocus({ findingId: findingId.trim(), nonce: findingFocusSeq.current })
        setActiveTab('findings')
        setVisitedTabs((current) => (current.has('findings') ? current : new Set([...current, 'findings'])))
      }, [])
      // The snapshot carries no approval count, so the tab-bar badge is fed by
      // this small poll (and refreshed by the approvals tab after a decision).
      React.useEffect(() => {
        const activeTaskId = snap?.task?.id ?? ''
        if (!activeTaskId) return undefined
        let cancelled = false
        const loadPending = async () => {
          try {
            // The approvals list is paged server-side, so the badge reads the
            // pending `total` of a one-row page instead of the page length.
            const payload = await requestJson(
              API + '/approvals?taskId=' + encodeURIComponent(activeTaskId) + '&status=pending&size=1',
            )
            if (cancelled) return
            setPendingApprovalOverride(
              Number.isFinite(payload?.total)
                ? Number(payload.total)
                : listOf(payload, 'approvals').filter((row) => row?.status === 'pending').length,
            )
          } catch {
            // An unmounted/erroring route is not a fabricated zero: keep the
            // last observed count.
          }
        }
        void loadPending()
        const timer = setInterval(() => { void loadPending() }, 15000)
        return () => {
          cancelled = true
          clearInterval(timer)
        }
      }, [snap?.task?.id])
      const loadHistory = async () => {
        try {
          const response = await fetch('/dsh-explore/api/tasks?limit=20', { cache: 'no-store' })
          const data = await response.json()
          setHistory(Array.isArray(data.tasks) ? data.tasks : [])
          setShowHistory(true)
        } catch (exc) {
          setActionError(String((exc && exc.message) || exc))
        }
      }

      // Only a session that has never produced a snapshot may show the full-page
      // error. Once one good snapshot exists, a failing poll keeps the whole
      // mounted tab tree (filters, pages, selected session, transcript scroll)
      // and reports the failure as an in-page strip instead of unmounting it.
      if (!snap) {
        return error
          ? h('div', { style: { padding: '16px', color: '#e5484d' } }, '读取任务快照失败：' + error)
          : h('div', { style: { padding: '16px', color: muted } }, '读取中…')
      }
      if (!snap.task) {
        return h(NewTaskPanel, {
          sessionId,
          onCreated: async () => { await reloadSnapshot() },
        })
      }

      const task = snap.task
      const goals = Array.isArray(snap.goals) ? snap.goals : []
      const metGoals = goals.filter((goal) => goal.state === 'met' || goal.state === 'proven').length
      const pendingApprovals = pendingApprovalOverride ?? pendingApprovalsOf(snap)
      const activeTabMeta = TABS.find((tab) => tab.id === activeTab) ?? TABS[0]
      return h('div', {
        ref: rootRef,
        className: 'dsh-explore-seat',
        ...(immersive
          ? { 'data-conversation-composer-overlay': '', 'data-immersive': '1' }
          : {}),
        style: { height: '100%', position: 'relative', display: 'flex', flexDirection: 'column', color: ink, fontSize: '12px', boxSizing: 'border-box' },
      },
        // ── Full-bleed sticky detail header: identity, progress, tabs ──────
        h('div', {
          style: {
            position: 'sticky',
            top: 0,
            zIndex: 10,
            flexShrink: 0,
            borderBottom: `1px solid ${line}`,
            background: 'color-mix(in srgb, var(--dsw-alias-bg-base, Canvas) 95%, transparent)',
            backdropFilter: 'blur(8px)',
            padding: '10px 16px 0',
          },
        },
        // Row 1 — target, task id, status, controls (all on one baseline).
        h('div', { style: { display: 'flex', alignItems: 'center', gap: '10px', minHeight: '32px' } },
          h('span', {
            title: task.target,
            style: {
              fontSize: '14px', fontWeight: 600, minWidth: 0, flexShrink: 1,
              overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
            },
          }, task.target),
          h('span', {
            title: task.id,
            style: {
              fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace',
              fontSize: '11px',
              background: 'rgba(127,127,127,0.12)',
              padding: '1px 6px',
              borderRadius: '4px',
              color: muted,
              whiteSpace: 'nowrap',
              flexShrink: 0,
            },
          }, task.id),
          h(StatusBadge, { domain: 'task', value: task.displayStatus ?? task.state }),
          h('span', { style: { marginLeft: 'auto', display: 'flex', alignItems: 'center', gap: '6px', flexShrink: 0 } },
            headerControls(props.remote, sessionId, busy, setBusy, setActionError, () => { void loadHistory() }),
          ),
        ),
        // Row 2 — goal progress and the run ledger.
        h('div', {
          style: {
            display: 'flex', alignItems: 'center', gap: '12px', flexWrap: 'wrap',
            padding: '4px 0', color: muted, fontSize: '11px',
          },
        },
          h('span', { style: { color: ink, fontWeight: 600 } }, `目标 ${metGoals}/${goals.length}`),
          h('span', null, `轮次 ${task.rounds}/${task.budget.maxRounds}`),
          h('span', null, `意图 ${snap.counts.intents}/${task.budget.maxIntents}`),
          h('span', null, `事实 ${snap.counts.facts}`),
          h('span', null, `发现 ${snap.counts.findings}`),
          h('span', null, `覆盖 ${snap.coverage.covered}/${snap.coverage.total} ${snap.coverage.unit}`),
          task.reportPath
            ? h('span', { title: task.reportPath, style: { minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, '报告：' + task.reportPath)
            : null,
          task.stoppedReason ? h('span', null, task.stoppedReason) : null,
          actionError ? h('span', { style: { color: '#e5484d' } }, actionError) : null,
        ),
        // Row 3 — ten horizontally scrollable tabs.
        h('div', {
          role: 'tablist',
          style: {
            display: 'flex', alignItems: 'center', gap: '4px', height: '32px',
            overflowX: 'auto', overflowY: 'hidden', scrollbarWidth: 'thin',
          },
        },
          TABS.map((tab) => h('button', {
            key: tab.id,
            type: 'button',
            role: 'tab',
            title: tab.label,
            'aria-selected': activeTab === tab.id,
            onClick: () => openTab(tab.id),
            style: tabStyle(activeTab === tab.id),
          },
          tab.label,
          tab.id === 'approvals' && pendingApprovals > 0
            ? h('span', { key: 'pending', style: pendingBadgeStyle() }, pendingApprovals > 99 ? '99+' : String(pendingApprovals))
            : null)),
        ),
        ),
        // In-page failure strip: the snapshot poll failed but an older snapshot
        // is still rendered, so the page (tabs, graph, filters, scroll) stays
        // mounted and this line reports the stale read instead of replacing it.
        error
          ? h('div', {
            role: 'status',
            style: {
              flexShrink: 0,
              display: 'flex',
              alignItems: 'center',
              gap: '8px',
              padding: '5px 16px',
              borderBottom: '1px solid rgba(239,68,68,0.35)',
              background: 'rgba(239,68,68,0.10)',
              color: '#dc2626',
              fontSize: '11.5px',
            },
          },
          h('span', {
            title: '快照刷新失败：' + error,
            style: { minWidth: 0, flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
          },
          '快照刷新失败，正在显示 ' + formatTime(snap.generatedAt) + ' 的数据：' + error),
          h('button', {
            type: 'button',
            onClick: () => reloadSnapshot?.(),
            style: {
              ...CONTROL_BUTTON_STYLE,
              height: '22px',
              padding: '0 8px',
              fontSize: '11px',
              borderColor: 'rgba(239,68,68,0.45)',
              color: '#dc2626',
              cursor: 'pointer',
            },
          }, '立即重试'))
          : null,
        showHistory
          ? h('div', {
            style: {
              position: 'absolute', top: '104px', right: '12px', width: 'min(460px, calc(100% - 24px))',
              maxHeight: 'calc(100% - 132px)',
              overflow: 'auto', background: surface, border: `1px solid ${line}`, borderRadius: '8px',
              boxShadow: '0 8px 24px rgba(0,0,0,0.18)', padding: '8px 10px', zIndex: 20,
            },
          },
          h('div', { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: '4px' } },
            h('span', { style: { fontWeight: 600 } }, '最近任务'),
            h('button', {
              type: 'button',
              onClick: () => setShowHistory(false),
              style: { border: `1px solid ${line}`, borderRadius: '6px', background: 'transparent', color: ink, cursor: 'pointer', fontSize: '11px', padding: '2px 8px' },
            }, '关闭')),
          (history ?? []).map((entry) => h('div', { key: entry.id, style: { padding: '6px 0', borderTop: `1px dashed ${line}` } },
            h('div', { style: { display: 'flex', alignItems: 'center', gap: '8px' } },
              h(StatusBadge, { domain: 'task', value: entry.displayStatus ?? entry.state }),
              h('span', { style: { color: muted, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, entry.target)),
            h('div', { style: { color: muted, fontSize: '11px' } },
              `轮次 ${entry.rounds} · 发现 ${entry.findings ?? 0} · ${new Date(entry.updatedAt).toLocaleString()}`),
            entry.reportPath
              ? h('div', { style: { color: muted, fontSize: '11px', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, entry.reportPath)
              : null,
          )),
          (history ?? []).length === 0 ? h('div', { style: { color: muted, padding: '6px 0' } }, '暂无历史任务') : null,
          )
          : null,
        // Body: the graph and every visited detail tab stay mounted (display
        // toggled), so pan/zoom, filters, pages and Sheets survive tab
        // switches; each tab loads on entry and only polls while active.
        h('div', { style: { flex: 1, minHeight: 0, overflow: 'hidden', display: 'flex', flexDirection: 'column' } },
          h('div', {
            style: {
              flex: 1, minHeight: 0, flexDirection: 'column', overflow: 'hidden',
              display: activeTab === 'graph' ? 'flex' : 'none',
            },
          },
          h(GraphView, {
            graph: snap.graph ?? { nodes: [], edges: [] },
            taskId: task.id,
            truncated: Boolean(snap.graph?.truncated),
          }),
          ),
          Object.entries(TAB_VIEWS).map(([id, Tab]) => (visitedTabs.has(id)
            ? h('div', {
              key: id,
              style: {
                flex: 1, minHeight: 0, flexDirection: 'column', overflow: 'hidden',
                display: activeTab === id ? 'flex' : 'none',
              },
            }, h(Tab, {
              active: activeTab === id,
              sessionId,
              task,
              snap,
              taskMeta,
              metaError,
              reloadTaskMeta,
              reloadSnapshot,
              onOpenTab: openTab,
              onOpenSession: openSession,
              onOpenFinding: openFinding,
              focus: sessionFocus,
              findingFocus,
              onPendingChange: setPendingApprovalOverride,
            }))
            : null)),
          TAB_VIEWS[activeTab] === undefined && activeTab !== 'graph'
            ? h(TabPlaceholder, { key: activeTab, tab: activeTabMeta })
            : null,
        ),
      )
    }

    function apply(ctx) {
      try {
        ensureComposerOverlayCss()
        const definition = {
          id: TAB_ID,
          kind: KIND,
          priority: 'extension',
          keepMounted: true,
          title: () => '探索引擎',
          guide: [
            {
              id: 'explore',
              order: 30,
              title: () => '探索引擎',
              description: () => '目标、意图、覆盖与发现',
            },
          ],
        }
        ctx.effect(() => ctx.sidebarRightTabs.register(definition), 'dsh-explore: tab type')
        const remote = ctx.remote
        const Body = (props) => h(ExploreBody, Object.assign({}, props, { remote }))
        ctx.effect(() => ctx.slots.inject('sidebar.right.pane.tab', () => ctx.slots.register(
          { name: 'sidebar.right.pane.tab', key: TAB_ID },
          Body,
        )), 'dsh-explore: tab body')
        const View = (props) => h(ExploreView, Object.assign({}, props, { remote }))
        ctx.effect(() => ctx.slots.inject('conversation.view', () => ctx.slots.register(
          { name: 'conversation.view', id: VIEW_ID, order: 30, label: '探索' },
          View,
        )), 'dsh-explore: main view')
      } catch (error) {
        throw error
      }
    }

    return {
      inject: ['slots', 'sidebarRightTabs', 'remote'],
      apply,
    }
  },
})
