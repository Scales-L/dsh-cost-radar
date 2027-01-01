window.__ModuleLoader__.load({
  id: 'dsh-cost-radar',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useEffect, useState, useRef } = React
    const ROUTE = '/cost-guard/report'
    const SETTINGS_ROUTE = '/cost-guard/settings'
    const POLL_MS = 8000
    const POLL_OPEN_MS = 5000
    const SIDEBAR_ID = 'dsh-cost-guard'

    // While the guard is loaded it is the single home for the Codex usage tab:
    // codex-cost-bridge checks this flag before registering its own view.
    try {
      if (typeof window !== 'undefined') {
        window.__DSH_COST_GUARD_ACTIVE__ = true
        window.dispatchEvent(new Event('dsh-cost-guard:ready'))
      }
    } catch { /* ignore */ }

    const C = {
      text: 'var(--dsw-alias-label-primary, #e6e6e6)',
      secondary: 'var(--dsw-alias-label-secondary, #a8a8a8)',
      tertiary: 'var(--dsw-alias-label-tertiary, #8a8a8a)',
      border: 'var(--dsw-alias-border-primary, rgba(128,128,128,0.28))',
      card: 'var(--dsw-alias-bg-layer-2, rgba(128,128,128,0.09))',
      accent: 'var(--dsw-alias-brand-primary, #4d8dff)',
      warn: 'var(--dsw-alias-warn-primary, #e0a13a)',
      good: 'var(--dsw-alias-success-primary, #4caf7d)',
      danger: 'var(--dsw-alias-danger-primary, #e06c6c)',
      codex: '#d47bff',
    }
    const PALETTE = ['#5aa7ff', '#a98bff', '#ff8f6b', '#f6cf5c', '#62d3b3', '#ff7eb6', '#8fd06a', '#7fd0e8', '#d1a3ff', '#f2a65a']
    const SAVED_PALETTE = ['#52b788', '#40916c', '#74c0fc', '#64dfdf', '#b8a9ff', '#f6bd60', '#f28482']
    // Distinct color per call type (same leaf key = same kind + same tool set =
    // same color slice wherever that call shows up: legend, donut, step list).
    const TOOL_COLORS = {
      pwsh: '#3888ff', shell: '#3888ff', command: '#3888ff',
      read: '#ffae19', grep: '#ffc14d', glob: '#ffd166', read_image: '#ffe08a',
      'local-search': '#09c6a6',
      apply_patch: '#ff7642', write: '#ff8f5c', edit: '#ffb07a',
      cua: '#f08bb8', cua_run_code: '#f08bb8',
      codex_tool: '#d47bff',
      compress: '#d786e8', skill: '#e2a1f0', todo_write: '#c7a6ff', send_message: '#b9a7ff',
      plugin_manager: '#9b7bf0',
      'web-search': '#21bbfc', web_search: '#21bbfc', web_fetch: '#ec65cc',
    }
    const KIND_COLORS = {
      command: '#3888ff', read: '#ffae19', 'local-search': '#09c6a6', write: '#ff7642',
      model: '#ff648f', 'multi-tool': '#6e78ff', 'other-tools': '#ff9160', compaction: '#87c936',
      search: '#21bbfc', fetch: '#ec65cc', coordination: '#9564ff', tool: '#9564ff',
      subagent: '#b07cff', other: '#8a8a8a',
    }
    const OTHER_COLORS = ['#6e78ff', '#23bdde', '#ff9160', '#b07cff', '#f7bd4f', '#ff6fb5', '#7dd36b', '#5aa7ff', '#ffa94d', '#c77dff', '#4dd0e1', '#ff8a65']
    const BUCKET_COLORS = { input: '#3888ff', cacheRead: '#09c6a6', cacheWrite: '#c77dff', output: '#ff7642', reasoning: '#ff648f', requests: '#ffae19' }
    function hashKey(s) {
      let h = 2166136261
      for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619) }
      return h >>> 0
    }
    function leafKeyOfClient(item) {
      const tools = Array.isArray(item?.tools) ? item.tools.map(String).filter(Boolean).sort() : []
      // tool set identifies a call; only tool-less steps fall back to kind (model / compaction / ...)
      return tools.length ? `tool|${tools.join('+')}` : `${item?.kind || ''}|`
    }
    function callColor(item) {
      const tools = Array.isArray(item?.tools) ? item.tools.map(String).filter(Boolean).sort() : []
      const kind = String(item?.kind || '')
      if (tools.length === 1) { const c = TOOL_COLORS[tools[0]]; if (c) return c }
      if (tools.length > 1) {
        const mapped = tools.map((t) => TOOL_COLORS[t])
        if (mapped.every(Boolean) && mapped.every((c) => c === mapped[0])) return mapped[0]
        return OTHER_COLORS[hashKey(tools.join('+')) % OTHER_COLORS.length]
      }
      if (kind === 'model') return KIND_COLORS.model
      if (KIND_COLORS[kind]) return KIND_COLORS[kind]
      return OTHER_COLORS[hashKey(kind || 'other') % OTHER_COLORS.length]
    }
    function bucketColor(bucket, index) {
      return BUCKET_COLORS[bucket] || OTHER_COLORS[(Number(index) || 0) % OTHER_COLORS.length]
    }
    // Per-step donut: one distinct, stable color per executed step (step number
    // within the round), so the same step keeps its color in the donut, legend
    // and expandable step list even after more steps are appended.
    function stepColor(item, fallbackIndex = 0) {
      const raw = Number(item && item.step)
      const n = Number.isFinite(raw) && raw > 0 ? raw : (Number(fallbackIndex) || 0) + 1
      const hue = ((n - 1) * 137.508 + 205) % 360
      return `hsl(${hue.toFixed(1)}, 68%, 62%)`
    }
    function stepChartSlices(steps) {
      return (Array.isArray(steps) ? steps : []).map((st, i) => {
        const tools = Array.isArray(st.tools) ? st.tools.map(String).filter(Boolean) : []
        const name = Array.isArray(st.tools) && st.tools.length ? ((st.label && st.label !== '模型回复') ? st.label : tools.join(' + ')) : (st.label || '模型回复')
        const stepNo = st.step ?? i + 1
        return {
          key: `${st.turn || 0}-${st.step || i}-${leafKeyOfClient(st)}`,
          step: stepNo, name, value: Number(st.costCny) || 0, color: stepColor(st, i),
          calls: Number(st.calls) || 1,
          label: `第 ${stepNo} 步 · ${name}`,
        }
      }).filter((s) => s.value > 0)
    }

    // Top donut of the sidebar: only the latest billed step (e.g. step 21),
    // showing which call it made and what that single step cost. The whole
    // round (steps 1..21) is the separate bucket donut below.
    function currentStepChart(steps) {
      const list = Array.isArray(steps) ? steps : []
      const current = list.length ? list[0] : null
      const slices = current ? stepChartSlices([current]) : []
      return {
        current,
        stepNo: current ? (current.step ?? '—') : '—',
        label: slices.length ? slices[0].name : (current ? (current.label || '模型回复') : ''),
        calls: current ? (Number(current.calls) || 1) : 0,
        total: current ? (Number(current.costCny) || 0) : 0,
        slices,
      }
    }

    const S = {
      panel: { height: '100%', overflow: 'auto', boxSizing: 'border-box', padding: '20px 24px 32px', display: 'flex', flexDirection: 'column', gap: '12px', color: C.text, fontFamily: 'inherit', fontSize: '13px', lineHeight: 1.5 },
      sidePanel: { height: '100%', overflow: 'auto', boxSizing: 'border-box', padding: '12px 12px 20px', display: 'flex', flexDirection: 'column', gap: '10px', color: C.text, fontFamily: 'inherit', fontSize: '12px', lineHeight: 1.45 },
      header: { display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: '12px', flexWrap: 'wrap' },
      titleWrap: { display: 'flex', flexDirection: 'column', gap: '2px', minWidth: 0 },
      title: { margin: 0, fontSize: '21px', fontWeight: 680, letterSpacing: '0.2px' },
      sub: { color: C.secondary, fontSize: '12px', wordBreak: 'break-all' },
      button: { appearance: 'none', border: `1px solid ${C.border}`, background: 'transparent', color: C.text, borderRadius: '8px', padding: '6px 12px', fontSize: '12px', cursor: 'pointer', fontFamily: 'inherit', flexShrink: 0 },
      buttonPrimary: { appearance: 'none', border: `1px solid ${C.accent}`, background: 'rgba(77,141,255,0.18)', color: C.text, borderRadius: '8px', padding: '6px 14px', fontSize: '12px', cursor: 'pointer', fontFamily: 'inherit', flexShrink: 0, fontWeight: 600 },
      buttonMini: { appearance: 'none', border: `1px solid ${C.border}`, background: 'transparent', color: C.secondary, borderRadius: '6px', padding: '1px 7px', fontSize: '11px', cursor: 'pointer', fontFamily: 'inherit', flexShrink: 0 },
      note: { color: C.secondary, fontSize: '12px', padding: '10px 12px', border: `1px solid ${C.border}`, borderRadius: '10px', background: C.card },
      balanceCard: { boxSizing: 'border-box', border: `1px solid ${C.border}`, borderRadius: '12px', padding: '12px 14px', background: C.card, display: 'flex', flexDirection: 'column', gap: '8px', minWidth: 0 },
      balanceHead: { display: 'flex', alignItems: 'baseline', justifyContent: 'space-between', gap: '8px', flexWrap: 'wrap' },
      balanceLabel: { fontSize: '12px', color: C.secondary },
      balanceValue: { fontSize: '24px', fontWeight: 680, letterSpacing: '0.3px', fontVariantNumeric: 'tabular-nums', lineHeight: 1.15 },
      balanceValueMuted: { fontSize: '18px', fontWeight: 650, color: C.secondary, lineHeight: 1.15 },
      balanceSub: { fontSize: '11px', color: C.secondary, lineHeight: 1.4 },
      burnBox: { paddingTop: '8px', borderTop: `1px solid ${C.border}`, display: 'flex', flexDirection: 'column', gap: '6px' },
      burnTitleRow: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px', flexWrap: 'wrap' },
      burnGrid: { display: 'grid', gridTemplateColumns: 'repeat(3, minmax(0, 1fr))', gap: '6px' },
      burnCell: { display: 'flex', flexDirection: 'column', gap: '2px', minWidth: 0, padding: '6px 7px', borderRadius: '8px', background: 'rgba(128,128,128,0.07)' },
      burnLabel: { fontSize: '11px', color: C.secondary },
      burnValue: { fontSize: '12px', fontWeight: 650, fontVariantNumeric: 'tabular-nums', whiteSpace: 'nowrap' },
      burnMeta: { fontSize: '10px', color: C.secondary, lineHeight: '1.35', fontVariantNumeric: 'tabular-nums', whiteSpace: 'nowrap' },
      burnBadge: { fontSize: '11px', padding: '1px 7px', borderRadius: '999px', border: '1px solid', whiteSpace: 'nowrap', flexShrink: 0 },
      cards: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(190px, 1fr))', gap: '12px' },
      card: { boxSizing: 'border-box', border: `1px solid ${C.border}`, borderRadius: '12px', padding: '12px 14px', background: C.card, display: 'flex', flexDirection: 'column', gap: '4px', minWidth: 0 },
      cardTitle: { fontSize: '12px', color: C.secondary },
      cardValue: { fontSize: '24px', fontWeight: 680, letterSpacing: '0.3px', fontVariantNumeric: 'tabular-nums' },
      cardMeta: { fontSize: '11.5px', color: C.secondary, wordBreak: 'break-word' },
      section: { display: 'flex', flexDirection: 'column', gap: '10px', marginTop: '2px' },
      sectionHead: { display: 'flex', alignItems: 'baseline', gap: '10px', flexWrap: 'wrap' },
      foldTitle: { appearance: 'none', background: 'transparent', border: 'none', padding: 0, margin: 0, color: C.text, cursor: 'pointer', fontFamily: 'inherit', fontSize: '14px', fontWeight: 660, display: 'flex', alignItems: 'center', gap: '6px', textAlign: 'left' },
      foldChevron: { fontSize: '11px', color: C.secondary, width: '12px', display: 'inline-block' },
      sectionSub: { fontSize: '11.5px', color: C.secondary },
      foldBody: { display: 'flex', flexDirection: 'column', gap: '10px' },
      grid2: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(360px, 1fr))', gap: '12px', alignItems: 'start' },
      chartCard: { boxSizing: 'border-box', border: `1px solid ${C.border}`, borderRadius: '12px', padding: '14px', background: C.card, display: 'flex', flexDirection: 'column', gap: '10px', minWidth: 0 },
      chartHead: { display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: '10px', flexWrap: 'wrap' },
      chartTitle: { fontSize: '13.5px', fontWeight: 650 },
      chartSub: { fontSize: '11.5px', color: C.secondary, marginTop: '2px' },
      chartTotal: { fontSize: '20px', fontWeight: 680, fontVariantNumeric: 'tabular-nums', whiteSpace: 'nowrap' },
      bar: { display: 'flex', width: '100%', height: '26px', borderRadius: '8px', overflow: 'hidden', background: 'rgba(128,128,128,0.12)', border: `1px solid ${C.border}` },
      barSeg: { minWidth: '2px', display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: '10.5px', fontWeight: 700, color: '#0b0f14', overflow: 'hidden', whiteSpace: 'nowrap' },
      legend: { display: 'flex', flexDirection: 'column', gap: '5px' },
      legendRow: { display: 'grid', gridTemplateColumns: '12px minmax(0,1fr) auto auto', gap: '8px', alignItems: 'center', fontSize: '12px', fontVariantNumeric: 'tabular-nums' },
      legendDot: { width: '9px', height: '9px', borderRadius: '3px' },
      legendLabel: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
      legendAmt: { textAlign: 'right', fontWeight: 600 },
      legendPct: { textAlign: 'right', color: C.secondary, minWidth: '46px' },
      // horizontal share bars
      hbars: { display: 'flex', flexDirection: 'column', gap: '9px' },
      hbarRow: { display: 'grid', gridTemplateColumns: 'minmax(90px, 0.9fr) minmax(70px, 2fr) auto', gap: '10px', alignItems: 'center', fontSize: '12px' },
      hbarLabel: { display: 'flex', gap: '6px', alignItems: 'center', minWidth: 0, flexWrap: 'wrap' },
      hbarName: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', maxWidth: '100%' },
      hbarTrack: { height: '10px', borderRadius: '999px', background: 'rgba(128,128,128,0.16)', overflow: 'hidden' },
      hbarFill: { height: '100%', borderRadius: '999px', minWidth: '3px' },
      hbarRight: { textAlign: 'right', fontVariantNumeric: 'tabular-nums', whiteSpace: 'nowrap', color: C.secondary },
      // stacked waterfall
      stackBar: { display: 'flex', width: '100%', height: '34px', borderRadius: '9px', overflow: 'hidden', border: `1px solid ${C.border}`, background: 'rgba(128,128,128,0.12)' },
      stackSeg: { display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: '10.5px', fontWeight: 700, color: '#081018', overflow: 'hidden', whiteSpace: 'nowrap' },
      stackLegend: { display: 'flex', flexWrap: 'wrap', gap: '6px', alignItems: 'center', fontSize: '12px', fontVariantNumeric: 'tabular-nums' },
      chip: { padding: '2px 8px', borderRadius: '8px', border: `1px solid ${C.border}`, background: 'rgba(128,128,128,0.06)', whiteSpace: 'nowrap', fontVariantNumeric: 'tabular-nums' },
      steps: { display: 'flex', flexDirection: 'column', gap: '0px' },
      stepRow: { display: 'grid', gridTemplateColumns: 'minmax(0,1fr) auto', gap: '8px', alignItems: 'start', padding: '8px 0', borderTop: `1px solid ${C.border}`, fontSize: '12.5px' },
      stepTag: { width: '9px', height: '9px', borderRadius: '3px', flexShrink: 0, display: 'inline-block', marginRight: '6px' },
      stepAmt: { textAlign: 'right', fontVariantNumeric: 'tabular-nums', whiteSpace: 'nowrap' },
      pill: { fontSize: '11px', padding: '1px 8px', borderRadius: '999px', border: `1px solid ${C.border}`, color: C.secondary, whiteSpace: 'nowrap' },
      explain: { fontSize: '12.5px', lineHeight: 1.55 },
      formula: { fontSize: '11px', color: C.secondary, lineHeight: 1.5 },
      itemNote: { fontSize: '11px', color: C.secondary, lineHeight: 1.45 },
      saved: { color: C.good, fontWeight: 650 },
      oppItem: { display: 'flex', flexDirection: 'column', gap: '6px', padding: '10px 0', borderTop: `1px solid ${C.border}` },
      autoTotals: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(200px, 1fr))', gap: '10px' },
      autoStat: { border: `1px solid ${C.border}`, borderRadius: '10px', padding: '10px 12px', background: 'rgba(128,128,128,0.05)', display: 'flex', flexDirection: 'column', gap: '3px' },
      autoStatVal: { fontSize: '16px', fontWeight: 660, fontVariantNumeric: 'tabular-nums' },
      actionRow: { display: 'grid', gridTemplateColumns: '62px 80px minmax(0,1fr) auto', gap: '8px', alignItems: 'start', fontSize: '12px', padding: '7px 0', borderTop: `1px solid ${C.border}` },
      actionTime: { color: C.secondary, fontVariantNumeric: 'tabular-nums' },
      actionSess: { color: C.secondary, fontFamily: 'monospace', fontSize: '11px', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
      okDot: (ok) => ({ width: '8px', height: '8px', borderRadius: '50%', display: 'inline-block', marginRight: '6px', background: ok ? C.good : C.warn }),
      tips: { display: 'flex', flexDirection: 'column', gap: '6px', margin: 0, padding: 0, listStyle: 'none' },
      tip: { display: 'flex', gap: '8px', alignItems: 'flex-start', fontSize: '12.5px', padding: '8px 12px', borderRadius: '10px', border: `1px solid ${C.border}` },
      dot: { width: '8px', height: '8px', borderRadius: '50%', marginTop: '5px', flexShrink: 0 },
      statChips: { display: 'flex', gap: '8px', flexWrap: 'wrap' },
      error: { padding: '10px 12px', border: '1px solid rgba(220,90,90,0.5)', borderRadius: '10px', color: C.danger, fontSize: '12px', display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap' },
      empty: { padding: '14px', border: `1px dashed ${C.border}`, borderRadius: '12px', color: C.secondary },
      footer: { color: C.tertiary, fontSize: '11px' },
      // donut + settings
      donutWrap: { display: 'flex', gap: '14px', alignItems: 'center', flexWrap: 'wrap' },
      roundPie: { display: 'flex', flexDirection: 'column', gap: '10px', paddingTop: '12px', borderTop: `1px solid ${C.border}` },
      roundPieHead: { display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: '10px', flexWrap: 'wrap' },
      donutBox: { position: 'relative', width: '126px', height: '126px', flexShrink: 0 },
      donutBoxVar: { position: 'relative', flexShrink: 0 },
      donutCenter: { position: 'absolute', left: 0, top: 0, width: '126px', height: '126px', display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', pointerEvents: 'none' },
      donutVal: { fontSize: '17px', fontWeight: 680, fontVariantNumeric: 'tabular-nums' },
      donutSub: { fontSize: '10.5px', color: C.secondary },
      stepToggle: { appearance: 'none', background: 'transparent', border: 'none', color: 'inherit', fontFamily: 'inherit', fontSize: '12.5px', textAlign: 'left', cursor: 'pointer', padding: '8px 0', display: 'grid', gridTemplateColumns: 'minmax(0,1fr) auto', gap: '8px', alignItems: 'start', width: '100%' },
      stepDetail: { padding: '4px 0 10px 16px', borderTop: `1px dashed ${C.border}`, display: 'flex', flexDirection: 'column', gap: '8px' },
      stepDetailRow: { display: 'flex', gap: '14px', alignItems: 'center', flexWrap: 'wrap' },
      stepParts: { display: 'flex', flexWrap: 'wrap', gap: '3px 12px', padding: '0 0 6px 15px', fontSize: '11px', color: C.secondary, fontVariantNumeric: 'tabular-nums' },
      stepPart: { display: 'inline-flex', alignItems: 'center', gap: '4px', whiteSpace: 'nowrap' },
      stepPartDot: { width: '6px', height: '6px', borderRadius: '50%', display: 'inline-block', flexShrink: 0 },
      settings: { border: `1px solid ${C.border}`, borderRadius: '12px', padding: '12px 14px', background: C.card, display: 'flex', flexDirection: 'column', gap: '8px' },
      setRow: { display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap', fontSize: '12.5px' },
      select: { appearance: 'auto', border: `1px solid ${C.border}`, background: 'transparent', color: C.text, borderRadius: '6px', padding: '3px 6px', fontSize: '12px', fontFamily: 'inherit' },
    }

    const fmtInt = (n) => { try { return Math.round(Number(n) || 0).toLocaleString('en-US') } catch { return String(Math.round(Number(n) || 0)) } }
    const fmtMoney = (n) => `¥${(Number(n) || 0).toFixed(2)}`
    const fmtPct = (n) => `${(Number(n) || 0).toFixed(1)}%`
    const fmtCxMoney = (n) => { const v = Number(n) || 0; return `¥${v.toFixed(v !== 0 && Math.abs(v) < 0.01 ? 6 : 4)}` }
    // Round totals follow the conversation footer: up to 4 decimals, trailing zeros trimmed
    // (0.006027 → ¥0.006, 0.004204 → ¥0.0042). The per-step chart keeps fmtCxMoney precision.
    const fmtRoundMoney = (n) => { const s = (Number(n) || 0).toFixed(4).replace(/\.?0+$/, ''); return `¥${s || '0'}` }
    // Download the full computed report (per-step parts, waterfalls, plugin audit,
    // optimizer state and settings snapshot) as a UTF-8 JSON file. Client-side only.
    const exportReport = (data, sessionId) => {
      try {
        if (!data || typeof document === 'undefined') return
        const at = new Date()
        const stamp = at.toISOString().replace(/[:.]/g, '-')
        const payload = { exportedAt: at.toISOString(), plugin: 'dsh-cost-radar', sessionId: String(sessionId || ''), report: data }
        const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json;charset=utf-8' })
        const url = URL.createObjectURL(blob)
        const a = document.createElement('a')
        a.href = url
        a.download = 'dsh-cost-radar-' + (String(sessionId || 'session').slice(-8) || 'session') + '-' + stamp + '.json'
        a.style.display = 'none'
        document.body.appendChild(a)
        a.click()
        a.remove()
        setTimeout(() => URL.revokeObjectURL(url), 1000)
      } catch { /* ignore */ }
    }
    const fmtTok = (n) => { const v = Number(n) || 0; return v >= 1e9 ? `${(v / 1e9).toFixed(2)}B` : v >= 1e6 ? `${(v / 1e6).toFixed(2)}M` : v >= 1e3 ? `${(v / 1e3).toFixed(1)}K` : String(Math.round(v)) }
    const shortTime = (ms) => { try { return new Date(ms).toLocaleTimeString() } catch { return '' } }

    function Card(props) {
      return h('div', { style: S.card },
        h('div', { style: S.cardTitle }, props.title),
        h('div', { style: S.cardValue }, props.value),
        ...(props.meta ? [].concat(props.meta).filter(Boolean).map((m, i) => h('div', { style: S.cardMeta, key: i }, m)) : []),
      )
    }

    function Fold(props) {
      return h('div', { style: S.section },
        h('div', { style: S.sectionHead },
          h('button', { style: S.foldTitle, type: 'button', onClick: props.onToggle, title: '点击展开/收起' },
            h('span', { style: S.foldChevron }, props.open ? '▾' : '▸'), props.title),
          props.sub ? h('span', { style: S.sectionSub }, props.sub) : null,
          props.right || null),
        props.open ? h('div', { style: S.foldBody }, props.children) : null)
    }

    // Horizontal stacked bar + legend for per-turn / per-session compositions.
    function FeeBars(props) {
      const cats = Array.isArray(props.categories) ? props.categories : []
      const total = Number(props.totalCny) || 0
      const maxShow = 7
      let shown = cats.slice(0, maxShow)
      const rest = cats.slice(maxShow)
      if (rest.length) {
        shown = shown.concat([{
          label: `其他 ${rest.length} 类`,
          costCny: rest.reduce((n, c) => n + (Number(c.costCny) || 0), 0),
          sharePct: rest.reduce((n, c) => n + (Number(c.sharePct) || 0), 0),
          _rest: true,
          _items: rest,
        }])
      }
      const pctOf = (c) => Number(c.sharePct ?? (total > 0 ? ((Number(c.costCny) || 0) / total) * 100 : 0))
      const colorOf = (c) => (c._codex ? C.codex : callColor(c))
      return h('div', { style: S.chartCard },
        h('div', { style: S.chartHead },
          h('div', null,
            h('div', { style: S.chartTitle }, props.title),
            (props.tag || props.sub) ? h('div', { style: S.chartSub, display: 'flex', gap: '6px', alignItems: 'center', flexWrap: 'wrap' },
              props.tag ? h('span', { style: { ...S.pill, color: props.tagOn ? C.warn : C.secondary, borderColor: props.tagOn ? C.warn : C.border } }, props.tag) : null,
              props.sub ? h('span', null, props.sub) : null) : null),
          h('div', { style: S.chartTotal }, fmtCxMoney(total))),
        shown.length
          ? h('div', { style: S.bar }, ...shown.map((c, i) => {
              const share = pctOf(c)
              return h('div', { key: c.key || i, title: `${c.label} ${fmtMoney(c.costCny)} · ${share.toFixed(1)}%`, style: { ...S.barSeg, flexGrow: Math.max(0.6, Number(c.costCny) || 0), background: colorOf(c) } }, share >= 9 ? `${share.toFixed(0)}%` : '')
            }))
          : h('div', { style: S.empty }, props.empty || '还没有已计费的调用。'),
        shown.length
          ? h('div', { style: S.legend }, ...shown.map((c, i) => h('div', { key: i, style: S.legendRow },
              h('span', { style: { ...S.legendDot, background: colorOf(c, i) } }),
              h('span', { style: S.legendLabel }, c._rest ? `${c.label}：${c._items.map((x) => x.label).join('、')}` : c.label, c._codex ? '（原生调用）' : ''),
              h('span', { style: S.legendAmt }, fmtCxMoney(c.costCny)),
              h('span', { style: S.legendPct }, `${pctOf(c).toFixed(1)}%`))))
          : null,
        props.hint ? h('div', { style: S.formula }, props.hint) : null,
      )
    }

    // Horizontal bars by share (today composition: sessions + Codex).
    function ShareBars(props) {
      const parts = (Array.isArray(props.parts) ? props.parts : []).filter((x) => (Number(x.costCny) || 0) > 0)
      const total = Number(props.totalCny) || parts.reduce((n, x) => n + (Number(x.costCny) || 0), 0)
      const max = Math.max(...parts.map((x) => Number(x.costCny) || 0), 1e-9)
      return h('div', { style: S.chartCard },
        h('div', { style: S.chartHead },
          h('div', null, h('div', { style: S.chartTitle }, props.title), props.sub ? h('div', { style: S.chartSub }, props.sub) : null),
          h('div', { style: S.chartTotal }, fmtMoney(total))),
        parts.length
          ? h('div', { style: S.hbars }, ...parts.map((x, i) => {
              const v = Number(x.costCny) || 0
              const pct = total > 0 ? (v / total) * 100 : 0
              const w = Math.max(1.5, (v / max) * 100)
              return h('div', { key: i, style: S.hbarRow },
                h('div', { style: S.hbarLabel },
                  h('span', { style: S.hbarName, title: x.label }, x.label),
                  x.tag ? h('span', { style: S.pill }, x.tag) : null),
                h('div', { style: S.hbarTrack }, h('div', { style: { ...S.hbarFill, width: `${w}%`, background: x._codex ? C.codex : PALETTE[i % PALETTE.length] } })),
                h('div', { style: S.hbarRight }, `${fmtMoney(v)} · ${pct.toFixed(1)}%`))
            }))
          : h('div', { style: S.empty }, props.empty || '今天还没有花费记录。'),
        props.hint ? h('div', { style: S.formula }, props.hint) : null,
      )
    }

    // Donut: one arc per slice with an explicit color (never index-cycled).
    function Donut(props) {
      const parts = (Array.isArray(props.parts) ? props.parts : []).filter((p) => (Number(p.value) || 0) > 0)
      const total = Number(props.total) || parts.reduce((n, p) => n + (Number(p.value) || 0), 0)
      const size = Number(props.size) || 132
      const c = size / 2
      const R = c - 17
      const CIRC = 2 * Math.PI * R
      let acc = 0
      const segs = []
      parts.forEach((p, i) => {
        const frac = total > 0 ? (Number(p.value) || 0) / total : 0
        segs.push(h('circle', {
          key: String(p.key ?? i), cx: c, cy: c, r: R, fill: 'none', stroke: p.color, strokeWidth: size >= 120 ? 16 : 12,
          strokeDasharray: `${Math.max(0, frac * CIRC - 1)} ${CIRC}`, strokeDashoffset: -acc * CIRC,
          transform: `rotate(-90 ${c} ${c})`, 'data-slice': String(p.key ?? i),
        }))
        acc += frac
      })
      return h('div', { style: { ...S.donutBoxVar, width: `${size}px`, height: `${size}px` } },
        h('svg', { width: size, height: size, viewBox: `0 0 ${size} ${size}`, 'aria-label': props.ariaLabel || '花费占比' },
          h('circle', { cx: c, cy: c, r: R, fill: 'none', stroke: 'rgba(128,128,128,0.16)', strokeWidth: size >= 120 ? 16 : 12 }),
          ...segs),
        h('div', { style: { ...S.donutCenter, width: `${size}px`, height: `${size}px` } },
          h('div', { style: { ...S.donutVal, fontSize: size >= 120 ? '16px' : '13px' } }, props.centerValue),
          props.centerSub ? h('div', { style: S.donutSub }, props.centerSub) : null))
    }

    // Whole-round donut data: merge the billing buckets of every step, keep
    // the bucket colors used by each step's own pie, and absorb any leftover
    // round cost (rounding or steps without bucket details) into "其他未细分"
    // so the donut total always equals the round total shown in the header.
    function roundPartSlices(parts, roundTotal) {
      const map = new Map()
      for (const p of Array.isArray(parts) ? parts : []) {
        const bucket = String(p.bucket || p.key || 'other')
        const cur = map.get(bucket) || { key: bucket, bucket, label: p.label || bucket, costCny: 0 }
        cur.costCny += Number(p.costCny) || 0
        if (p.label) cur.label = p.label
        map.set(bucket, cur)
      }
      const merged = [...map.values()].filter((p) => p.costCny > 0)
        .sort((a, b) => b.costCny - a.costCny || a.label.localeCompare(b.label))
      const sum = merged.reduce((n, p) => n + p.costCny, 0)
      const target = Number(roundTotal) || 0
      if (target > sum + 1e-6) merged.push({ key: 'other', bucket: 'other', label: '其他未细分', costCny: target - sum })
      const total = Math.max(target, sum)
      return {
        total,
        parts: merged.map((p, i) => ({ key: p.key, label: p.label, value: p.costCny, color: bucketColor(p.bucket, i) })),
      }
    }

    // Per-turn spend (sidebar right pane + conversation tab):
    //   top donut    — the latest single step only (what it called + what it cost);
    //   bottom donut — whole round grouped by billing bucket (1..latest step, sidebar only);
    //   step list    — every step can be opened to show its own pie and tools.
    function StepSpend(props) {
      const live = props.live || {}
      const [openStep, setOpenStep] = useState(null)
      const steps = (live.turn && Array.isArray(live.turn.stepList) && live.turn.stepList.length ? live.turn.stepList : (live.session && live.session.recentSteps) || [])
      const isTurn = !!(live.turn && Array.isArray(live.turn.stepList) && live.turn.stepList.length)
      const total = isTurn ? (Number(live.turn.costCny) || 0) : steps.reduce((n, st) => n + (Number(st.costCny) || 0), 0)
      const current = currentStepChart(steps)
      const slices = current.slices
      const limit = props.limit || 36
      let round = null
      if (props.roundPie && isTurn) {
        const rawParts = Array.isArray(live.turn.parts) && live.turn.parts.length
          ? live.turn.parts
          : steps.flatMap((st) => Array.isArray(st.parts) ? st.parts : [])
        round = roundPartSlices(rawParts, total)
      }
      return h('div', { style: S.chartCard },
        h('div', { style: S.chartHead },
          h('div', null,
            h('div', { style: S.chartTitle }, current.current ? `当前步花费 · 第 ${current.stepNo} 步` : (props.title || '当前步花费')),
            h('div', { style: S.chartSub }, current.current
              ? `只统计当前最近已计费的单步（第 ${current.stepNo} 步）：${current.label} · ${fmtInt(current.calls)} 次调用`
              : '还没有已计费的当前步骤')),
          h('div', { style: S.chartTotal }, fmtCxMoney(current.total))),
        steps.length
          ? h('div', { style: S.donutWrap },
              h(Donut, { parts: slices, total: current.total, size: 132, centerValue: fmtCxMoney(current.total), centerSub: current.current ? `第 ${current.stepNo} 步` : '当前步骤', ariaLabel: '当前单步花费' }),
              slices.length
                ? h('div', { style: { ...S.legend, flex: '1 1 170px', minWidth: 0, maxHeight: '210px', overflowY: 'auto', paddingRight: '4px', 'data-current-step': String(current.stepNo) } }, ...slices.map((s) => h('div', { key: s.key, style: S.legendRow, 'data-step-part': s.key, title: `第 ${s.step} 步 · ${s.name} · ${fmtInt(s.calls)} 次` },
                    h('span', { style: { ...S.legendDot, background: s.color } }),
                    h('span', { style: S.legendLabel }, `第 ${s.step} 步 · ${s.name}`),
                    h('span', { style: S.legendAmt }, fmtCxMoney(current.total)),
                    h('span', { style: S.legendPct }, '100.0%'))))
                : h('div', { style: S.empty }, '当前步骤还没有可展示的已计费金额。'))
          : h('div', { style: S.empty }, '还没有可展示的步骤明细（会话日志里还没有已计费的助手调用）。'),
        props.roundPie && round
          ? h('div', { style: S.roundPie, 'data-round-pie': '1' },
              h('div', { style: S.roundPieHead },
                h('div', null,
                  h('div', { style: S.chartTitle }, '本轮整轮 · 计费桶构成'),
                  h('div', { style: S.chartSub }, isTurn ? `累计本轮第 1 至第 ${fmtInt(live.turn.steps ?? steps.length)} 步的全部已计费分桶，整轮合计与对话底部「本轮费用」一致。` : `汇总最近 ${Math.min(steps.length, limit)} 步的已计费分桶。`)),
                h('div', { style: S.chartTotal }, fmtRoundMoney(round.total))),
              round.parts.length
                ? h('div', { style: S.donutWrap },
                    h(Donut, { parts: round.parts, total: round.total, size: 132, centerValue: fmtRoundMoney(round.total), centerSub: '整轮构成', ariaLabel: '本轮整轮费用构成' }),
                    h('div', { style: { ...S.legend, flex: '1 1 170px', minWidth: 0 } }, ...round.parts.map((p) => h('div', { key: p.key, style: S.legendRow, 'data-round-part': p.key },
                      h('span', { style: { ...S.legendDot, background: p.color } }),
                      h('span', { style: S.legendLabel, title: p.label }, p.label),
                      h('span', { style: S.legendAmt }, fmtCxMoney(p.value)),
                      h('span', { style: S.legendPct }, round.total > 0 ? `${((p.value / round.total) * 100).toFixed(1)}%` : '0%')))))
                : h('div', { style: S.empty }, '本轮还没有返回计费桶明细（还没有已计费的助手调用）。'))
          : null,
        steps.length
          ? h('div', { style: S.steps }, ...steps.slice(0, limit).map((st, i) => {
              const rk = leafKeyOfClient(st)
              const g = { color: stepColor(st, i) }
              const sk = `${st.turn || 0}-${st.step || i}-${rk}`
              const open = openStep === sk
              const parts = (Array.isArray(st.parts) ? st.parts : []).filter((p) => (Number(p.costCny) || 0) > 0 || (Number(p.tokens) || 0) > 0)
              const stepTotal = Number(st.costCny) || 0
              const toolText = Array.isArray(st.tools) && st.tools.length ? ((st.label && st.label !== '模型回复') ? st.label : st.tools.join(' + ')) : (st.label || '模型回复')
              const stepHead = h('button', {
                type: 'button', style: S.stepToggle, 'aria-expanded': open ? 'true' : 'false',
                onClick: () => setOpenStep(open ? null : sk),
              },
                h('div', null,
                  h('span', { style: { ...S.stepTag, background: g ? g.color : callColor(st) } }),
                  h('b', null, toolText),
                  h('span', { style: { ...S.itemNote, marginLeft: '6px' } }, `${isTurn ? `第 ${st.step ?? '—'} 步` : `第 ${st.turn ?? '—'} 轮 · 第 ${st.step ?? '—'} 步`} · ${fmtInt(st.calls || 1)} 次`)),
                h('div', { style: S.stepAmt }, `${fmtCxMoney(stepTotal)} ${open ? '▾' : '▸'}`))
              const partsLine = parts.length ? h('div', { style: S.stepParts, 'data-step-parts': sk }, ...parts.map((p, pi) => h('span', { key: String(p.bucket || p.key || 'part') + '-' + pi, style: S.stepPart }, h('span', { style: { ...S.stepPartDot, background: bucketColor(p.bucket || p.key, pi) } }), (p.label || p.bucket || '计费') + ' ' + fmtCxMoney(p.costCny)))) : null
              const detailChildren = [
                h('div', { key: 'sum', style: S.itemNote }, `本次调用：${toolText} · 步骤合计 ${fmtCxMoney(stepTotal)}（${fmtInt(st.calls || 1)} 次）`),
              ]
              if (parts.length) {
                const partSlices = parts.map((p, pi) => ({ key: p.bucket || p.key || String(pi), label: p.label || p.bucket || '计费', value: Number(p.costCny) || 0, color: bucketColor(p.bucket || p.key, pi) }))
                const partLegend = parts.map((p, pi) => h('div', { key: `${p.bucket || p.key}-${pi}`, style: S.legendRow },
                  h('span', { style: { ...S.legendDot, background: bucketColor(p.bucket || p.key, pi) } }),
                  h('span', { style: S.legendLabel, title: p.label }, p.label),
                  h('span', { style: S.legendAmt }, fmtCxMoney(p.costCny)),
                  h('span', { style: S.legendPct }, stepTotal > 0 ? `${(((Number(p.costCny) || 0) / stepTotal) * 100).toFixed(1)}%` : '0%')))
                detailChildren.push(h('div', { key: 'pie', style: S.stepDetailRow },
                  h(Donut, { parts: partSlices, total: stepTotal, size: 104, centerValue: fmtCxMoney(stepTotal), centerSub: '本步', ariaLabel: `第 ${st.step ?? '—'} 步花费构成` }),
                  h('div', { style: { ...S.legend, flex: '1 1 170px', minWidth: 0 } }, ...partLegend)))
                detailChildren.push(h('div', { key: 'tok', style: S.formula }, `tokens：${parts.map((p) => `${p.label} ${fmtInt(p.tokens)}`).join(' · ')}`))
              } else {
                detailChildren.push(h('div', { key: 'empty', style: S.empty }, '该步没有返回更细的计费分桶。'))
              }
              return h('div', { key: sk },
                stepHead,
                partsLine,
                open ? h('div', { style: S.stepDetail, 'data-step-detail': sk }, ...detailChildren) : null)
            }))
          : null,
        props.hint ? h('div', { style: S.formula }, props.hint) : h('div', { style: S.formula }, '数据由插件根据 DSH 会话日志自行计算（只含已完成调用；正在流式生成的那一次在完成后才计入）。上方环图每一步单独一片，颜色与下方步骤列表的圆点一致；每步下方直接列出计费分桶，点开可查看该步自己的饼图。'))
    }

    function BalanceCard(props) {
      const b = props.balance || {}
      const burn = props.burn || {}
      const running = !!burn.running
      const available = !!(b.available && b.amountCny !== null && b.amountCny !== undefined && Number.isFinite(Number(b.amountCny)))
      const fmtBalance = (n) => {
        const v = Number(n) || 0
        const abs = Math.abs(v)
        return `¥${v.toFixed(abs > 0 && abs < 0.01 ? 4 : 2)}`
      }
      const fmtRate = (n) => `¥${Math.max(0, Number(n) || 0).toFixed(4)}/分`
      const fmtMinutes = (ms) => {
        const v = Math.max(0, Number(ms) || 0)
        if (!(v > 0)) return '—'
        const m = v / 60000
        return m < 1 ? '<1 分' : `${m.toFixed(1)} 分`
      }
      const fmtSpend = (n) => {
        const v = Math.max(0, Number(n) || 0)
        return `¥${v.toFixed(v > 0 && v < 1 ? 4 : 2)}`
      }
      const sessionRateOn = !!burn.sessionHasActivity
      const todayRateOn = !!burn.todayHasActivity
      const rows = [
        ['本轮', burn.turnCnyPerMin, running, burn.turnActiveMs, burn.turnCostCny, !!burn.turnHasActivity, '当前轮次：空闲时不显示实时速率，时长与花费保留最近一轮记录'],
        ['本会话', burn.sessionCnyPerMin, sessionRateOn, burn.sessionActiveMs, burn.sessionCostCny, sessionRateOn, '本会话活跃时段均值与累计时长，空闲时间不计入'],
        ['本日', burn.todayCnyPerMin, todayRateOn, burn.todayActiveMs, burn.todayCostCny, todayRateOn, '今日活跃时段均值与累计时长，空闲时间与重叠时段不计入'],
      ]
      return h('div', { style: S.balanceCard, 'data-balance-card': '1', 'data-running': running ? '1' : '0' },
        h('div', { style: S.balanceHead },
          h('div', { style: S.balanceLabel }, '当前余额'),
          h('span', { style: { ...S.burnBadge, color: running ? C.good : C.secondary, borderColor: running ? C.good : C.border } }, running ? '运行中' : '空闲')),
        h('div', { style: available ? S.balanceValue : S.balanceValueMuted, 'data-balance-value': '1' }, available ? fmtBalance(b.amountCny) : '暂不可用'),
        h('div', { style: S.balanceSub }, available
          ? '账户可用余额（含赠金）'
          : '当前环境没有返回可用余额，不影响费用统计。'),
        h('div', { style: S.burnBox },
          h('div', { style: S.burnTitleRow },
            h('div', { style: S.balanceLabel }, '每分钟消耗'),
            h('span', { style: S.balanceSub }, running ? '本轮实时 · 会话/日为活跃均值' : '本轮空闲 · 会话/日为活跃均值')),
          h('div', { style: S.burnGrid }, ...rows.map(([label, value, on, ms, costVal, hasActivity, hint]) => h('div', { key: label, style: S.burnCell, 'data-burn': label, title: hint },
            h('span', { style: S.burnLabel }, label),
            h('b', { style: S.burnValue }, on ? fmtRate(value) : '—'),
            h('span', { style: S.burnMeta }, `运行 ${hasActivity ? fmtMinutes(ms) : '—'}`),
            h('span', { style: S.burnMeta }, `花费 ${hasActivity || Number(costVal) > 0 ? fmtSpend(costVal) : '—'}`)))),
          h('div', { style: S.balanceSub }, '本轮空闲时仅隐藏实时速率。运行时长按活跃时段累计，空闲时间不计入；花费为该范围对应的已计费金额。')))
    }

    // Waterfall: one stacked bar (saved segments + actual) followed by itemized steps.
    function WaterfallCard(props) {
      const wf = props.wf || { baselineCny: 0, actualCny: 0, totalSavedCny: 0, steps: [], self: null }
      const steps = Array.isArray(wf.steps) ? wf.steps : []
      const baseline = Math.max(0, Number(wf.baselineCny) || 0)
      const actual = Math.max(0, Number(wf.actualCny) || 0)
      const saved = Math.max(0, Number(wf.totalSavedCny) || 0)
      const [closedDetail, setClosedDetail] = useState({})
      const segs = []
      steps.forEach((st, i) => segs.push({ key: `s-${st.key}`, label: st.label, value: Number(st.savedCny) || 0, kind: 'saved', color: SAVED_PALETTE[i % SAVED_PALETTE.length] }))
      segs.push({ key: 'actual', label: props.actualLabel || '实际花费', value: actual, kind: 'actual', color: C.accent })
      return h('div', { style: S.chartCard },
        h('div', { style: S.chartHead },
          h('div', null, h('div', { style: S.chartTitle }, props.title), props.sub ? h('div', { style: S.chartSub }, props.sub) : null),
          h('div', { style: { ...S.chartTotal, color: C.good } }, `优化收益 ${fmtMoney(saved)}`)),
        baseline > 0
          ? h('div', { style: S.stackBar }, ...segs.map((sg) => {
              const pct = baseline > 0 ? (sg.value / baseline) * 100 : 0
              return h('div', { key: sg.key, title: `${sg.label} ${fmtMoney(sg.value)} · ${pct.toFixed(1)}%`, style: { ...S.stackSeg, flexGrow: Math.max(0.0001, sg.value), background: sg.color, minWidth: sg.value > 0 ? '3px' : '0px' } }, pct >= 7 ? `${sg.kind === 'actual' ? '实际 ' : '−'}${pct.toFixed(0)}%` : '')
            }))
          : h('div', { style: S.empty }, props.empty || '暂时没有可拆分的费用。'),
        baseline > 0
          ? h('div', { style: S.stackLegend },
              h('span', { style: { ...S.chip, fontWeight: 650 } }, `原本可能 ${fmtMoney(baseline)}`),
              h('span', { style: { color: C.secondary } }, '→'),
              ...steps.map((st) => h('span', { key: `l-${st.key}`, style: { ...S.chip, color: C.good, borderColor: 'rgba(76,175,125,0.45)' } }, `− ${st.label} ${fmtMoney(st.savedCny)}`)),
              h('span', { style: { color: C.secondary } }, '→'),
              h('span', { style: { ...S.chip, borderColor: C.accent, fontWeight: 650 } }, `实际 ${fmtMoney(actual)}`))
          : null,
        steps.length
          ? h('div', { style: S.steps }, ...steps.map((st, i) => {
              const detailClosed = !!closedDetail[st.key]
              return h('div', { key: `d-${st.key}`, style: S.stepRow },
                h('div', { style: { gridColumn: '1 / -1', display: 'flex', gap: '8px', alignItems: 'baseline', justifyContent: 'space-between', flexWrap: 'wrap' } },
                  h('div', { style: { display: 'flex', gap: '6px', alignItems: 'center', flexWrap: 'wrap', minWidth: 0 } },
                    h('span', { style: { ...S.stepTag, background: SAVED_PALETTE[i % SAVED_PALETTE.length] } }),
                    h('b', null, st.label),
                    h('span', { style: { ...S.pill, color: st.auto ? C.good : C.warn, borderColor: st.auto ? C.good : C.warn } }, st.auto ? '自动' : '手动/需配合'),
                    st.estimated ? h('span', { style: { ...S.pill, color: C.warn, borderColor: C.warn } }, '预计') : null,
                    st.scope ? h('span', { style: S.pill }, st.scope) : null,
                    h('button', { type: 'button', style: S.buttonMini, onClick: () => setClosedDetail((m) => ({ ...m, [st.key]: !m[st.key] })) }, detailClosed ? '展开明细' : '收起明细')),
                  h('div', { style: S.stepAmt }, h('b', { style: { color: C.good } }, `− ${fmtMoney(st.savedCny)}`), h('span', { style: { ...S.itemNote, marginLeft: '8px' } }, `${fmtMoney(st.fromCny)} → ${fmtMoney(st.toCny)}`))),
                detailClosed ? null : h('div', { style: { gridColumn: '1 / -1', display: 'flex', flexDirection: 'column', gap: '2px' } },
                  h('div', { style: S.itemNote }, `归因：${st.owner || '—'} · 减少基线的 ${(Number(st.sharePct) || 0).toFixed(1)}%`),
                  st.explain ? h('div', { style: S.explain }, st.explain) : null,
                  st.how ? h('div', { style: S.formula }, `算法：${st.how}`) : null))
            }))
          : h('div', { style: S.itemNote }, props.empty || '本时段没有插件优化收益可拆（或花费为 0）。'),
        wf.self ? h('div', { style: S.itemNote }, `本插件自身：运行成本 ${fmtMoney(wf.self.costCny)} · 减少费用 ${fmtMoney(wf.self.savedCny)}。${wf.self.explain || ''}`) : null,
      )
    }

    // Bar chart for opportunities / long-term items (before → after, saved).
    function ItemBars(props) {
      const items = Array.isArray(props.items) ? props.items : []
      if (!items.length) return h('div', { style: S.empty }, props.empty || '当前没有可估计的下一步优化机会。')
      const max = Math.max(...items.map((it) => Number(it.savedCny) || 0), 1e-9)
      return h('div', { style: S.chartCard },
        ...items.map((it, i) => h('div', { key: it.key || i, style: { ...S.oppItem, borderTop: i ? `1px solid ${C.border}` : 'none', paddingTop: i ? '10px' : 0 } },
          h('div', { style: { display: 'flex', gap: '8px', justifyContent: 'space-between', alignItems: 'baseline', flexWrap: 'wrap' } },
            h('div', { style: { display: 'flex', gap: '6px', alignItems: 'center', flexWrap: 'wrap', minWidth: 0 } },
              h('b', null, it.label),
              h('span', { style: { ...S.pill, color: C.warn, borderColor: C.warn } }, props.pill || '机会'),
              it.scope ? h('span', { style: S.pill }, it.scope) : null,
              it.horizon === 'long' ? h('span', { style: S.pill }, '长期') : null),
            h('div', { style: { fontVariantNumeric: 'tabular-nums', whiteSpace: 'nowrap' } },
              h('b', { style: { color: C.good, fontSize: '15px' } }, `${props.verb || '优化'} ${fmtMoney(it.savedCny)}`),
              h('span', { style: { ...S.itemNote, marginLeft: '8px' } }, `优化率 ${(Number(it.ratePct) || 0).toFixed(1)}%`))),
          h('div', { style: S.hbarTrack }, h('div', { style: { ...S.hbarFill, width: `${Math.max(1.5, ((Number(it.savedCny) || 0) / max) * 100)}%`, background: props.color || C.warn } })),
          h('div', { style: { display: 'flex', gap: '6px', flexWrap: 'wrap', alignItems: 'center' } },
            h('span', { style: S.chip }, `优化前 ${fmtMoney(it.beforeCny)}`),
            h('span', { style: { color: C.secondary } }, '→'),
            h('span', { style: S.chip }, `优化后 ${fmtMoney(it.afterCny)}`),
            h('span', { style: { ...S.chip, color: C.good } }, `减少费用 ${fmtMoney(it.savedCny)}`)),
          it.explain ? h('div', { style: S.explain }, it.explain) : null,
          it.how ? h('div', { style: S.formula }, `算法：${it.how}`) : null,
          h('div', { style: S.itemNote }, `归因：${it.owner || '—'}`)))
      )
    }

    function AutoPanel(props) {
      const a = props.auto
      if (!a) return h('div', { style: S.empty }, '自动优化状态不可用。')
      const st = props.settings || {}
      const t = a.totals || {}
      const acts = Array.isArray(a.actions) ? a.actions : []
      const on = !!a.enabled
      const diag = a.diag
      const eff = (k) => on && st[k] !== false
      const flag = (label, isOn) => h('span', { style: { ...S.pill, color: isOn ? C.good : C.secondary, borderColor: isOn ? C.good : C.border } }, `${label}：${isOn ? '开' : '关'}`)
      return h('div', { style: S.chartCard },
        h('div', { style: S.chartHead },
          h('div', null,
            h('div', { style: { ...S.chartTitle, display: 'flex', gap: '8px', alignItems: 'center', flexWrap: 'wrap' } }, '自动优化',
              h('span', { style: { ...S.pill, color: on ? C.good : C.secondary, borderColor: on ? C.good : C.border } }, on ? '运行中' : '已关闭'),
              h('span', { style: S.pill }, 'dsh-cost-radar 自执行')),
            h('div', { style: S.chartSub }, `每 ${Math.round((a.thresholds?.pruneEveryMs || 30000) / 1000)} 秒检查一次；上下文压力 ≥ ${Math.round((a.thresholds?.compactPct || 0.85) * 100)}% 且会话空闲时尝试自动压缩`)),
          h('div', { style: { ...S.chartTotal, fontSize: '16px', color: on ? C.good : C.secondary } }, on ? '自动运行' : '已暂停')),
        h('div', { style: { display: 'flex', gap: '6px', flexWrap: 'wrap' } },
          flag('自动修剪超大工具结果', eff('autoPrune')),
          flag('自动压缩上下文', eff('autoCompact')),
          flag('收尾前检查', eff('autoPromptReview')),
          flag('无效调用拦截', eff('autoCallGuard'))),
        h('div', { style: S.autoTotals },
          h('div', { style: S.autoStat },
            h('div', { style: S.cardTitle }, '已修剪超大工具结果'),
            h('div', { style: S.autoStatVal }, `${fmtInt(t.pruneRuns || 0)} 次 · ${fmtInt(t.prunedBlocks || 0)} 条`),
            h('div', { style: S.itemNote }, `释放 ${fmtInt(t.charsRemoved || 0)} 字符 ≈ ${fmtTok(t.tokensSaved || 0)} tokens（按 4 字符 ≈ 1 token 估算）`)),
          h('div', { style: S.autoStat },
            h('div', { style: S.cardTitle }, '自动压缩上下文'),
            h('div', { style: S.autoStatVal }, `${fmtInt(t.compactOk || 0)} / ${fmtInt(t.compactAttempts || 0)} 次成功`),
            h('div', { style: S.itemNote }, '由当前预设的压缩策略决定是否执行；被拒绝时记录并进入冷却')),
          h('div', { style: S.autoStat },
            h('div', { style: S.cardTitle }, '拦截无效 / 重复工具调用'),
            h('div', { style: S.autoStatVal }, `${fmtInt(t.guardBlocks || 0)} 次 · 减少费用约 ${fmtMoney(t.guardSavedCny || 0)}`),
            h('div', { style: S.itemNote }, '空命令直接拦截；只读工具第 2 次、其他工具第 3 次以完全相同的参数连续调用时拦截（未执行）')))
        , acts.length
          ? h('div', { style: S.steps }, ...acts.slice(0, 12).map((x, i) => h('div', { key: i, style: { ...S.actionRow, borderTop: i ? `1px solid ${C.border}` : 'none' } },
              h('span', { style: S.actionTime }, shortTime(x.at)),
              h('span', { style: S.actionSess, title: x.sessionId }, String(x.sessionId || '').replace(/^session-/, '').slice(0, 8)),
              h('div', null, h('div', null, h('span', { style: S.okDot(x.ok) }), h('b', null, x.label), x.ok ? null : h('span', { style: { ...S.pill, color: C.warn, borderColor: C.warn, marginLeft: '6px' } }, '未执行')),
                h('div', { style: S.itemNote }, x.detail)),
              h('span', { style: { ...S.itemNote, textAlign: 'right', whiteSpace: 'nowrap' } }, x.kind === 'prune' && x.ok ? `−${fmtTok(x.tokensSaved)} tok` : (x.kind === 'compact' ? (x.ok ? '已压缩' : '跳过') : (x.kind === 'guard' && x.ok ? `≈减少费用 ${fmtMoney(x.avoidedCny || 0)}` : ''))))))
          : h('div', { style: S.empty },
              on
                ? `目前没有需要自动处理的项。${diag ? `已探测到：工具结果整理 ${diag.hasPruner ? '可用' : '不可用'} · 自动压缩 ${diag.hasCompaction ? '可用' : '不可用'} · 调用拦截 ${diag.hasToolGuard ? '已启用' : '未启用'} · 收尾前检查 ${diag.hasPromptReview ? '已启用' : '未启用'}${diag.hasSession ? '' : ' · 会话对象未暴露'}` : ''}`
                : '自动优化已关闭，可在上方设置里重新开启。'),
        a.lastError ? h('div', { style: S.itemNote }, `最近一次自动优化提示：${a.lastError}`) : null,
        h('div', { style: S.formula }, '自动优化通过 DSH 提供的能力执行：整理过大的历史工具结果，在会话空闲且上下文压力达到阈值时压缩上下文，在调用前拦截空命令与连续相同参数调用。以上动作不调用模型，每条记录都会显示在上方列表中。'))
    }

    function SettingsPanel(props) {
      const [draft, setDraft] = useState(props.settings || {})
      const [saving, setSaving] = useState(false)
      const [msg, setMsg] = useState('')
      useEffect(() => { setDraft(props.settings || {}) }, [props.settings && JSON.stringify(props.settings)])
      const set = (k, v) => setDraft((d) => ({ ...d, [k]: v }))
      const save = () => {
        setSaving(true); setMsg('')
        fetch(SETTINGS_ROUTE, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(draft) })
          .then((r) => r.json().then((b) => ({ ok: r.ok, b })))
          .then(({ ok, b }) => {
            if (!ok || !b?.ok) { setMsg(`保存失败：${b?.error || '未知错误'}`); return }
            setMsg(b.persisted === false ? '已生效但写入磁盘失败（仅本次运行有效）' : '已保存并立即生效')
            props.onSaved?.(b.settings || draft)
          })
          .catch((e) => setMsg(`保存失败：${String(e?.message || e)}`))
          .finally(() => setSaving(false))
      }
      const CB = (key, label, hint) => h('label', { style: S.setRow, key },
        h('input', { type: 'checkbox', checked: draft[key] !== false, onChange: (e) => set(key, e.target.checked) }),
        h('span', { style: { fontWeight: 600 } }, label),
        h('span', { style: S.itemNote }, hint))
      return h('div', { style: S.settings },
        h('div', { style: { display: 'flex', gap: '8px', alignItems: 'center', flexWrap: 'wrap', justifyContent: 'space-between' } },
          h('b', { style: { fontSize: '13.5px' } }, 'DSH Cost Radar · 设置'),
          h('button', { type: 'button', style: S.buttonMini, onClick: props.onClose }, '收起设置')),
        CB('autoOptimize', '总开关：自动优化', '关闭后，以下整理、压缩、收尾检查与无效调用拦截全部暂停'),
        CB('autoPrune', '自动修剪超大工具结果', '达到阈值的工具结果做可逆裁剪，减少缓存重读'),
        CB('autoCompact', '自动压缩上下文', '上下文压力 ≥ 阈值且会话空闲时调用官方压缩；被预设拒绝即跳过'),
        CB('autoPromptReview', '收尾前检查', '在会话收尾前检查是否出现无效或重复调用，帮助减少不必要的步骤；不调用模型，可随时关闭'),
        CB('autoCallGuard', '无效调用拦截', '空命令立即拦截；相同工具+相同参数连续调用：只读第 2 次、其他第 3 次直接拒绝执行'),
        h('label', { style: S.setRow },
          h('span', { style: { fontWeight: 600 } }, '自动压缩触发阈值'),
          h('select', { style: S.select, value: String(draft.autoCompactPct ?? 0.85), onChange: (e) => set('autoCompactPct', Number(e.target.value)) },
            ...[0.6, 0.7, 0.75, 0.8, 0.85, 0.9, 0.95].map((v) => h('option', { key: v, value: String(v) }, `上下文压力 ≥ ${Math.round(v * 100)}%`)))),
        h('div', { style: { display: 'flex', gap: '8px', alignItems: 'center', flexWrap: 'wrap' } },
          h('button', { type: 'button', style: S.buttonPrimary, onClick: save, disabled: saving }, saving ? '保存中…' : '保存设置'),
          msg ? h('span', { style: { ...S.itemNote, color: msg.startsWith('保存失败') ? C.danger : C.good } }, msg) : null),
        h('div', { style: S.formula }, '设置保存在本机 DSH 数据目录的 storages/dsh-cost-guard/settings.json；仅影响 DSH Cost Radar 自身的自动优化，不修改其他插件的设置或数据。'))
    }

    // Merge Codex native usage into the tool/category composition as its own slice.
    function mergeCodexCats(cats, codexCny, options = {}) {
      const list = (Array.isArray(cats) ? cats : []).map((c) => ({ ...c })).filter((c) => (Number(c.costCny) || 0) > 0)
      if ((Number(codexCny) || 0) > 0) {
        list.push({ label: 'Codex 原生调用', costCny: Number(codexCny) || 0, calls: options.codexCalls || 0, _codex: true })
      }
      list.sort((a, b) => (Number(b.costCny) || 0) - (Number(a.costCny) || 0))
      const ci = list.findIndex((c) => c._codex)
      if (ci > 5) { const [c] = list.splice(ci, 1); list.splice(5, 0, c) }
      const total = list.reduce((n, c) => n + (Number(c.costCny) || 0), 0)
      for (const c of list) c.sharePct = total > 0 ? ((Number(c.costCny) || 0) / total) * 100 : 0
      return { list, total }
    }

    function useGuardData(sessionId, tickKey) {
      const [data, setData] = useState(null)
      const [error, setError] = useState('')
      const [note, setNote] = useState('')
      const [loading, setLoading] = useState(false)
      const dataRef = useRef(null)
      dataRef.current = data
      useEffect(() => {
        let alive = true
        let timer = null
        const id = sessionId || 'auto'
        const tick = () => {
          setLoading(true)
          fetch(`${ROUTE}?id=${encodeURIComponent(id)}`, { cache: 'no-store' })
            .then((r) => r.json().then((body) => ({ ok: r.ok, status: r.status, body })))
            .then(({ ok, status, body }) => {
              if (!alive) return
              if (!ok || !body?.ok) {
                if (status === 409) { setNote(body?.error || '等待会话开始计费'); setError('') } else setError(body?.error || '读取失败')
                return
              }
              setData(body); setError(''); setNote('')
            })
            .catch((e) => { if (alive) setError(String(e?.message || e)) })
            .finally(() => {
              if (!alive) return
              setLoading(false)
              const open = !!(dataRef.current?.live?.turnOpen)
              timer = setTimeout(tick, open ? POLL_OPEN_MS : POLL_MS)
            })
        }
        tick()
        const onRefresh = () => { if (alive) tick() }
        try { window.addEventListener('dsh-cost-guard:refresh', onRefresh) } catch { /* ignore */ }
        return () => { alive = false; if (timer) clearTimeout(timer); try { window.removeEventListener('dsh-cost-guard:refresh', onRefresh) } catch { /* ignore */ } }
      }, [sessionId, tickKey])
      return { data, error, note, loading, setData, setTickKey: () => setTickKey((k) => k + 1) }
    }

    function CostGuardSidebar(props) {
      const sid = String(props.sessionId || (props.session && (props.session.id || props.session.sessionId)) || props.activeSessionId || '')
      const [tick, setTick] = useState(0)
      const g = useGuardData(sid, tick)
      const data = g.data
      const live = data?.live
      const wf = data?.waterfalls?.session
      return h('div', { style: S.sidePanel, 'data-dsh-cost-guard-sidebar': '1' },
        h('div', { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px' } },
          h('b', { style: { fontSize: '14px' } }, '费用'),
          h('div', { style: { display: 'flex', gap: '6px', alignItems: 'center' } },
            h('button', { type: 'button', style: S.buttonMini, onClick: () => exportReport(data, sid), disabled: !data, title: '导出本会话完整费用报表（JSON）' }, '导出'),
            h('button', { type: 'button', style: S.buttonMini, onClick: g.setTickKey, disabled: g.loading }, g.loading ? '刷新中…' : '刷新'))),
        g.error ? h('div', { style: S.error }, `读取失败：${g.error}`) : null,
        !data && !g.error ? h('div', { style: S.empty }, g.note ? `等待会话开始计费…` : '正在读取…') : null,
        data ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: '10px' } },
          h(BalanceCard, { balance: data.balance, burn: data.burn }),
          h(StepSpend, {
            live: live || {},
            title: '当前单步花费',
            limit: 20,
            roundPie: true,
            hint: '上方「当前单步花费」环图只统计最近一个已计费步骤：显示该步做了什么调用与消耗金额；下方「本轮整轮」环图按计费桶累计本轮第 1 至第 N 步的全部费用（输入 / 缓存读取 / 缓存写入 / 输出 / 推理）。再下方列出每一步的计费分桶；点任意一步可展开该步自己的饼图与工具。',
          }),
          wf ? h('div', { style: { ...S.chartCard, padding: '10px 12px', gap: '6px' } },
            h('div', { style: S.chartHead },
              h('div', { style: S.chartTitle }, '本对话优化收益（插件）'),
              h('div', { style: { ...S.chartTotal, fontSize: '16px', color: C.good } }, fmtMoney(wf.totalSavedCny))),
            wf.steps?.length ? h('div', { style: S.legend }, ...wf.steps.map((st, i) => h('div', { key: st.key, style: S.legendRow },
              h('span', { style: { ...S.legendDot, background: SAVED_PALETTE[i % SAVED_PALETTE.length] } }),
              h('span', { style: S.legendLabel, title: st.label }, st.label),
              h('span', { style: S.legendAmt, color: C.good }, `−${fmtMoney(st.savedCny)}`),
              h('span', { style: S.legendPct }, `${(Number(st.sharePct) || 0).toFixed(0)}%`)))) : null,
            h('div', { style: { ...S.itemNote, display: 'flex', justifyContent: 'space-between', gap: '8px', flexWrap: 'wrap' } },
              h('span', null, `实际 ${fmtMoney(wf.actualCny)} · 原本可能 ${fmtMoney(wf.baselineCny)}`),
              h('span', null, `已装插件 ${data.auto?.enabled === false ? '自动已暂停' : '自动优化运行中'}`))) : null,
          data.auto ? h('div', { style: { ...S.itemNote, lineHeight: 1.5 } },
            `自动已拦截 ${fmtInt(data.auto.totals?.guardBlocks || 0)} 次 · 减少费用约 ${fmtMoney(data.auto.totals?.guardSavedCny || 0)}；已修剪 ${fmtInt(data.auto.totals?.pruneRuns || 0)} 次 · 自动压缩 ${fmtInt(data.auto.totals?.compactOk || 0)} 次。完整设置请在「DSH Cost Radar」页签右上角打开。`) : null,
          h('div', { style: S.formula }, '只读本地估算（插件按 DSH 会话日志自算）；不修改会话内容。')
        ) : null)
    }

    function CostGuardPanel(props) {
      const sessionId = String(props.sessionId || '')
      const [tickKey, setTickKey] = useState(0)
      const g = useGuardData(sessionId, tickKey)
      const data = g.data
      const error = g.error
      const loading = g.loading
      const [showSettings, setShowSettings] = useState(false)
      const [closed, setClosed] = useState({ today: true, codex: true, manual: true, plugins: true, auto: true, tips: true })
      const fold = (k) => ({ open: !closed[k], onToggle: () => setClosed((c) => ({ ...c, [k]: !c[k] })) })
      const refresh = () => {
        setTickKey((k) => k + 1)
        try { window.dispatchEvent(new Event('dsh-cost-guard:refresh')) } catch { /* ignore */ }
      }
      const children = []
      children.push(h('div', { style: S.header, key: 'hd' },
        h('div', { style: S.titleWrap },
          h('h2', { style: S.title }, 'DSH Cost Radar · 实时费用、费用瀑布与自动优化'),
          h('div', { style: S.sub }, `本对话 · ${sessionId || '（未选择会话）'}`)),
        h('div', { style: { display: 'flex', gap: '8px', alignItems: 'center', flexWrap: 'wrap' } },
          h('button', { type: 'button', style: S.button, onClick: () => exportReport(data, sessionId), disabled: !data, title: '导出本会话完整费用报表（JSON）' }, '导出报表'),
          h('button', { type: 'button', style: S.button, onClick: () => setShowSettings((v) => !v) }, showSettings ? '收起设置' : '设置'),
          h('button', { type: 'button', style: S.button, onClick: refresh, disabled: loading }, loading ? '刷新中…' : '刷新'))))

      if (error) children.push(h('div', { style: S.error, key: 'err' }, `读取失败：${error}`, h('button', { type: 'button', style: S.button, onClick: refresh }, '重试')))

      if (data && showSettings) {
        children.push(h(SettingsPanel, { key: 'settings', settings: data.settings || {}, onClose: () => setShowSettings(false), onSaved: (next) => { g.setData((d) => (d ? { ...d, settings: next } : d)); refresh() } }))
      }

      if (data) {
        const p = data.prediction
        const s = data.session
        const live = data.live || { available: false, turnOpen: false, session: { costCny: 0, categories: [], totalCalls: 0, totalSteps: 0, recentSteps: [] }, turn: { costCny: 0, calls: 0, steps: 0, categories: [], hasData: false, stepList: [] }, hint: '' }
        const wf = data.waterfall || { baselineCny: data.today.totalCny, actualCny: data.today.totalCny, totalSavedCny: 0, steps: [], self: null }
        const wfs = data.waterfalls || { session: { baselineCny: 0, actualCny: 0, totalSavedCny: 0, steps: [], self: null }, day: wf }
        const cx = data.codex || { matched: false, total: { costCny: 0, calls: 0 } }
        const statusText = { normal: '在同类历史区间内', 'above-median': '已超同类中位', 'over-p75': '已超同类 P75' }[p.status] || ''
        const turnOpen = !!live.turnOpen
        const turnNo = live.turn?.number ?? live.lastTurn

        const quantified = (data.pluginAudit?.items || []).filter((x) => x.status === 'quantified').map((x) => x.label)
        const auditNote = quantified.length
          ? `费用瀑布只统计这台电脑实际安装且可量化的优化（${quantified.join('、')}），不把未安装插件、平台自动缓存命中与峰谷价差计为优化收益。`
          : '费用瀑布只统计这台电脑实际安装且可量化的优化；当前没有检测到能带来可量化优化收益的已装插件，因此优化收益为 ¥0，未安装插件、平台自动缓存命中与峰谷价差均不计入。'
        children.push(h('div', { style: S.note, key: 'note' }, `金额由插件根据本机会话日志与本机价格表在本地计算：每完成一次调用即计入本轮，上下文占用按 DSH 口径。${auditNote} Codex 原生调用作为独立类别并入本会话与今日构成。金额均为本地估算，带「预计」的项是假设性对照，不是账单。`))

        children.push(h('div', { style: S.cards, key: 'cards' },
          h(Card, {
            title: `本轮消耗（${turnOpen ? `思考中 · 第 ${turnNo ?? '—'} 轮` : `空闲${turnNo ? ` · 第 ${turnNo} 轮` : ''}`}）`,
            value: fmtRoundMoney(live.turn?.costCny),
            meta: [`已计费 ${fmtInt(live.turn?.calls)} 次 · ${fmtInt(live.turn?.steps)} 步`, turnOpen ? '进行中：每完成一次调用即入账（约 5 秒刷新）' : (live.turn?.hasData ? '当前空闲，显示最近一轮已计费消耗' : '当前空闲，本轮还没有已计费调用')],
          }),
          h(Card, { title: '已花费（本对话）', value: fmtMoney(p.spentTotal), meta: [`今日 ${fmtMoney(p.spentToday)} · ${fmtInt(s.calls)} 批调用`, `${p.type.label}${statusText ? ` · ${statusText}` : ''}`] }),
          h(Card, { title: '上下文占用（DSH 口径）', value: s.contextPct === null || s.contextPct === undefined ? '—' : fmtPct(s.contextPct), meta: s.contextWindow > 0 ? [`${fmtInt(s.contextUsed)} / ${fmtInt(s.contextWindow)} tokens${s.contextRaw > s.contextUsed ? `（原始对话体积 ${fmtInt(s.contextRaw)}）` : ''}`, s.contextPct >= 65 ? '偏高：建议先压缩/新开会话' : s.contextPct >= 50 ? '接近提醒线' : '健康'] : ['暂无上下文快照', '开始对话后自动出现'] }),
          h(Card, { title: '今日合计（DSH + Codex）', value: fmtMoney(data.today.totalCny), meta: [`DSH ${fmtMoney(data.today.dshCny)} + Codex ${fmtMoney(data.today.codexCny)}`, `复核/管理 ${fmtMoney(data.today.leadCny)} · 失败 ${fmtMoney(data.today.failedCny)}（${fmtInt(data.today.failedCalls)} 次）`] }),
        ))

        // ---- 实时消耗：本轮 + 本会话构成（含 Codex） ----
        children.push(h(Fold, { key: 'secLive', title: '实时消耗', sub: '思考中逐次入账 · 工具类别已并入 Codex 原生调用', ...fold('live') },
          h('div', { style: S.grid2 },
            live.available
              ? h(FeeBars, {
                  key: 'turnBars',
                  title: turnNo ? `本轮消耗 · 第 ${turnNo} 轮` : '本轮消耗',
                  tag: turnOpen ? '思考中' : '空闲',
                  tagOn: turnOpen,
                  sub: `已计费 ${fmtInt(live.turn.calls)} 次 · ${fmtInt(live.turn.steps)} 步`,
                  totalCny: live.turn.costCny,
                  categories: live.turn.categories,
                  empty: turnOpen ? '思考中：本轮还没有已计费的调用，完成后会自动入账。' : '当前空闲，最近一轮还没有已计费的调用。',
                  hint: live.hint || '本轮消耗来自插件自算的会话日志账单（只算已落账调用）；流式生成中的当前调用完成后才计入。',
                })
              : h('div', { style: S.empty, key: 'turnBars' }, '实时费用明细暂不可用（还没有读取到本会话的对话日志）。'),
            (() => {
              const merged = mergeCodexCats(live.available ? live.session.categories : [], cx.matched ? cx.total.costCny : 0, { codexCalls: cx.total?.calls || 0 })
              const sessSub = live.available ? `${fmtInt(live.session.totalCalls)} 次 DSH 调用 · ${fmtInt(live.session.totalSteps)} 步` : 'DSH 轨迹不可用'
              return merged.list.length
                ? h(FeeBars, {
                    key: 'sessionBars',
                    title: '本会话费用构成（含 Codex）',
                    sub: cx.matched ? `${sessSub} · Codex 记账 ${fmtInt(cx.total.calls)} 批` : sessSub,
                    totalCny: merged.total,
                    categories: merged.list,
                    empty: '本会话还没有已计费的调用。',
                    hint: `DSH 部分由插件按会话日志与价格表计算；Codex 部分来自 dsh-codexserver-cost-bridge 的会话归因（共 ${fmtInt(cx.total?.calls || 0)} 批）。`,
                  })
                : h(FeeBars, { key: 'sessionBars', title: '本会话费用构成（含 Codex）', sub: sessSub, totalCny: 0, categories: [], empty: '本会话还没有已计费的调用。', hint: 'DSH 与 Codex 都没有已记账的调用。' })
            })(),
          ),
          h(StepSpend, { live, title: '逐步花费 · 每步调用', limit: 14 })))

        // ---- 费用瀑布（本对话 / 整天） ----
        children.push(h(Fold, { key: 'secWf', title: '费用瀑布', sub: '原本可能 → 逐项减少费用 → 实际花费', ...fold('wf') },
          h('div', { style: S.grid2 },
            h(WaterfallCard, { key: 'wfSession', wf: wfs.session, title: '本对话费用瀑布', sub: '只看这一个会话：原本可能 = 本对话实际花费 + 本机已安装且可量化的插件在本对话带来的优化收益（未安装的插件不计）', actualLabel: '实际花费（本对话）', empty: '本对话没有可量化的本机插件优化收益（或花费为 0），暂时画不出瀑布。' }),
            h(WaterfallCard, { key: 'wfDay', wf: wfs.day, title: '整天费用瀑布（今日）', sub: '看今天全天（DSH + Codex 全部会话）：原本可能 = 今日合计 + 本机已安装且可量化的插件今日优化收益（未安装的插件不计）', actualLabel: '实际花费（今日合计）', empty: '今天还没有可量化的本机插件优化收益或花费。' }))))

        // ---- 今日花费构成（按会话 & Codex） ----
        children.push(h(Fold, { key: 'secToday', title: '今日花费构成（按会话 & Codex）', sub: 'DSH 各会话 + Codex 原生调用', ...fold('today') },
          (() => {
            const todayParts = []
            const top = Array.isArray(data.today.sessions) ? data.today.sessions : []
            let listedDsh = 0
            for (const ts of top.slice(0, 6)) {
              const v = Number(ts.costCny) || 0
              if (v > 0) { todayParts.push({ label: ts.title || ts.id, costCny: v, tag: ts.typeLabel || '' }); listedDsh += v }
            }
            const restDsh = Math.max(0, (Number(data.today.dshCny) || 0) - listedDsh)
            if (restDsh > 1e-6) todayParts.push({ label: '其他 DSH 会话', costCny: restDsh, tag: 'DSH' })
            if ((Number(data.today.codexCny) || 0) > 1e-6) todayParts.push({ label: 'Codex 原生调用（今日全部会话）', costCny: Number(data.today.codexCny) || 0, tag: 'Codex', _codex: true })
            return h(ShareBars, { title: '今日花费分布', sub: `DSH ${fmtMoney(data.today.dshCny)} + Codex ${fmtMoney(data.today.codexCny)}`, totalCny: data.today.totalCny, parts: todayParts, empty: '今天还没有花费记录。', hint: 'DSH 各会话由插件按 DSH 会话日志自算（今日全部会话，前 6 名单列，其余合并）；Codex 来自 codex-cost-bridge 的今日外部用量（按本地日期拆分）。' })
          })()))

        // ---- 手动项：短期机会 + 长期假设（归为一类） ----
        const manual = Array.isArray(data.manualItems) ? data.manualItems : []
        children.push(h(Fold, { key: 'secManual', title: '手动项（需你配合，全部归在这里）', sub: `短期机会 ${manual.filter((x) => x.horizon !== 'long').length} 项 + 长期假设 ${manual.filter((x) => x.horizon === 'long').length} 项`, ...fold('manual') },
          manual.length
            ? h(ItemBars, { items: manual, empty: '当前没有需手动配合的优化项。', pill: '手动', verb: '优化', color: C.warn })
            : h('div', { style: S.empty }, '当前没有需要你手动配合的优化项。')))

        // ---- Codex 原生用量（本对话） ----
        if (cx) {
          children.push(h(Fold, { key: 'secCx', title: 'Codex 原生用量（本对话）', sub: '由 codex-cost-bridge 按会话归因；同一份数据也汇入「设置 → 费用 → 概览」的外部用量', ...fold('codex') },
            !cx.matched
              ? h('div', { style: S.empty }, '本对话没有可归因的 Codex 原生用量（仅使用 DSH 自身模型，或这些 Codex 用量发生在桥接插件启用前、无法拆分到对话）。')
              : h(React.Fragment, null,
                  h('div', { style: S.cards },
                    h(Card, { title: '今日（本对话）', value: fmtCxMoney(cx.today.costCny), meta: [`记账批次 ${fmtInt(cx.today.calls)} 次 · 合计 ${fmtTok(cx.today.tokens)} tokens`, `未缓存输入 ${fmtInt(cx.today.input)} · 缓存读取 ${fmtInt(cx.today.cacheRead)} · 输出 ${fmtInt(cx.today.output)}`] }),
                    h(Card, { title: '本月（本对话）', value: fmtCxMoney(cx.month.costCny), meta: [`记账批次 ${fmtInt(cx.month.calls)} 次 · 合计 ${fmtTok(cx.month.tokens)} tokens`, `未缓存输入 ${fmtInt(cx.month.input)} · 缓存读取 ${fmtInt(cx.month.cacheRead)} · 输出 ${fmtInt(cx.month.output)}`] }),
                    h(Card, { title: '累计（本对话）', value: fmtCxMoney(cx.total.costCny), meta: [`记账批次 ${fmtInt(cx.total.calls)} 次 · 合计 ${fmtTok(cx.total.tokens)} tokens`, `未缓存输入 ${fmtInt(cx.total.input)} · 缓存读取 ${fmtInt(cx.total.cacheRead)} · 输出 ${fmtInt(cx.total.output)}`] })),
                  cx.days?.length ? (() => {
                    const maxDay = Math.max(...cx.days.map((r) => Number(r.costCny) || 0), 1e-9)
                    return h('div', { style: S.chartCard },
                      h('div', { style: S.chartHead },
                        h('div', null, h('div', { style: S.chartTitle }, 'Codex 每日花费（本对话）'), h('div', { style: S.chartSub }, `最近 ${Math.min(cx.days.length, 10)} 天 · 按本地日期拆分`)),
                        h('div', { style: { ...S.chartTotal, fontSize: '15px' } }, `累计 ${fmtCxMoney(cx.total.costCny)}`)),
                      h('div', { style: S.hbars }, ...cx.days.slice(0, 10).map((r) => h('div', { key: r.date, style: S.hbarRow },
                        h('span', { style: { ...S.hbarName, color: C.secondary, fontSize: '11.5px' } }, r.date.slice(5)),
                        h('div', { style: S.hbarTrack }, h('div', { style: { ...S.hbarFill, width: `${Math.max(1.5, ((Number(r.costCny) || 0) / maxDay) * 100)}%`, background: C.codex } })),
                        h('span', { style: S.hbarRight }, `${fmtCxMoney(r.costCny)} · ${fmtInt(r.calls)} 批 · ${fmtTok(r.tokens)} tok`)))),
                      h('div', { style: S.formula }, `费用为估算，按插件内置或同步的价格表与峰谷规则换算（1 USD = ${data.display.rate} ${data.display.currency}）${cx.updatedAt ? ` · 桥接最近同步 ${new Date(cx.updatedAt).toLocaleString()}` : ''}`))
                  })() : null)))
        }

        // ---- 已装插件 · 费用评估（新分析工具） ----
        const pa = data.pluginAudit
        if (pa && Array.isArray(pa.items)) {
          const q = pa.items.filter((x) => x.status === 'quantified').length
          const lk = pa.items.filter((x) => x.status === 'likely').length
          children.push(h(Fold, { key: 'secPlugins', title: '已装插件 · 费用评估', sub: `已扫描 ${fmtInt(pa.totalCount || pa.items.length)} 个 · 已量化 ${q} · 可能有效 ${lk}`, ...fold('plugins') },
            h('div', { style: S.chartCard },
              (() => {
                const badgeOf = { quantified: ['已量化', C.good], likely: ['可能有效 · 待验证', C.accent], watch: ['观察', C.warn], support: ['支撑位', C.accent], indirect: ['间接/无法量化', C.warn], none: ['不直接影响费用', C.tertiary] }
                const rows = pa.items.map((it) => {
                  const badge = badgeOf[it.status] || [it.status, C.tertiary]
                  return h('div', { key: `pa-${it.name}`, style: { display: 'flex', flexDirection: 'column', gap: '3px', padding: '9px 2px', borderBottom: `1px solid ${C.border}` } },
                    h('div', { style: { display: 'flex', alignItems: 'baseline', gap: '8px', flexWrap: 'wrap', fontSize: '12.5px' } },
                      h('span', { style: { fontWeight: 650 } }, `${it.label}（${it.name}）`),
                      h('span', { style: { fontSize: '11px', color: badge[1], border: `1px solid ${C.border}`, borderRadius: '999px', padding: '1px 7px' } }, badge[0]),
                      it.status === 'quantified'
                        ? h('span', { style: { marginLeft: 'auto', fontVariantNumeric: 'tabular-nums', color: C.good, fontWeight: 600 } }, `优化收益 本对话 ${fmtMoney(it.savedSessionCny)} · 今日 ${fmtMoney(it.savedTodayCny)}`)
                        : null),
                    h('div', { style: { fontSize: '11.5px', color: C.secondary, lineHeight: 1.55 } }, it.desc || it.note))
                })
                return [h('div', { style: S.legend, key: 'list' }, ...rows)]
              })(),
              h('div', { style: S.formula }, `${pa.note}${pa.otherCount > 0 ? ` 另有 ${pa.otherCount} 个一般插件（界面、连接、工具类）未单列，均不直接减少模型调用费用。` : ''}`))))
        }

        // ---- 自动优化 ----
        children.push(h(Fold, { key: 'secAuto', title: '自动优化（插件自动执行）', sub: '整理超大工具结果 · 空闲时自动压缩 · 收尾前检查 · 拦截无效与重复调用', ...fold('auto') },
          h(AutoPanel, { auto: data.auto, settings: data.settings || {} })))

        // ---- 可执行建议 ----
        children.push(h(Fold, { key: 'secTips', title: '可执行建议', ...fold('tips') },
          data.tips.length
            ? h('ul', { style: S.tips }, ...data.tips.map((t, i) => h('li', { style: S.tip, key: i },
                h('span', { style: { ...S.dot, background: t.level === 'warn' ? C.warn : C.accent } }), h('span', null, t.text))))
            : h('div', { style: S.empty }, '当前没有需要提醒的项目。'),
          data.topSessions?.length ? h('div', { style: S.note }, `花费最高会话：${data.topSessions.map((x) => `${x.title} ${fmtMoney(x.totalCny)}`).join(' · ')}`) : null))

        let stamp = ''
        try { stamp = new Date(data.generatedAt).toLocaleTimeString() } catch { stamp = '' }
        children.push(h('div', { style: S.footer, key: 'ft' }, `更新于 ${stamp} · 空闲每 ${POLL_MS / 1000} 秒 / 思考中每 ${POLL_OPEN_MS / 1000} 秒自动刷新 · ${data.basisNote}`))
      } else if (!error) {
        children.push(h('div', { style: S.empty, key: 'loading' }, '正在统计会话日志、费用明细与会话投影…'))
      }

      return h('div', { style: S.panel, 'data-dsh-cost-guard': '1' }, ...children)
    }

    return {
      inject: ['slots'],
      __test: { callColor, leafKeyOfClient, bucketColor, stepColor, stepChartSlices, currentStepChart, Donut, roundPartSlices, fmtRoundMoney, fmtCxMoney },
      apply(ctx) {
        try {
          ctx.slots.inject('conversation.view', () =>
            ctx.slots.register(
              { name: 'conversation.view', id: 'dsh-cost-guard', order: 102, label: () => '费用计算', locale: 'dsh-cost-guard' },
              CostGuardPanel,
            ),
          )
        } catch { /* ignore */ }
        // Right sidebar pane: per-step spend donut + step list + plugin savings summary.
        try {
          const disposers = []
          const reg = (d) => { if (typeof d === 'function') disposers.push(d) }
          if (typeof ctx.inject === 'function') {
            ctx.inject(['sidebarRightTabs'], (sc) => {
              try {
                const tabs = sc.sidebarRightTabs
                if (tabs && typeof tabs.register === 'function') {
                  reg(tabs.register({
                    id: SIDEBAR_ID, kind: SIDEBAR_ID, title: () => '费用',
                    guide: [{ id: SIDEBAR_ID, order: 60, title: () => '费用', description: () => '每步费用与插件优化状态' }],
                  }))
                  if (sc.slots && typeof sc.slots.inject === 'function') {
                    reg(sc.slots.inject('sidebar.right.pane.tab', () => sc.slots.register({ name: 'sidebar.right.pane.tab', key: SIDEBAR_ID, locale: 'dsh-cost-guard' }, (p) => h(CostGuardSidebar, { ...p, host: 'sidebar' }))))
                    reg(sc.slots.inject('sidebar.right.pane.tab.title', () => sc.slots.register({ name: 'sidebar.right.pane.tab.title', key: SIDEBAR_ID }, () => h('span', null, '费用'))))
                  }
                }
              } catch { for (const d of disposers) { try { d() } catch { /* ignore */ } } }
            })
          }
        } catch { /* ignore */ }
      },
    }
  },
})
