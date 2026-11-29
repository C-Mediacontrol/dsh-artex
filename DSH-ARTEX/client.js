/**
 * Client half: a main-area Conversation view with an ARTEX-style exploration
 * graph (layered DAG of cards, pan / zoom / draggable nodes, minimap) plus a
 * compact right-Sidebar panel. Hand-written HTML cards + SVG edges because a
 * dynamic client bundle resolves only baseline modules.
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
        asserted: ['未证实', 'amber'], abandoned: ['已放弃', 'slate'],
      },
      severity: { critical: ['严重', 'rose'], high: ['高危', 'red'], medium: ['中危', 'amber'], low: ['低危', 'blue'] },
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

    /** Chinese label for one domain value; unknown values echo themselves. */
    function statusLabel(domain, value) {
      return CLIENT_STATUS[domain]?.[value]?.[0] ?? String(value ?? '')
    }

    /** Tone name for one domain value; unknown values fall back to neutral. */
    function statusTone(domain, value) {
      return CLIENT_STATUS[domain]?.[value]?.[1] ?? 'neutral'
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

    function severityColor(severity) {
      if (severity === 'critical' || severity === 'high') return '#e5484d'
      if (severity === 'medium') return '#f5a524'
      return muted
    }

    function useSnapshot(sessionId) {
      const [snap, setSnap] = React.useState(null)
      const [error, setError] = React.useState('')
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
            if (!cancelled) setError(String((exc && exc.message) || exc))
          }
          if (!cancelled) timer = setTimeout(load, POLL_MS)
        }
        load()
        return () => {
          cancelled = true
          if (timer) clearTimeout(timer)
        }
      }, [sessionId])
      return { snap, error }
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

    /** Count chip for the 拦截审批 tab. */
    function pendingBadgeStyle() {
      return {
        minWidth: '16px',
        height: '16px',
        padding: '0 4px',
        borderRadius: '999px',
        background: '#e5484d',
        color: '#ffffff',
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
            h('div', { style: styles.header }, h('span', { style: styles.title }, task.state), badge(task.profile)),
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
                  h('div', { style: styles.row }, h('span', null, goal.text), h('span', { style: styles.label }, goal.state))))),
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
                    h('span', null, finding.title),
                    h('span', { style: { color: severityColor(finding.severity) } }, finding.severity))))),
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

      const maxCount = Math.max(1, ...columns.map((ids) => ids.length))
      const midline = ((maxCount - 1) * ROW_H) / 2
      const positions = new Map()
      columns.forEach((ids, column) => {
        const startY = midline - ((ids.length - 1) * ROW_H) / 2
        ids.forEach((id, position) => {
          positions.set(id, { x: 80 + column * COL_W, y: 40 + startY + position * ROW_H })
        })
      })
      const width = 80 + maxLayer * COL_W + CARD_W + 80
      const height = Math.max(560, 40 + maxCount * ROW_H + 80)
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
            node.severity ?? node.state ?? ''),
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
          return h('div', {
            style: {
              position: 'absolute', left: 12, bottom: 34, maxWidth: '420px', background: surface,
              border: `1px solid ${line}`, borderRadius: '8px', padding: '8px 10px', fontSize: '12px',
            },
          },
          h('div', { style: { display: 'flex', alignItems: 'center', gap: '6px', fontWeight: 600 } },
            h('span', { style: { width: '8px', height: '8px', borderRadius: '3px', background: meta.color } }),
            `${meta.label} · ${selectedNode.state ?? ''}`),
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
    function ExploreView(props) {
      const { sessionId } = props
      const { snap, error } = useSnapshot(sessionId)
      const [busy, setBusy] = React.useState('')
      const [actionError, setActionError] = React.useState('')
      const [history, setHistory] = React.useState(null)
      const [showHistory, setShowHistory] = React.useState(false)
      const [activeTab, setActiveTab] = React.useState('graph')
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

      if (error) return h('div', { style: { padding: '16px', color: '#e5484d' } }, '读取任务快照失败：' + error)
      if (!snap) return h('div', { style: { padding: '16px', color: muted } }, '读取中…')
      if (!snap.task) {
        return h('div', { style: { padding: '24px', color: muted, fontSize: '13px' } },
          h('div', { style: { marginBottom: '8px', color: ink, fontWeight: 600 } }, '探索引擎'),
          h('div', null, '当前会话没有探索任务。'),
          h('div', null, '在输入框执行 /explore start <目录> --goal "…" 创建任务。'),
        )
      }

      const task = snap.task
      const goals = Array.isArray(snap.goals) ? snap.goals : []
      const metGoals = goals.filter((goal) => goal.state === 'met' || goal.state === 'proven').length
      const pendingApprovals = pendingApprovalsOf(snap)
      const activeTabMeta = TABS.find((tab) => tab.id === activeTab) ?? TABS[0]
      return h('div', { style: { height: '100%', position: 'relative', display: 'flex', flexDirection: 'column', color: ink, fontSize: '12px', boxSizing: 'border-box' } },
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
            onClick: () => setActiveTab(tab.id),
            style: tabStyle(activeTab === tab.id),
          },
          tab.label,
          tab.id === 'approvals' && pendingApprovals > 0
            ? h('span', { key: 'pending', style: pendingBadgeStyle() }, pendingApprovals > 99 ? '99+' : String(pendingApprovals))
            : null)),
        ),
        ),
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
        // Body: the graph stays mounted (display-toggled) so pan, zoom and
        // dragged card offsets survive tab switches. Other tabs are shells.
        h('div', { style: { flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column' } },
          h('div', {
            style: {
              flex: 1, minHeight: 0, flexDirection: 'column',
              display: activeTab === 'graph' ? 'flex' : 'none',
            },
          },
          h(GraphView, {
            graph: snap.graph ?? { nodes: [], edges: [] },
            taskId: task.id,
            truncated: Boolean(snap.graph?.truncated),
          }),
          ),
          activeTab === 'graph' ? null : h(TabPlaceholder, { key: activeTab, tab: activeTabMeta }),
        ),
      )
    }

    function apply(ctx) {
      try {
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
