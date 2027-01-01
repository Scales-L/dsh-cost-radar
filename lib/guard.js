/**
 * dsh-cost-radar — pure data layer: merge DSH ledger + codex-cost-bridge state
 * (+ session projections for context), build cost predictions per conversation
 * and an "optimization ledger" that estimates how much each optimization saved
 * against its counterfactual baseline.
 *
 * Everything here is read-only and deterministic for a given nowMs; all money
 * fields are estimates in the cost-meter display currency (CNY by default).
 */
import fs from 'node:fs/promises'
import path from 'node:path'
import { analyzePlugins, SELF_PACKAGE } from './analyzer.js'
import { buildSelfLedger, defaultPricing, isPeakAt, quoteUsage, unitPrices } from './selfcost.js'

export const DEFAULT_OPTIONS = {
  contextWarnPct: 50,
  contextHardPct: 65,
  contextTargetTokens: 250000,
  dailyBudgetCny: 30,
  // CNY per 1M tokens, off-peak DeepSeek-Flash reference rates (cost-meter table).
  unitPrices: { input: 1.0, cacheRead: 0.02, output: 4.0, peakMultiplier: 2 },
  reviewTargetRatio: 0.5,
  // Share of output tokens that concise answers could plausibly remove (estimate).
  outputTrimRatio: 0.25,
  // Horizon (days) for the "long-term" extrapolation block.
  longTermDays: 30,
}

const num = (v) => {
  const n = Number(v)
  return Number.isFinite(n) ? n : 0
}

export function localDayKey(ms = Date.now()) {
  const d = new Date(ms)
  const p = (n) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`
}

/** Keyword-based task type. Explicit title overrides can be passed as config.taskTypes. */
export function classifyTask(title) {
  const raw = String(title || '').trim()
  const t = raw.toLowerCase()
  const has = (arr) => arr.some((k) => t.includes(k))
  if (has(['首席', '总控', '复核', '交接', '审计', '验收', '管理', 'review'])) return { key: 'review', label: '复核/管理' }
  if (has(['公告', '文案', '文档', 'readme', '教程', '说明'])) return { key: 'docs', label: '文案/文档' }
  if (has(['图鉴', '规则', '经济', '数值', '星级', '卡牌', '热脂汤', '平衡', '转盘', '灼烧'])) return { key: 'rules', label: '规则/玩法' }
  if (has(['修复', 'bug', '误判', '卡在', '异常', '错误', '故障', '问题'])) return { key: 'fix', label: '修复' }
  if (has(['实现', '开发', '新增', '迭代', '重构', '性能', '优化', '接手', '批次', '修复与'])) return { key: 'feat', label: '功能/开发' }
  return { key: 'other', label: '其他' }
}

export function exchangeRateOf(ledger) {
  const cfg = ledger?.config || {}
  const cny = num(cfg.fxRates?.CNY)
  if (cny > 0) return cny
  const r = num(cfg.exchangeRate)
  if (r > 0 && (!cfg.currency || cfg.currency === 'CNY')) return r
  return 6.6726
}

/**
 * Combine DSH ledger sessions (days[].sessions[]) with codex-cost-bridge v2
 * sessions (sessions[key].days) by DSH session id. Costs converted to CNY.
 */
export function collectSessions(ledger, bridgeState, taskTypes = {}) {
  const rate = exchangeRateOf(ledger)
  const map = new Map()
  const get = (id, title) => {
    let s = map.get(id)
    if (!s) {
      s = {
        id,
        title: title || '',
        fromLedger: false,
        dshCostCny: 0, dshCalls: 0,
        codexCostCny: 0, codexCalls: 0,
        input: 0, cacheRead: 0, cacheWrite: 0, output: 0, reasoning: 0,
        codexInput: 0, codexCacheRead: 0, codexCacheWrite: 0, codexOutput: 0, codexReasoning: 0,
        days: {},
        models: [],
        hasCodex: false,
      }
      map.set(id, s)
    }
    if (title && !s.title) s.title = title
    return s
  }
  const dayOf = (s, date) => s.days[date] ?? (s.days[date] = { costCny: 0, dshCny: 0, codexCny: 0, calls: 0, dshCalls: 0, codexCalls: 0, input: 0, cacheRead: 0, cacheWrite: 0, output: 0, reasoning: 0 })
  for (const [date, day] of Object.entries(ledger?.days || {})) {
    for (const e of day?.sessions || []) {
      if (!e?.id) continue
      const s = get(String(e.id), e.title)
      s.fromLedger = true
      const cny = num(e.costCny)
      s.dshCostCny += cny
      s.dshCalls += num(e.calls)
      s.input += num(e.input); s.cacheRead += num(e.cacheRead); s.cacheWrite += num(e.cacheWrite); s.output += num(e.output); s.reasoning += num(e.reasoning)
      const d = dayOf(s, date)
      d.dshCny += cny; d.costCny += cny; d.dshCalls += num(e.calls); d.calls += num(e.calls)
      d.input += num(e.input); d.cacheRead += num(e.cacheRead); d.cacheWrite += num(e.cacheWrite); d.output += num(e.output); d.reasoning += num(e.reasoning)
      for (const m of Object.keys(e.byProviderModel || {})) if (!s.models.includes(m)) s.models.push(m)
    }
  }
  for (const [key, bs] of Object.entries(bridgeState?.sessions || {})) {
    if (!bs || typeof bs !== 'object') continue
    const id = String(bs.dshSessionId || key).replace(/\.json$/, '')
    const s = get(id, '')
    s.hasCodex = true
    for (const [date, v] of Object.entries(bs.days || {})) {
      const cny = num(v?.costUsd) * rate
      const d = dayOf(s, date)
      d.codexCny += cny; d.costCny += cny; d.codexCalls += num(v?.calls); d.calls += num(v?.calls)
      d.input += num(v?.input); d.cacheRead += num(v?.cached); d.cacheWrite += num(v?.cacheWrite); d.output += num(v?.output); d.reasoning += num(v?.reasoning)
      s.codexCostCny += cny
      s.codexCalls += num(v?.calls)
      s.codexInput += num(v?.input); s.codexCacheRead += num(v?.cached); s.codexCacheWrite += num(v?.cacheWrite); s.codexOutput += num(v?.output); s.codexReasoning += num(v?.reasoning)
    }
    const m = `codex:${bs.model || 'codex'}`
    if (!s.models.includes(m)) s.models.push(m)
  }
  const out = []
  for (const s of map.values()) {
    const title = s.title || 'Codex 任务'
    const type = taskTypes[s.id] || classifyTask(title)
    const totalCostCny = s.dshCostCny + s.codexCostCny
    const calls = s.dshCalls + s.codexCalls
    out.push({
      ...s,
      title,
      type,
      totalCostCny,
      calls,
      totalInput: s.input + s.codexInput,
      totalCacheRead: s.cacheRead + s.codexCacheRead,
      totalCacheWrite: s.cacheWrite + s.codexCacheWrite,
      totalOutput: s.output + s.codexOutput,
      totalReasoning: s.reasoning + s.codexReasoning,
      costPerCall: calls > 0 ? totalCostCny / calls : 0,
    })
  }
  out.sort((a, b) => b.totalCostCny - a.totalCostCny)
  return out
}

export function quantile(sorted, q) {
  if (!sorted.length) return 0
  const pos = (sorted.length - 1) * q
  const base = Math.floor(pos)
  const rest = pos - base
  const next = sorted[base + 1] !== undefined ? sorted[base + 1] : sorted[base]
  return sorted[base] + rest * (next - sorted[base])
}

/** Read projection cache, memoised per file by (mtimeMs,size). */
export async function readProjections(cacheDir, cache = new Map()) {
  const result = new Map()
  let entries
  try {
    entries = await fs.readdir(cacheDir, { withFileTypes: true })
  } catch {
    return result
  }
  const present = new Set()
  for (const ent of entries) {
    if (!ent.isFile() || !ent.name.endsWith('.json')) continue
    const file = path.join(cacheDir, ent.name)
    present.add(file)
    let st
    try { st = await fs.stat(file) } catch { continue }
    let info = cache.get(file)
    if (!info || info.mtimeMs !== st.mtimeMs || info.size !== st.size) {
      info = { mtimeMs: st.mtimeMs, size: st.size, value: null }
      try {
        const raw = JSON.parse(await fs.readFile(file, 'utf8'))
        const rows = raw?.record?.rows || raw?.rows || {}
        const row = (name) => { const r = rows[name]; if (!r) return null; return r.val !== undefined ? r.val : (Array.isArray(r) && r[1] ? r[1].val : null) }
        const cp = row('contextPressure')
        const cu = row('costUsage')
        const ca = row('contextActivity')
        const tb = row('turnBoundary')
        const ap = row('approvalState')
        let turns = 0
        try {
          const days = ca?.days && typeof ca.days === 'object' ? ca.days : {}
          for (const d of Object.values(days)) turns += num(d?.turns)
        } catch { turns = 0 }
        // 每轮（一条用户消息 → 下一次用户消息之前）的助手调用步数；同时统计
        // 「一步里并行发了多个工具」的步骤，用来估算批量工具调用插件少跑了多少中间步骤。
        let turnSteps = []
        let assistantSteps = 0
        let multiToolSteps = 0
        let avoidedSteps = 0
        let toolEntries = 0
        try {
          const surface = row('contextTimeline')?.surface
          if (Array.isArray(surface)) {
            let inTurn = false
            let steps = 0
            let inStep = false
            let toolsInStep = 0
            const closeStep = () => {
              if (inStep && toolsInStep > 1) {
                multiToolSteps += 1
                avoidedSteps += toolsInStep - 1
              }
              inStep = false
              toolsInStep = 0
            }
            for (const e of surface) {
              if (e?.cat === 'user') {
                closeStep()
                if (inTurn && steps > 0) turnSteps.push(steps)
                inTurn = true
                steps = 0
              } else if (e?.cat === 'assistant') {
                closeStep()
                if (inTurn) steps += 1
                assistantSteps += 1
                inStep = true
                toolsInStep = 0
              } else if (e?.cat === 'tool') {
                if (inStep) { toolsInStep += 1; toolEntries += 1 }
              } else {
                closeStep()
              }
            }
            closeStep()
            if (inTurn && steps > 0) turnSteps.push(steps)
          }
        } catch { turnSteps = [] }
        if (cp || cu) {
          info.value = {
            sessionId: ent.name.replace(/\.json$/, ''),
            // DSH 的上下文占用口径（页脚「上下文已用 N%」）= pressureTokens：已经扣除压缩后的压力。
            // surfaceTokens 只是未压缩的对话表面体积（可远超窗口），仅作回退/参考。
            contextUsed: num(cp?.pressureTokens ?? cp?.surfaceTokens),
            contextRaw: num(cp?.surfaceTokens),
            contextWindow: num(cp?.contextWindow),
            dshCostUsd: num(cu?.totals?.cost),
            dshCalls: null,
            turns,
            turnSteps,
            steps: assistantSteps || num(row('sessionStats')?.steps),
            multiToolSteps,
            avoidedSteps,
            toolEntries,
            turnOpen: !!ap?.turnOpen,
            lastTurn: num(tb?.lastTurn),
          }
        }
      } catch { info.value = null }
      cache.set(file, info)
    }
    if (info.value) result.set(info.value.sessionId, info.value)
  }
  for (const k of [...cache.keys()]) if (!present.has(k)) cache.delete(k)
  return result
}

export function peakStatus(config, nowMs = Date.now()) {
  const cfg = config || {}
  const enabled = cfg.peakEnabled !== false && nowMs >= (Date.parse(cfg.peakEffectiveAt || '') || 0)
  const windows = Array.isArray(cfg.peakWindows) && cfg.peakWindows.length ? cfg.peakWindows : [{ start: 1, end: 4 }, { start: 6, end: 10 }]
  const isPeak = enabled && isPeakAt(cfg, nowMs)
  return {
    isPeak,
    enabled,
    multiplier: isPeak ? num(DEFAULT_OPTIONS.unitPrices.peakMultiplier) : 1,
    windowsUtc: windows,
    text: isPeak ? '当前为峰时（约为谷时价的 2 倍）' : '当前为谷时价',
  }
}

function typeStats(peers) {
  const costs = peers.map((s) => s.totalCostCny).sort((a, b) => a - b)
  const calls = peers.map((s) => s.calls).filter((n) => n > 0).sort((a, b) => a - b)
  const med = quantile(costs, 0.5)
  return {
    n: peers.length,
    p25: quantile(costs, 0.25),
    median: med,
    p75: quantile(costs, 0.75),
    callsMedian: calls.length ? quantile(calls, 0.5) : 0,
    dispersionPct: med > 0 ? ((quantile(costs, 0.75) - quantile(costs, 0.25)) / 2 / med) * 100 : 0,
  }
}

export function predict({ sessions, sessionId, nowMs = Date.now() }) {
  const today = localDayKey(nowMs)
  const active = sessions.find((s) => s.id === sessionId) || null
  const type = active ? active.type : { key: 'other', label: '其他' }
  let peers = sessions.filter((s) => s.id !== sessionId && s.type.key === type.key && s.totalCostCny > 0)
  let basis = `同类「${type.label}」历史`
  if (peers.length < 2) {
    peers = sessions.filter((s) => s.id !== sessionId && s.totalCostCny > 0)
    basis = '全部历史（同类样本不足）'
  }
  const stats = typeStats(peers)
  const spentTotal = active ? active.totalCostCny : 0
  const spentToday = active ? num(active.days[today]?.costCny) : 0
  const calls = active ? active.calls : 0
  const predictedTotal = Math.max(spentTotal, stats.median)
  const perCall = active && calls > 0 ? spentTotal / calls : (peers.length ? peers.reduce((a, s) => a + s.costPerCall, 0) / peers.length : 0)
  let status = 'normal'
  if (spentTotal > stats.p75 && stats.p75 > 0) status = 'over-p75'
  else if (spentTotal > stats.median && stats.median > 0) status = 'above-median'
  return {
    type,
    basis,
    peersCount: stats.n,
    history: stats,
    spentTotal,
    spentToday,
    calls,
    predictedTotal,
    range: [Math.max(spentTotal, stats.p25), Math.max(spentTotal, stats.p75)],
    remaining: Math.max(0, predictedTotal - spentTotal),
    nextCallCost: perCall,
    status,
    hasActive: !!active,
  }
}

const LIVE_TURN_HINT = '本轮消耗来自插件自算的会话日志账单（只算已落账调用）；流式生成中的当前调用完成后才计入。'

const TOOL_LABELS = {
  command: '命令执行',
  pwsh: 'PowerShell 执行',
  shell: '终端执行',
  write: '写入文件',
  read: '读取文件',
  edit: '编辑文件',
  apply_patch: '修改文件',
  grep: '内容搜索',
  glob: '文件查找',
  'local-search': '本地检索',
  'web-search': '联网搜索',
  web_search: '联网搜索',
  web_fetch: '网页读取',
  read_image: '读取图片',
  compress: '上下文压缩',
  skill: '调用技能',
  todo_write: '任务清单',
  send_message: '消息发送',
  cua: '电脑操作',
  cua_run_code: '电脑操作',
  codex_tool: 'Codex 调用',
}

/** Human label for one billing step / operation group (cost-meter trajectory rows). */
export function stepCategoryLabel(row) {
  const tools = Array.isArray(row?.tools) ? row.tools.map((x) => String(x || '').trim()).filter(Boolean) : []
  const kind = String(row?.kind || '')
  // cost-meter's real trajectory marks every step kind as "model"; the actual
  // call type lives in tools[] (e.g. pwsh / read / cua+cua_run_code). Tool list
  // therefore wins over kind; only tool-less model steps are "模型回复".
  const labelOf = (t) => TOOL_LABELS[t] || t
  if (tools.length === 1) return labelOf(tools[0])
  if (tools.length > 1) return tools.length <= 3 ? tools.map(labelOf).join(' + ') : `${labelOf(tools[0])} + ${labelOf(tools[1])} +${tools.length - 2}`
  if (kind === 'model') return '模型回复'
  if (kind === 'search') return '联网搜索'
  if (kind === 'fetch') return '网页读取'
  if (kind === 'compaction') return '上下文压缩'
  if (kind === 'coordination') return '多智能体协作'
  if (kind === 'subagent') return '子代理'
  if (kind === 'multi-tool') return '多类工具'
  if (kind === 'other-tools') return '其他工具'
  if (kind === 'tool') return '工具调用'
  if (kind === 'other' || !kind) return '未归类调用'
  return kind
}

const BUCKET_LABELS = {
  input: '输入', cacheRead: '缓存读取', cacheWrite: '缓存写入', output: '输出',
  reasoning: '推理', requests: '请求',
}

/** Stable leaf key for one call type: same kind + same tool set = same slice & color. */
export function leafKeyOf(row) {
  const kind = String(row?.kind || '')
  const tools = Array.isArray(row?.tools)
    ? row.tools.map((x) => String(x || '').trim()).filter(Boolean).sort()
    : []
  // A tool call is identified by its (sorted) tool set, regardless of whether
  // the provider labelled the step kind "model" or "tool".
  return tools.length ? `tool|${tools.join('+')}` : `${kind}|`
}

function stepPartsOf(step, rate = 1) {
  const rows = Array.isArray(step?.rows) ? step.rows : []
  const out = []
  for (const r of rows) {
    if (!r || typeof r !== 'object') continue
    const bucket = String(r.bucket || '')
    const costCny = num(r.cost) * rate
    const tokens = num(r.tokens)
    if (!(costCny > 0 || tokens > 0)) continue
    out.push({ key: bucket, bucket, label: BUCKET_LABELS[bucket] || bucket || '计费', costCny, tokens })
  }
  const total = out.reduce((n, p) => n + p.costCny, 0)
  for (const p of out) p.sharePct = total > 0 ? (p.costCny / total) * 100 : 0
  return out.sort((a, b) => b.costCny - a.costCny || a.label.localeCompare(b.label))
}

/** Aggregate the billing buckets (input/cacheRead/cacheWrite/output/reasoning)
 * across every step of one scope. Used for the whole-round donut in the
 * sidebar; unlike stepList it is not truncated to the last 36 steps. */
export function summarizeParts(steps) {
  const map = new Map()
  for (const step of Array.isArray(steps) ? steps : []) {
    for (const part of Array.isArray(step?.parts) ? step.parts : []) {
      const bucket = String(part.bucket || part.key || 'other')
      const cur = map.get(bucket) || { key: bucket, bucket, label: part.label || BUCKET_LABELS[bucket] || bucket || '计费', costCny: 0, tokens: 0 }
      cur.costCny += num(part.costCny)
      cur.tokens += num(part.tokens)
      map.set(bucket, cur)
    }
  }
  const parts = [...map.values()].filter((p) => p.costCny > 0 || p.tokens > 0)
    .sort((a, b) => b.costCny - a.costCny || a.label.localeCompare(b.label))
  const totalCny = parts.reduce((n, p) => n + p.costCny, 0)
  for (const p of parts) p.sharePct = totalCny > 0 ? (p.costCny / totalCny) * 100 : 0
  return { parts, totalCny }
}

function summarizeLiveRows(rows, grouped = false, rate = 1) {
  const map = new Map()
  for (const r of rows) {
    if (!r || typeof r !== 'object') continue
    const key = leafKeyOf(r)
    const label = stepCategoryLabel(r)
    const cur = map.get(key) || {
      key, label, kind: (Array.isArray(r.tools) && r.tools.length ? 'tool' : String(r.kind || '')),
      tools: Array.isArray(r.tools) ? r.tools.map(String).filter(Boolean) : [],
      costCny: 0, calls: 0, steps: 0,
    }
    cur.costCny += num(r.cost) * rate
    cur.calls += num(r.calls ?? 1)
    cur.steps += grouped ? num(r.steps) : 1
    map.set(key, cur)
  }
  const categories = [...map.values()].filter((c) => c.costCny > 0 || c.steps > 0).sort((a, b) => b.costCny - a.costCny || a.label.localeCompare(b.label))
  const totalCny = categories.reduce((n, c) => n + c.costCny, 0)
  for (const c of categories) c.sharePct = totalCny > 0 ? (c.costCny / totalCny) * 100 : 0
  return { totalCny, categories }
}

/**
 * Live fee breakdown from cost-meter's session trajectory snapshot
 * (costMeter.getSessionTrajectory({sessionId, detail:'map'})). cost-meter
 * stores and returns trajectory amounts in USD even when displayCurrency is
 * requested; its own UI multiplies them by the display exchange rate. Guard
 * shows CNY, so opts.rate (the ledger's CNY rate) converts every amount.
 */
export function buildLive(trajectory, opts = {}) {
  const turnOpen = !!opts.turnOpen
  const hint = num(opts.lastTurnHint) || null
  const rate = num(opts.rate) > 0 ? num(opts.rate) : 1
  const toCny = (value) => num(value) * rate
  if (!trajectory || typeof trajectory !== 'object') {
    return {
      available: false, turnOpen, lastTurn: hint, hint: LIVE_TURN_HINT,
      recentSteps: [],
      session: { costCny: 0, apiCostCny: 0, totalSteps: 0, totalCalls: 0, categories: [], stepRows: 0 },
      turn: { number: hint, costCny: 0, steps: 0, calls: 0, categories: [], hasData: false, lastBilledTurn: null, stepList: [], parts: [], partsCny: 0 },
    }
  }
  const steps = Array.isArray(trajectory.steps) ? trajectory.steps.filter((s) => s && typeof s === 'object') : []
  const extraSteps = Array.isArray(opts.extraSteps) ? opts.extraSteps.filter((s) => s && typeof s === 'object') : []
  const allSteps = steps.concat(extraSteps)
  const ops = Array.isArray(trajectory.operations) ? trajectory.operations.filter((s) => s && typeof s === 'object') : []
  const leaves = Array.isArray(trajectory.operationGroups) ? trajectory.operationGroups.filter((s) => s && typeof s === 'object') : []
  const session = summarizeLiveRows(leaves.length ? leaves : (ops.length ? ops : steps), leaves.length > 0 || ops.length > 0, rate)
  const turnNumbers = allSteps.map((s) => num(s.turn)).filter((n) => n > 0)
  const maxStepTurn = turnNumbers.length ? Math.max(...turnNumbers) : 0
  const lastTurn = Math.max(num(opts.lastTurnHint) || 0, maxStepTurn) || null
  const turnRows = lastTurn ? allSteps.filter((s) => num(s.turn) === lastTurn) : []
  const turn = summarizeLiveRows(turnRows, false, rate)
  const recentOrder = allSteps
    .map((s, i) => ({ s, i }))
    .sort((a, b) => (num(a.s.atMs) - num(b.s.atMs)) || (a.i - b.i))
    .map((x) => x.s)
  const mkStep = (s) => {
    const tools = Array.isArray(s.tools) ? s.tools.map(String).filter(Boolean) : []
    return {
      key: String(s.key || s.groupKey || ''),
      turn: num(s.turn), step: num(s.step), kind: tools.length ? 'tool' : String(s.kind || ''),
      tools,
      label: stepCategoryLabel(s), costCny: toCny(s.cost), calls: num(s.calls ?? 1),
      atMs: num(s.atMs ?? s.at) || 0,
      via: s.via ? String(s.via) : undefined,
      parts: stepPartsOf(s, rate),
    }
  }
  const turnSteps = turnRows.map(mkStep)
  const turnParts = summarizeParts(turnSteps)
  const turnTimes = turnRows.map((s) => num(s.atMs ?? s.at)).filter((n) => n > 0)
  const allTimes = allSteps.map((s) => num(s.atMs ?? s.at)).filter((n) => n > 0)
  return {
    available: true, turnOpen, lastTurn, hint: LIVE_TURN_HINT,
    recentSteps: recentOrder.slice(-28).reverse().map(mkStep),
    session: {
      costCny: toCny(trajectory.cost), apiCostCny: toCny(trajectory.apiCost),
      totalSteps: num(trajectory.totalSteps), totalCalls: num(trajectory.totalCalls),
      categories: session.categories, stepRows: steps.length,
      firstAtMs: allTimes.length ? Math.min(...allTimes) : null,
      lastAtMs: allTimes.length ? Math.max(...allTimes) : null,
    },
    turn: {
      number: lastTurn, costCny: turn.totalCny, steps: turnRows.length,
      calls: turnRows.reduce((n, s) => n + num(s.calls ?? 1), 0),
      categories: turn.categories, hasData: turnRows.length > 0, lastBilledTurn: maxStepTurn || null,
      startedAtMs: num(opts.turnStartedAtMs) || (turnTimes.length ? Math.min(...turnTimes) : null),
      lastStepAtMs: turnTimes.length ? Math.max(...turnTimes) : null,
      // Keep every step of the round: the live per-step donut and the
      // whole-round bucket donut must cover the same set of billed steps.
      stepList: turnSteps.slice().reverse(),
      parts: turnParts.parts, partsCny: turnParts.totalCny,
    },
  }
}

function canonicalSessionId(id) {
  return String(id || '').replace(/^session-/, '')
}

/**
 * Total active milliseconds covered by turn intervals, with overlaps merged.
 * Completed turns use turn/end; an open turn only extends to `nowMs` when it
 * belongs to the currently running turn of `sessionId`. Stale open intervals
 * stop at their last logged event, so a crashed session cannot accumulate
 * active time forever. Today's rate clamps every interval to the local day.
 */
export function mergeActiveMs(intervals, opts = {}) {
  const nowMs = num(opts.nowMs) || Date.now()
  const fromMs = num(opts.fromMs) || 0
  const toMs = Math.min(num(opts.toMs) || nowMs, nowMs)
  const sid = opts.sessionId ? canonicalSessionId(opts.sessionId) : ''
  const onlySession = !!opts.onlySession
  const currentTurn = num(opts.currentTurn) || 0
  const turnOpen = !!opts.turnOpen
  const ranges = []
  for (const it of Array.isArray(intervals) ? intervals : []) {
    if (!it || typeof it !== 'object') continue
    if (onlySession && sid && canonicalSessionId(it.sessionId) !== sid) continue
    const start = num(it.startMs)
    if (!(start > 0)) continue
    let end
    if (it.endMs !== null && it.endMs !== undefined && num(it.endMs) > 0) end = num(it.endMs)
    else {
      const isLiveTurn = turnOpen && currentTurn > 0 && num(it.turn) === currentTurn
        && (!sid || canonicalSessionId(it.sessionId) === sid)
      end = isLiveTurn ? nowMs : (num(it.lastAtMs) || start)
    }
    const a = Math.max(fromMs, start)
    const b = Math.min(toMs, Math.max(start, end ?? start))
    if (b > a) ranges.push([a, b])
  }
  ranges.sort((a, b) => a[0] - b[0])
  let total = 0, curStart = null, curEnd = null
  for (const [a, b] of ranges) {
    if (curStart === null) { curStart = a; curEnd = b }
    else if (a > curEnd) { total += curEnd - curStart; curStart = a; curEnd = b }
    else if (b > curEnd) curEnd = b
  }
  if (curStart !== null) total += curEnd - curStart
  return Math.max(0, total)
}

/**
 * Burn rate in CNY per minute. The current turn is shown only while it is
 * running. The session and today columns are active-time averages and remain
 * available when the current turn is idle; idle gaps, overlaps and stale open
 * intervals are excluded from their denominators.
 */
export function buildBurnRates({
  nowMs = Date.now(), sessionId = '', live = null, active = [],
  turnTotalCny, sessionTotalCny, todayTotalCny = 0, dayStartMs,
} = {}) {
  const now = num(nowMs) || Date.now()
  const sid = canonicalSessionId(sessionId)
  const running = !!live?.turnOpen
  const lastTurn = num(live?.lastTurn) || num(live?.turn?.number) || 0
  const turn = live?.turn || {}
  const all = Array.isArray(active) ? active.filter((it) => it && typeof it === 'object') : []
  const perMin = (cost, ms) => (ms > 0 ? (Math.max(0, num(cost)) * 60000) / ms : 0)
  const turnCost = Math.max(0, num(turnTotalCny !== undefined ? turnTotalCny : turn.costCny))
  let turnStart = num(turn.startedAtMs)
  if (!(turnStart > 0)) {
    const times = (Array.isArray(turn.stepList) ? turn.stepList : []).map((s) => num(s.atMs)).filter((n) => n > 0)
    if (times.length) turnStart = Math.min(...times)
  }
  const turnIntervals = lastTurn > 0
    ? all.filter((it) => canonicalSessionId(it.sessionId) === sid && num(it.turn) === lastTurn)
    : []
  let turnActiveMs = turnIntervals.length
    ? mergeActiveMs(turnIntervals, { nowMs: now, sessionId: sid, currentTurn: lastTurn, turnOpen: running, onlySession: true })
    : 0
  if (!(turnActiveMs > 0)) {
    // Without interval logs, the idle current turn only spans its recorded
    // first..last step; it never grows through the idle gap up to "now".
    const turnEnd = running ? now : num(turn.lastStepAtMs)
    if (turnStart > 0 && turnEnd > turnStart) turnActiveMs = turnEnd - turnStart
    else if (running && turnStart > 0) turnActiveMs = Math.max(0, now - Math.min(turnStart, now))
  }
  const sessionFirst = num(live?.session?.firstAtMs)
  const sessionLast = num(live?.session?.lastAtMs)
  const ownsSession = all.some((it) => canonicalSessionId(it.sessionId) === sid)
  let sessionActiveMs = ownsSession
    ? mergeActiveMs(all, { nowMs: now, sessionId: sid, currentTurn: lastTurn, turnOpen: running, onlySession: true })
    : 0
  if (!(sessionActiveMs > 0)) {
    const sessionEnd = running ? now : (sessionLast > 0 ? Math.min(now, sessionLast) : 0)
    if (sessionFirst > 0 && sessionEnd > sessionFirst) sessionActiveMs = sessionEnd - sessionFirst
    else if (running) sessionActiveMs = turnActiveMs
  }
  const dayStart = num(dayStartMs) > 0 ? num(dayStartMs) : (() => {
    const d = new Date(now); d.setHours(0, 0, 0, 0); return d.getTime()
  })()
  const touchesToday = (it) => {
    const start = num(it.startMs) || 0
    const liveOpen = running && (it.endMs === null || it.endMs === undefined) && lastTurn > 0
      && num(it.turn) === lastTurn && canonicalSessionId(it.sessionId) === sid
    const end = it.endMs != null ? (num(it.endMs) || start) : (liveOpen ? now : (num(it.lastAtMs) || start))
    return Math.max(start, dayStart) < Math.min(end, now)
  }
  let todayActiveMs = all.some(touchesToday)
    ? mergeActiveMs(all, { nowMs: now, fromMs: dayStart, toMs: now, currentTurn: lastTurn, turnOpen: running })
    : 0
  if (!(todayActiveMs > 0) && sessionActiveMs > 0) {
    const sessionEnd = running ? now : (sessionLast > 0 ? Math.min(now, sessionLast) : 0)
    if (sessionEnd > dayStart) {
      const startInDay = Math.max(dayStart, sessionFirst > 0 ? sessionFirst : dayStart)
      todayActiveMs = Math.max(0, Math.min(sessionActiveMs, sessionEnd - startInDay))
    }
  }
  const sessionCost = Math.max(0, num(sessionTotalCny !== undefined ? sessionTotalCny : live?.session?.costCny))
  const todayCost = Math.max(0, num(todayTotalCny))
  const turnHasActivity = turnActiveMs > 0
  const sessionHasActivity = sessionActiveMs > 0
  const todayHasActivity = todayActiveMs > 0
  return {
    running, basis: all.length ? 'turn-intervals' : 'activity-span',
    turnCnyPerMin: running && turnHasActivity ? perMin(turnCost, turnActiveMs) : 0,
    sessionCnyPerMin: sessionHasActivity ? perMin(sessionCost, sessionActiveMs) : 0,
    todayCnyPerMin: todayHasActivity ? perMin(todayCost, todayActiveMs) : 0,
    turnActiveMs, sessionActiveMs, todayActiveMs,
    turnCostCny: turnCost, sessionCostCny: sessionCost, todayCostCny: todayCost,
    turnHasActivity, sessionHasActivity, todayHasActivity,
    turnStartedAtMs: running && turnStart > 0 ? turnStart : null,
  }
}

/**
 * Sequential "waterfall": original possible price → subtract each optimization
 * one at a time → actual price. All arithmetic runs on one number, so the chain
 * is self-consistent: baseline = actual + Σ saved, and every step's `toCny`
 * equals the next step's `fromCny`.
 */
export function buildWaterfall(items, actualCny) {
  // Only real, plugin-produced savings are counted. Platform cache-hit and
  // peak/off-peak price differences are deliberately excluded.
  const order = ['compress', 'batch', 'guard', 'prune']
  const byKey = Object.fromEntries((items || []).map((it) => [it.key, it]))
  const chosen = order.map((k) => byKey[k]).filter((it) => it && num(it.savedCny) > 1e-9)
  const totalSavedCny = chosen.reduce((n, it) => n + num(it.savedCny), 0)
  const actual = Math.max(0, num(actualCny))
  const baselineCny = actual + totalSavedCny
  let running = baselineCny
  const steps = chosen.map((it) => {
    const fromCny = running
    const savedCny = Math.min(fromCny, num(it.savedCny))
    running = Math.max(0, fromCny - savedCny)
    return {
      key: it.key, label: it.label, owner: it.owner || '', auto: !!it.auto, estimated: !!it.estimated, scope: it.scope || '',
      savedCny, fromCny, toCny: running, sharePct: baselineCny > 0 ? (savedCny / baselineCny) * 100 : 0,
      explain: it.explain || '', how: it.how || '',
    }
  })
  const self = byKey.self
  return {
    baselineCny, actualCny: actual, totalSavedCny, steps,
    self: self ? { label: self.label, savedCny: num(self.savedCny), costCny: num(self.afterCny), owner: self.owner || '', explain: self.explain || '', how: self.how || '' } : null,
  }
}

/**
 * Build the full report. `deps` may inject {ledger, bridgeState, projections}
 * (used by tests); otherwise files under dshHome are read.
 */
export async function buildReport({ dshHome, sessionId, nowMs = Date.now(), options = {}, deps = {}, cache = {} } = {}) {
  const opt = { ...DEFAULT_OPTIONS, ...options, unitPrices: { ...DEFAULT_OPTIONS.unitPrices, ...(options.unitPrices || {}) } }
  const home = dshHome || ''
  const ledgerPath = home ? path.join(home, 'storages', 'cost-meter', 'ledger.json') : ''
  const bridgePath = home ? path.join(home, 'storages', 'codex-cost-bridge', 'state.json') : ''
  const cacheDir = home ? path.join(home, 'storages', 'session_projcache', 'sessions') : ''
  let { ledger, bridgeState, projections } = deps
  let trajectory = deps.trajectory || null
  const autoBook = deps.autoBook || null
  let pricingConfig = null
  if (!ledger) {
    if (!home) throw new Error('buildReport requires dshHome or deps.ledger')
    // Standalone path: read DSH session logs and price each call with the
    // plugin's own price table (cost-meter's ledger is not a cost source).
    const self = await buildSelfLedger({
      dshHome: home, sessionId, nowMs,
      cache: cache.self || (cache.self = {}),
    })
    ledger = self.ledger
    if (!trajectory) trajectory = self.trajectory
    pricingConfig = self.config
  }
  if (!bridgeState) {
    if (bridgePath) { try { bridgeState = JSON.parse(await fs.readFile(bridgePath, 'utf8')) } catch { bridgeState = { sessions: {} } } }
    else bridgeState = { sessions: {} }
  }
  if (!projections) projections = cacheDir ? await readProjections(cacheDir, cache.projections || (cache.projections = new Map())) : new Map()
  const rate = exchangeRateOf(ledger)
  const cfg = ledger?.config || {}
  if (!pricingConfig && cfg && cfg.prices) pricingConfig = cfg
  // Which optional plugins this machine actually has installed. Savings and
  // diagnostics that belong to a plugin must not be invented on machines
  // where that plugin is absent (e.g. no context-compression plugin).
  let installedDeps = deps.profileDeps || null
  const profileDir = deps.profileDir || process.env.DSH_PROFILE_DIR || (home ? path.join(home, 'profiles', 'desktop') : '')
  if (!installedDeps) {
    try {
      const pj = JSON.parse(await fs.readFile(path.join(profileDir, 'package.json'), 'utf8'))
      installedDeps = pj.dependencies || {}
    } catch { installedDeps = {} }
  }
  const hasDep = (name) => Object.prototype.hasOwnProperty.call(installedDeps, name)
    || Object.keys(installedDeps).some((k) => k.endsWith(`/${name}`))
  const hasCompress = hasDep('billion-context')
  const hasBatch = hasDep('dsh-batch-tool-calls')
  const today = localDayKey(nowMs)
  const sessions = collectSessions(ledger, bridgeState, opt.taskTypes || {})
  const prediction = predict({ sessions, sessionId, nowMs })
  const active = sessions.find((s) => s.id === sessionId) || null
  const proj = projections.get(sessionId) || null
  const contextUsed = proj ? proj.contextUsed : 0
  const contextRaw = proj ? num(proj.contextRaw) : 0
  const contextWindow = proj ? proj.contextWindow : 0
  const contextPct = contextWindow > 0 ? Math.min(100, Math.max(0, (contextUsed / contextWindow) * 100)) : null
  // 本轮（输入一句话 → 开始预测）：用「每轮花费」估计这一句会带来的增量，叠加到会话已花上。
  // 数据口径：投影 contextActivity.days[].turns 是会话累计轮数；本会话有轮数时用本会话的 花费/轮数，
  // 否则用历史会话各自的 花费/轮数 的中位数，再不行按历史会话花费中位的 15% 粗估。
  const sessionTurns = active ? num(projections.get(sessionId)?.turns) : 0
  const turnCandidates = []
  for (const s of sessions) {
    const t = num(projections.get(s.id)?.turns)
    if (t > 0 && s.totalCostCny > 0) turnCandidates.push({ turns: t, costPerTurn: s.totalCostCny / t })
  }
  // 每批均价：本会话 总花费/批数；没有就历史会话 每批均价 的中位；再不行按 ¥0.012 粗估。
  let perCallCostCny
  if (active && active.calls > 0 && active.totalCostCny > 0) perCallCostCny = active.totalCostCny / active.calls
  else {
    const callCosts = sessions.filter((s) => s.calls > 0 && s.totalCostCny > 0).map((s) => s.totalCostCny / s.calls)
    perCallCostCny = callCosts.length ? quantile(callCosts, 0.5) : 0.012
  }
  // 每轮批数：本会话逐轮步数中位（contextTimeline）→ 否则 本会话 批数/轮数 → 否则历史会话每轮批数中位。
  const stepList = active ? (projections.get(sessionId)?.turnSteps || []).filter((n) => n > 0) : []
  let medianTurnCalls = null
  let turnEstimateSource
  if (stepList.length) {
    medianTurnCalls = quantile(stepList, 0.5)
    turnEstimateSource = 'session'
  } else if (active && sessionTurns > 0 && active.calls > 0) {
    medianTurnCalls = active.calls / sessionTurns
    turnEstimateSource = 'session'
  } else if (turnCandidates.length) {
    const cpt = quantile(turnCandidates.map((c) => c.costPerTurn), 0.5)
    medianTurnCalls = perCallCostCny > 0 ? cpt / perCallCostCny : null
    turnEstimateSource = 'history'
  }
  let avgTurnCostCny
  if (medianTurnCalls !== null && perCallCostCny > 0) avgTurnCostCny = perCallCostCny * medianTurnCalls
  else if (turnCandidates.length) { avgTurnCostCny = quantile(turnCandidates.map((c) => c.costPerTurn), 0.5); turnEstimateSource = turnEstimateSource || 'history' }
  else { avgTurnCostCny = quantile(sessions.map((s) => s.totalCostCny), 0.5) * 0.15; turnEstimateSource = 'rough' }
  const turnEstimate = {
    sessionTurns,
    avgTurnCostCny,
    perCallCostCny,
    medianTurnCalls,
    recentTurnCalls: stepList.slice(-12),
    medianTurnCostCny: perCallCostCny * (medianTurnCalls ?? 1),
    source: turnEstimateSource,
    callsPerTurn: active && sessionTurns > 0 ? active.calls / sessionTurns : null,
  }

  // today totals: DSH ledger + Codex bridge
  const day = ledger?.days?.[today] || null
  const todayDsh = num(day?.costCny)
  let todayCodex = 0
  for (const bs of Object.values(bridgeState?.sessions || {})) {
    const v = bs?.days?.[today]
    if (v) todayCodex += num(v.costUsd) * rate
  }
  let leadToday = 0
  for (const e of day?.sessions || []) {
    const t = String(e.title || '')
    if ((opt.taskTypes || {})[e.id]?.key === 'review' || classifyTask(t).key === 'review') leadToday += num(e.costCny)
  }
  const todayTotal = todayDsh + todayCodex
  const failedToday = num(day?.attempts?.failed?.costCny)
  const failedCallsToday = num(day?.attempts?.failed?.calls)
  const todaySessions = (day?.sessions || [])
    .map((e) => {
      const title = String(e.title || '')
      const type = (opt.taskTypes || {})[e.id] || classifyTask(title)
      return { id: String(e.id || ''), title: title || String(e.id || ''), typeLabel: type.label, costCny: num(e.costCny) }
    })
    .filter((x) => x.costCny > 0)
    .sort((a, b) => b.costCny - a.costCny)
    .slice(0, 8)

  // Codex native usage attributed to this conversation (from codex-cost-bridge state v2)
  const codexRow = () => ({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0, calls: 0, costUsd: 0, costCny: 0, tokens: 0 })
  const codexToday = codexRow(), codexMonth = codexRow(), codexTotal = codexRow()
  const codexDays = []
  let codexEntry = null, codexKey = ''
  for (const [k, e] of Object.entries(bridgeState?.sessions || {})) {
    if (!e || typeof e !== 'object') continue
    if (e.dshSessionId === sessionId || k === `${sessionId}.json` || k.replace(/\.json$/, '') === sessionId) { codexEntry = e; codexKey = k; break }
  }
  if (codexEntry) {
    for (const date of Object.keys(codexEntry.days || {}).sort()) {
      const d = codexEntry.days[date]
      if (!d || typeof d !== 'object') continue
      const row = { date, input: num(d.input), output: num(d.output), cacheRead: num(d.cached), cacheWrite: num(d.cacheWrite), reasoning: num(d.reasoning), calls: num(d.calls), costUsd: num(d.costUsd), costCny: num(d.costUsd) * rate, tokens: 0 }
      row.tokens = row.input + row.output + row.cacheRead + row.cacheWrite
      if (row.tokens <= 0 && row.calls <= 0) continue
      codexDays.push(row)
      for (const agg of [codexTotal, date.startsWith(today.slice(0, 7)) ? codexMonth : null, date === today ? codexToday : null]) {
        if (!agg) continue
        agg.input += row.input; agg.output += row.output; agg.cacheRead += row.cacheRead; agg.cacheWrite += row.cacheWrite
        agg.reasoning += row.reasoning; agg.calls += row.calls; agg.costUsd += row.costUsd; agg.costCny += row.costCny; agg.tokens += row.tokens
      }
    }
  }
  const codex = {
    matched: !!codexEntry && codexTotal.tokens > 0,
    model: codexEntry?.model || '', threadId: codexEntry?.threadId || '', key: codexKey,
    updatedAt: Number.isFinite(codexEntry?.updatedMs) ? new Date(codexEntry.updatedMs).toISOString() : null,
    latest: codexEntry?.latest || null,
    today: codexToday, month: codexMonth, total: codexTotal, days: codexDays.slice().reverse(),
  }
  // Codex steps are priced by the bridge at their own timestamps; price-only
  // buckets for the step pie are rebuilt with the local price table so the
  // ring, step list and the main live card all use one set of rows. When a
  // step was unpriced by the bridge (cold start / missing model), fall back to
  // the local quote once the price table knows the model.
  const codexSteps = []
  if (codexEntry && codexEntry.steps && typeof codexEntry.steps === 'object') {
    for (const raw of Object.values(codexEntry.steps)) {
      if (!raw || typeof raw !== 'object') continue
      const turn = num(raw.turn)
      const step = num(raw.step)
      if (!(turn > 0) || !(step > 0)) continue
      const model = raw.model || codexEntry.model || ''
      const t = raw.tokens && typeof raw.tokens === 'object' ? raw.tokens : {}
      const tokens = { input: num(t.input), cacheRead: num(t.cacheRead), cacheWrite: num(t.cacheWrite), output: num(t.output), reasoning: num(t.reasoning) }
      const atMs = num(raw.atMs) || num(raw.lastAtMs) || nowMs
      // Reasoning is already part of Codex output; price it as output only.
      const priceCfg = pricingConfig || defaultPricing()
      const q = quoteUsage(priceCfg, 'codex', model, { ...tokens, reasoning: 0 }, atMs)
      const costUsd = num(raw.costUsd) > 0 ? num(raw.costUsd) : q.costUsd
      const rows = q.rows.map((r) => ({ ...r }))
      const rowSum = rows.reduce((n, r) => n + num(r.cost), 0)
      const diff = costUsd - rowSum
      if (Math.abs(diff) > 1e-12) {
        if (rows.length) {
          const lastRow = rows[rows.length - 1]
          rows[rows.length - 1] = { ...lastRow, cost: Math.max(0, num(lastRow.cost) + diff) }
        } else if (costUsd > 0) {
          rows.push({ bucket: 'output', tokens: 0, cost: costUsd })
        }
      }
      codexSteps.push({
        key: `codex-${turn}-${step}`, turn, step, kind: 'codex', tools: ['codex_tool'],
        atMs, cost: costUsd, apiCost: costUsd, calls: num(raw.calls) || 1, model, via: 'codex',
        rows, ...(costUsd > 0 || q.priced ? {} : { unpriced: true }),
      })
    }
  }

  // Token totals for today and a per-machine reference unit price. Savings
  // and opportunity estimates use the actual models/prices on this machine;
  // fixed reference prices are only a fallback when no price table exists.
  let todayInput = 0, todayCacheRead = 0, todayCacheWrite = 0, todayOutput = 0
  for (const e of day?.sessions || []) {
    todayInput += num(e.input); todayCacheRead += num(e.cacheRead); todayCacheWrite += num(e.cacheWrite); todayOutput += num(e.output)
  }
  for (const bs of Object.values(bridgeState?.sessions || {})) {
    const v = bs?.days?.[today]
    if (!v) continue
    todayInput += num(v.input); todayCacheRead += num(v.cached); todayCacheWrite += num(v.cacheWrite); todayOutput += num(v.output)
  }
  const activeModelWeights = Object.create(null)
  const dayModelWeights = Object.create(null)
  const addModelWeight = (bag, model, weight) => {
    const key = String(model || '').trim()
    if (!key || !(weight > 0)) return
    bag[key] = (bag[key] || 0) + weight
  }
  for (const [date, d] of Object.entries(ledger?.days || {})) {
    for (const e of d?.sessions || []) {
      if (!e || typeof e !== 'object') continue
      for (const [m, v] of Object.entries(e.byProviderModel || {})) {
        const cny = num(v?.costCny)
        if (!(cny > 0)) continue
        if (String(e.id || '') === sessionId) addModelWeight(activeModelWeights, m, cny)
        if (date === today) addModelWeight(dayModelWeights, m, cny)
      }
    }
  }
  for (const [key, bs] of Object.entries(bridgeState?.sessions || {})) {
    if (!bs || typeof bs !== 'object') continue
    const cny = num(bs.days?.[today]?.costUsd) * rate
    if (!(cny > 0)) continue
    const m = `codex:${bs.model || 'codex'}`
    addModelWeight(dayModelWeights, m, cny)
    if (bs.dshSessionId === sessionId || key === `${sessionId}.json` || key.replace(/\.json$/, '') === sessionId) addModelWeight(activeModelWeights, m, cny)
  }
  const modelOfWeights = (bag) => {
    let best = '', top = -1
    for (const [m, w] of Object.entries(bag)) if (w > top) { best = m; top = w }
    return best
  }
  const pricesForScope = (weights, fallbackModel = '') => {
    const fallback = opt.unitPrices
    if (!pricingConfig) return { ...fallback }
    const acc = { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 }
    let total = 0
    for (const [m, w] of Object.entries(weights)) {
      if (!(w > 0)) continue
      const p = unitPrices(pricingConfig, '', String(m).replace(/^codex:/, ''), nowMs)
      if (!p) continue
      for (const k of ['input', 'cacheRead', 'cacheWrite', 'output']) acc[k] += p[k] * w
      total += w
    }
    if (total > 0) {
      return { ...fallback, input: acc.input / total, cacheRead: acc.cacheRead / total, cacheWrite: acc.cacheWrite / total, output: acc.output / total }
    }
    const p = unitPrices(pricingConfig, '', String(fallbackModel || '').replace(/^codex:/, ''), nowMs)
    return p ? { ...fallback, ...p } : { ...fallback }
  }
  const activeModel = active?.models?.find((m) => !String(m).startsWith('codex:')) || active?.models?.[0] || ''
  const sessionU = pricesForScope(activeModelWeights, activeModel)
  const dayU = pricesForScope(dayModelWeights, activeModel || modelOfWeights(dayModelWeights))
  const trimRatio = Math.min(0.9, Math.max(0, num(opt.outputTrimRatio ?? 0.25)))
  const makeItem = (key, label, beforeCny, afterCny, savedCny, how, estimated, owner, auto, scope, explain) => {
    const before = Math.max(0, beforeCny)
    const after = Math.max(0, afterCny)
    const saved = Math.min(before, Math.max(0, savedCny))
    return {
      key, label, estimated: !!estimated, owner: owner || '', auto: !!auto, scope: scope || '', explain: explain || '', how,
      beforeCny: before, afterCny: after,
      baselineCny: before, actualCny: after, // legacy aliases
      savedCny: saved,
      ratePct: before > 0 ? (saved / before) * 100 : 0,
      basis: explain || how,
    }
  }

  // ---- plugin optimization accounting: only quantifiable, plugin-caused savings ----
  // (context compression by billion-context, batched tool calls by dsh-batch-tool-calls,
  //  result pruning by this plugin). Platform cache pricing / peak pricing are not counted.
  const dayEntryById = new Map((day?.sessions || []).map((e) => [String(e.id), e]))
  let dayCompressSaved = 0
  let dayBatchSaved = 0
  let pruneTodaySaved = 0
  const dayCompressSessions = []
  const dayBatchSessions = []
  for (const s of sessions) {
    const de = dayEntryById.get(s.id)
    const share = s.totalCostCny > 0 ? num(de?.costCny) / s.totalCostCny : 0
    if (!(share > 0)) continue
    const pj = projections.get(s.id)
    if (!pj) continue
    const raw = num(pj.contextRaw)
    const used = num(pj.contextUsed)
    if (hasCompress && raw > used && s.calls > 0) {
      const savedS = ((raw - used) * dayU.cacheRead / 1e6) * s.calls
      dayCompressSaved += savedS * share
      if (savedS > 0) dayCompressSessions.push({ id: s.id, title: s.title, savedCny: savedS * share, raw, used })
    }
    if (hasBatch && num(pj.avoidedSteps) > 0 && num(pj.steps) > 0) {
      const savedS = num(pj.avoidedSteps) * (s.totalCostCny / num(pj.steps))
      dayBatchSaved += savedS * share
      if (savedS > 0) dayBatchSessions.push({ id: s.id, title: s.title, savedCny: savedS * share, avoided: num(pj.avoidedSteps) })
    }
  }
  for (const a of Array.isArray(autoBook?.actions) ? autoBook.actions : []) {
    if (a && a.ok && a.kind === 'prune' && localDayKey(num(a.at)) === today) pruneTodaySaved += num(a.tokensSaved) * dayU.cacheRead / 1e6
  }
  let guardTodaySaved = 0
  for (const a of Array.isArray(autoBook?.actions) ? autoBook.actions : []) {
    if (a && a.ok && a.kind === 'guard' && localDayKey(num(a.at)) === today) guardTodaySaved += num(a.avoidedCny)
  }

  // ---------- scope A: THIS CONVERSATION only ----------
  // Only plugin-caused savings that already happened inside this conversation.
  const sessionItems = []
  if (active) {
    const compressedTokens = Math.max(0, contextRaw - contextUsed)
    if (hasCompress && compressedTokens > 0) {
      const before = (contextRaw * sessionU.cacheRead / 1e6) * active.calls
      const after = (contextUsed * sessionU.cacheRead / 1e6) * active.calls
      sessionItems.push(makeItem('compress', '上下文压缩', before, after, before - after,
        `只算插件压缩后少读的上下文缓存费（¥${sessionU.cacheRead}/M）：减少费用 =（未压缩体积 − 压缩后压力）× ¥${sessionU.cacheRead}/M × 已发生 ${fmtInt(active.calls)} 批。不含输出与首次输入。`,
        true, 'billion-context（上下文压缩）', true, '本对话 · 上下文重复读取费',
        `没压缩：每批要读 ${fmtInt(contextRaw)} tokens × ${fmtInt(active.calls)} 批 → 约 ¥${before.toFixed(2)}。压缩后：每批只读 ${fmtInt(contextUsed)} tokens → 约 ¥${after.toFixed(2)}（已压掉 ${fmtInt(compressedTokens)} tokens）。`))
    }
    if (hasBatch && proj && num(proj.avoidedSteps) > 0 && num(proj.steps) > 0 && active.totalCostCny > 0) {
      const avgStep = active.totalCostCny / num(proj.steps)
      const saved = num(proj.avoidedSteps) * avgStep
      sessionItems.push(makeItem('batch', '批量工具调用少跑的步骤', active.totalCostCny + saved, active.totalCostCny, saved,
        `减少费用 = 少跑的 ${fmtInt(proj.avoidedSteps)} 个中间步骤 × 本对话平均每步 ¥${avgStep.toFixed(4)}（本对话 ${fmtInt(proj.steps)} 步，其中 ${fmtInt(proj.multiToolSteps)} 步一次并行发出多个工具）。按「每个工具原本各占一步」估算。`,
        true, 'dsh-batch-tool-calls（批量工具调用）', true, '本对话 · 少跑的步骤（估算）',
        `本对话有 ${fmtInt(proj.multiToolSteps)} 个步骤一次发出了多个工具调用，合计比逐条调用少跑 ${fmtInt(proj.avoidedSteps)} 个步骤；每少一步就少一次整段上下文与提示的重读。`))
    }
    const prunedTokens = num(autoBook?.bySession?.[sessionId]?.tokensSaved)
    if (prunedTokens > 0) {
      const saved = prunedTokens * sessionU.cacheRead / 1e6
      sessionItems.push(makeItem('prune', '工具结果自动修剪', active.totalCostCny + saved, active.totalCostCny, saved,
        `减少费用 = 被修剪释放的 ${fmtInt(prunedTokens)} tokens × ¥${sessionU.cacheRead}/M（按之后至少再读 1 次估算；实际每步都会重读）。`,
        true, `${SELF_PACKAGE}（自动修剪工具结果）`, true, '本对话 · 自动优化（估算）',
        `插件已把超大的工具结果替换为短摘要（原文保留、可逆），本对话累计释放约 ${fmtInt(prunedTokens)} tokens。`))
    }
    const guardBlocks = num(autoBook?.bySession?.[sessionId]?.guardBlocks)
    const guardSaved = num(autoBook?.bySession?.[sessionId]?.guardSavedCny)
    if (guardBlocks > 0) {
      sessionItems.push(makeItem('guard', '拦截无效调用', active.totalCostCny + guardSaved, active.totalCostCny, guardSaved,
        `减少费用 = 被拦截的 ${fmtInt(guardBlocks)} 次重复/空白工具调用 × 拦截时该会话每步均价（估算）。被拦截的调用没有真正执行，不会产生工具结果回传的 token。`,
        true, `${SELF_PACKAGE}（自动拦截无效调用）`, true, '本对话 · 自动优化（估算）',
        `已拦截 ${fmtInt(guardBlocks)} 次重复/空白调用，避免这些步骤继续消耗上下文重读与工具回传。`))
    }
  }
  const sessionActual = active ? active.totalCostCny : 0
  const sessionWaterfall = buildWaterfall(sessionItems, sessionActual)

  // ---------- scope B: WHOLE DAY (today, DSH ledger + Codex bridge) ----------
  // Every item in this list describes a saving already realized across ALL conversations today.
  const dayItems = []
  {
    if (dayCompressSaved > 1e-9) {
      const saved = Math.min(todayTotal, dayCompressSaved)
      dayItems.push(makeItem('compress', '上下文压缩（billion-context）', todayTotal + saved, todayTotal, saved,
        `减少费用 = Σ 各会话「（未压缩体积 − 压缩后压力）× ¥${dayU.cacheRead}/M × 累计批数」× 该会话今日花费占比。`,
        true, 'billion-context（上下文压缩）', true, '今日 · DSH+Codex 合计',
        `今日有 ${dayCompressSessions.length} 个会话因上下文被压缩而少读旧内容；按今日花费份额折算减少费用约 ¥${dayCompressSaved.toFixed(2)}（逐会话明细见下方「已装插件 · 费用评估」）。`))
    }
    if (dayBatchSaved > 1e-9) {
      const saved = Math.min(todayTotal, dayBatchSaved)
      dayItems.push(makeItem('batch', '批量工具调用（dsh-batch-tool-calls）', todayTotal + saved, todayTotal, saved,
        '减少费用 = Σ 各会话「少跑步骤数 × 该会话每步均价 × 该会话今日花费占比」。',
        true, 'dsh-batch-tool-calls（批量工具调用）', true, '今日 · DSH+Codex 合计',
        `今日 ${dayBatchSessions.length} 个会话里有步骤一次并行发出多个工具调用，合计少跑若干中间步骤；按各自均价折算减少费用约 ¥${dayBatchSaved.toFixed(2)}。`))
    }
    if (pruneTodaySaved > 1e-9) {
      const saved = Math.min(todayTotal, pruneTodaySaved)
      dayItems.push(makeItem('prune', `工具结果自动修剪（${SELF_PACKAGE}）`, todayTotal + saved, todayTotal, saved,
        `减少费用 = 今日被修剪释放的 tokens × ¥${dayU.cacheRead}/M（按之后至少再读 1 次估算）。`,
        true, `${SELF_PACKAGE}（自动修剪工具结果）`, true, '今日 · DSH+Codex 合计',
        '插件今天自动把超大的工具结果替换为短摘要（原文可逆），按缓存读价折算优化收益。'))
    }
    if (guardTodaySaved > 1e-9) {
      const saved = Math.min(todayTotal, guardTodaySaved)
      dayItems.push(makeItem('guard', `无效调用拦截（${SELF_PACKAGE}）`, todayTotal + saved, todayTotal, saved,
        `减少费用 = 今日被拦截的重复/空白调用次数 × 拦截时各会话每步均价（估算）。`,
        true, `${SELF_PACKAGE}（自动拦截无效调用）`, true, '今日 · DSH+Codex 合计',
        `插件今天拦截了重复/空白工具调用，按各会话当时每步均价折算减少费用约 ¥${guardTodaySaved.toFixed(2)}。`))
    }
    dayItems.push(makeItem('self', '本插件自身运行成本', 0, 0, 0,
      '本插件只在本机读文件、做算术，不调用模型；运行成本 ¥0，所以不产生可减免的费用。',
      false, `${SELF_PACKAGE}（本插件，自动）`, true, '自身',
      '运行成本 ¥0.00（不产生模型调用）；不对应任何「优化前」账单。'))
  }
  const dayWaterfall = buildWaterfall(dayItems, todayTotal)
  // Legacy aliases: `items` / `waterfall` now point at the WHOLE-DAY scope.
  const items = dayItems
  const waterfall = dayWaterfall

  // ---------- opportunities: not yet realized, actionable next savings (estimated) ----------
  const opportunities = []
  const addOpp = (key, label, beforeCny, afterCny, savedCny, how, owner, scope, explain) => {
    const it = makeItem(key, label, beforeCny, afterCny, savedCny, how, true, owner, false, scope, explain)
    opportunities.push(it)
    return it
  }
  if (active && contextUsed > opt.contextTargetTokens) {
    const nowPerCall = (contextUsed * sessionU.cacheRead) / 1e6
    const targetPerCall = (opt.contextTargetTokens * sessionU.cacheRead) / 1e6
    const remainingCalls = Math.max(0, Math.round(prediction.history.callsMedian - prediction.calls))
    const assumedCalls = remainingCalls > 0 ? remainingCalls : 100
    const before = nowPerCall * assumedCalls
    const after = targetPerCall * assumedCalls
    addOpp('context', '上下文瘦身空间（本对话 · 预计）', before, after, before - after,
      `只算「未来 ${assumedCalls} 批重复读上下文」的缓存费（¥${sessionU.cacheRead}/M）：减少费用 =（现在每批 tokens − 目标 ${fmtInt(opt.contextTargetTokens)}）× ¥${sessionU.cacheRead}/M × ${assumedCalls} 批。`,
      '手动：压缩/新开会话（DSH Cost Radar 提醒）', `本对话 · 未来 ${assumedCalls} 批 · 预计`,
      `现在每批读 ${fmtInt(contextUsed)} tokens（¥${nowPerCall.toFixed(4)}/批）；若压到 ${fmtInt(opt.contextTargetTokens)} tokens（¥${targetPerCall.toFixed(4)}/批），未来 ${assumedCalls} 批预计可减少费用 ¥${(before - after).toFixed(2)}。`)
  }
  if (active && active.totalOutput > 0) {
    const outCost = (active.totalOutput * sessionU.output) / 1e6
    const saved = outCost * trimRatio
    const ratio = sessionU.cacheRead > 0 ? Math.round(sessionU.output / sessionU.cacheRead) : '—'
    addOpp('output', '输出精简空间（本对话 · 预计）', outCost, outCost - saved, saved,
      `输出单价 ¥${sessionU.output.toFixed(4)}/M 是缓存读（¥${sessionU.cacheRead.toFixed(4)}/M）的 ${ratio} 倍；减少费用 = 本对话输出费用 ¥${outCost.toFixed(2)} × ${Math.round(trimRatio * 100)}%。`,
      '精简输出（手动/需配合）', '本对话 · 整单 · 预计',
      `本对话输出 ${fmtInt(active.totalOutput)} tokens ≈ ¥${outCost.toFixed(2)}，占本对话花费 ${active.totalCostCny > 0 ? ((outCost / active.totalCostCny) * 100).toFixed(0) : '—'}%。少复述、只贴结论、少贴长日志，按输出减少 ${Math.round(trimRatio * 100)}% 预计可减少费用 ¥${saved.toFixed(2)}。`)
  }
  if (todayOutput > 0) {
    const outCost = (todayOutput * dayU.output) / 1e6
    const saved = outCost * trimRatio
    addOpp('outputDay', '输出精简空间（今日 · 预计）', outCost, outCost - saved, saved,
      `减少费用 = 今日全部会话输出 ${fmtInt(todayOutput)} tokens × ¥${dayU.output.toFixed(4)}/M × ${Math.round(trimRatio * 100)}%。`,
      '精简输出（手动/需配合）', '今日 · 全部会话 · 预计',
      `今日全部会话输出 ${fmtInt(todayOutput)} tokens ≈ ¥${outCost.toFixed(2)}；按输出减少 ${Math.round(trimRatio * 100)}% 预计可减少费用 ¥${saved.toFixed(2)}。`)
  }

  // ---------- long-term view: history facts + 30-day extrapolation ----------
  const multi = []
  const singles = []
  const allDays = new Set()
  let histTotal = 0
  for (const s of sessions) {
    const entries = Object.entries(s.days || {}).filter(([, d]) => num(d.costCny) > 0 || num(d.calls) > 0)
    for (const [dt] of entries) allDays.add(dt)
    histTotal += s.totalCostCny
    if (!entries.length) continue
    if (entries.length >= 2) {
      const cny = s.totalCostCny
      const sortedDates = entries.map((x) => x[0]).sort()
      multi.push({ id: s.id, title: s.title, type: s.type.label, totalCny: cny, calls: s.calls, activeDays: entries.length, perActiveDayCny: cny / entries.length, firstDay: sortedDates[0], lastDay: sortedDates[sortedDates.length - 1] })
    } else {
      singles.push(s.totalCostCny)
    }
  }
  multi.sort((a, b) => b.totalCny - a.totalCny)
  singles.sort((a, b) => a - b)
  const singleMedian = quantile(singles, 0.5)
  const multiTotal = multi.reduce((n, m) => n + m.totalCny, 0)
  const multiDays = multi.reduce((n, m) => n + m.activeDays, 0)
  const perActiveDays = multi.map((m) => m.perActiveDayCny).sort((a, b) => a - b)
  const projDays = Math.max(1, Math.round(num(opt.longTermDays) || 30))
  const projTotal = todayTotal * projDays
  const longItems = []
  const addLong = (key, label, beforeCny, afterCny, savedCny, how, owner, scope, explain) => {
    longItems.push(makeItem(key, label, beforeCny, afterCny, savedCny, how, true, owner, false, scope, explain))
  }
  const addLongPlugin = (key, label, owner, todaySavedCny, how, explain) => {
    if (!(todaySavedCny > 1e-9)) return
    const savedP = Math.min(projTotal, todaySavedCny * projDays)
    addLong(key, `${label}（${projDays} 天外推 · 预计）`, projTotal + savedP, projTotal, savedP, how, owner, `未来 ${projDays} 天 · 按今日水平外推`, explain)
  }
  addLongPlugin('compressLong', '上下文压缩（billion-context）', 'billion-context（上下文压缩）', dayCompressSaved,
    `按今日实测压缩优化收益 ¥${dayCompressSaved.toFixed(2)}/天 × ${projDays} 天。`,
    `今日压缩优化收益 ¥${dayCompressSaved.toFixed(2)}；保持当前压缩效果，${projDays} 天约 ¥${(dayCompressSaved * projDays).toFixed(2)}，长期会话不必频繁新开、减少重复交代。`)
  addLongPlugin('batchLong', '批量工具调用（dsh-batch-tool-calls）', 'dsh-batch-tool-calls（批量工具调用）', dayBatchSaved,
    `按今日实测批量调用优化收益 ¥${dayBatchSaved.toFixed(2)}/天 × ${projDays} 天。`,
    `今日批量调用少跑了若干中间步骤、折算减少费用 ¥${dayBatchSaved.toFixed(2)}；若保持同样习惯，${projDays} 天约 ¥${(dayBatchSaved * projDays).toFixed(2)}。`)
  addLongPlugin('pruneLong', `工具结果自动修剪（${SELF_PACKAGE}）`, `${SELF_PACKAGE}（自动修剪工具结果）`, pruneTodaySaved,
    `按今日已发生的修剪释放量折算 ¥${pruneTodaySaved.toFixed(2)}/天 × ${projDays} 天。`,
    `今日自动修剪按缓存读价折算减少费用 ¥${pruneTodaySaved.toFixed(2)}；${projDays} 天约 ¥${(pruneTodaySaved * projDays).toFixed(2)}。`)
  if (multi.length && singleMedian > 0) {
    const ideal = multiDays * singleMedian
    addLong('longSplit', '长会话拆分红利（历史多日会话 · 假设）', multiTotal, ideal, multiTotal - ideal,
      `若历史 ${multi.length} 个多日会话（活跃 ≥ 2 天）按「单日会话中位花费 ¥${singleMedian.toFixed(2)} × 各自活跃天数」计算：减少费用 = 多日会话合计 − 单日会话中位 × ${multiDays} 天。`,
      '流程：一个任务/阶段一个会话（手动/需配合）', `历史 ${multi.length} 个多日会话 · 假设对照`,
      `历史多日会话 ${multi.length} 个共 ¥${multiTotal.toFixed(2)}、跨 ${multiDays} 个活跃日（每活跃日中位 ¥${quantile(perActiveDays, 0.5).toFixed(2)}）；单日会话 ${singles.length} 个、中位 ¥${singleMedian.toFixed(2)}。把长期项目按任务/阶段拆成短会话，避免每天重复带入庞大的旧上下文。`)
  }
  if (todayOutput > 0) {
    const outCost = (todayOutput * dayU.output) / 1e6
    const savedP = Math.min(projTotal, outCost * trimRatio * projDays)
    addLong('outputLong', `输出精简空间（${projDays} 天外推 · 预计）`, projTotal, projTotal - savedP, savedP,
      `按今日输出费用 ¥${outCost.toFixed(2)} × ${Math.round(trimRatio * 100)}% × ${projDays} 天。`,
      '精简输出（手动/需配合）', `未来 ${projDays} 天 · 按今日水平外推`,
      `今日全部会话输出 ${fmtInt(todayOutput)} tokens ≈ ¥${outCost.toFixed(2)}；若输出减少 ${Math.round(trimRatio * 100)}% 并保持 ${projDays} 天，约可减少费用 ¥${savedP.toFixed(2)}。`)
  }
  const longTerm = {
    days: { from: [...allDays].sort()[0] || null, to: today, count: allDays.size },
    totalCny: histTotal,
    multiDay: { count: multi.length, activeDays: multiDays, totalCny: multiTotal, perActiveDayMedianCny: quantile(perActiveDays, 0.5), sessions: multi.slice(0, 6) },
    singleDay: { count: singles.length, medianCny: singleMedian },
    projection: { basedOn: today, days: projDays, dailyCny: todayTotal, totalCny: projTotal },
    items: longItems,
  }
  // Manual opportunities (short- and long-term alike) share one bucket in the UI;
  // only automatic plugin-caused savings stay in the realized waterfall / long-term automatic view.
  const manualItems = [
    ...opportunities.map((it) => ({ ...it, horizon: 'short' })),
    ...longItems.filter((it) => !it.auto).map((it) => ({ ...it, horizon: 'long' })),
  ]
  const longAutoItems = longItems.filter((it) => it.auto)

  // Savings grouped by the plugin / practice that produces them (realized items only).
  const plugMap = new Map()
  for (const it of [...sessionItems, ...dayItems]) {
    const k = it.owner || '未归因'
    const cur = plugMap.get(k) || { owner: k, auto: it.auto, savedCny: 0, baselineCny: 0, actualCny: 0, keys: [], items: [] }
    cur.auto = cur.auto && it.auto
    cur.savedCny += it.savedCny
    cur.baselineCny += it.baselineCny
    cur.actualCny += it.actualCny
    cur.keys.push(it.key)
    cur.items.push({ key: it.key, label: it.label, savedCny: it.savedCny })
    plugMap.set(k, cur)
  }
  const plugins = [...plugMap.values()].map((p) => ({ ...p, ratePct: p.baselineCny > 0 ? (p.savedCny / p.baselineCny) * 100 : 0 })).sort((a, b) => b.savedCny - a.savedCny)
  const hasBridge = hasDep('dsh-codexserver-cost-bridge') || hasDep('dsh-cost-bridge') || !!deps.bridgeState?.sessions && Object.keys(deps.bridgeState.sessions).length > 0
  if (hasBridge) plugins.push({ owner: 'dsh-codexserver-cost-bridge（归因桥接，自动）', auto: true, savedCny: 0, baselineCny: 0, actualCny: 0, ratePct: 0, keys: [], items: [], support: true, note: '只读归因 Codex 原生用量，并并入本会话与今日构成；不直接降低费用，自身开销约 ¥0' })

  // Plugin audit: what each installed plugin actually saves (only real plugin-caused reductions
  // are quantified; platform automatic cache / peak discounts are NOT counted as savings).
  const auditDefs = [
    { name: 'billion-context', label: '上下文压缩', status: 'quantified', note: '自动压缩过长上下文，减少每步重复读旧上下文的缓存费；优化收益已计入瀑布。' },
    { name: 'dsh-batch-tool-calls', label: '批量工具调用', status: 'quantified', note: '提示模型在一步里并行发出多个互不依赖的工具调用，减少中间步骤；优化收益由会话步骤结构反推。' },
    { name: SELF_PACKAGE, label: 'DSH Cost Radar', status: 'quantified', note: '自动修剪超大工具结果（可逆）并在超阈值且空闲时自动压缩；修剪优化收益按缓存读价估算，已计入瀑布。' },
    { name: '@agi-fans/dsh-better', label: '需求补全助手', status: 'indirect', note: '/better 用只读助手把需求补全后再开工，本身会多花一次调用；目标是减少返工，收益无法单独归因，不计入优化收益。' },
    { name: 'dsh-tool-budget', label: '工具预算', status: 'indirect', note: '按场景或档位隐藏暂时用不到的工具定义，可能降低每步输入 tokens；本插件读不到它当前生效的档位，不计入优化收益。' },
    { name: 'cc-safety-net', label: '安全拦截', status: 'support', note: '执行前拦截破坏性命令与密钥访问，避免的是事故损失、不是 token 费用，不计入优化收益。' },
    { name: 'dsh-cost-meter', label: '费用计量', status: 'support', note: '用于展示用量与费用统计，提供费用可见性，不直接减少模型调用费用。' },
    { name: 'dsh-codexserver-cost-bridge', label: 'Codex 费用桥接', status: 'support', note: '把 Codex 原生用量按会话归因并计入外部用量与今日合计，不直接降低费用；没有它 Codex 花费进不了账。' },
    { name: 'dsh-cost-bridge', label: 'Codex 费用桥接（旧包名）', status: 'support', note: '把 Codex 原生用量按会话归因并计入外部用量与今日合计，不直接降低费用；没有它 Codex 花费进不了账。' },
    { name: 'dsh-context', label: '上下文洞察', status: 'none', note: '只读展示上下文构成，不直接降低费用。' },
    { name: 'dsh-better-sidebar', label: 'Better Sidebar', status: 'none', note: '界面侧栏布局/外观增强，不改变模型调用与 token 消耗。' },
    { name: 'dsh-claude-preset', label: 'Claude Code 预设', status: 'indirect', note: '改变回答与工具使用风格，可能影响步数但无法与任务难度分离，不计入优化收益。' },
    { name: 'dsh-plugin-codex-app-server', label: 'Codex 提供方接入', status: 'support', note: '让 DSH 会话使用 Codex 提供方；其原生用量经费用桥接按会话归因，本身不直接降低费用。' },
    { name: 'dsh-pet', label: '桌宠 dsh-pet', status: 'none', note: '桌宠与余额/用量展示，不直接降低费用（也是本机资源占用大户）。' },
  ]
  const quantKeys = { 'billion-context': 'compress', 'dsh-batch-tool-calls': 'batch', [SELF_PACKAGE]: 'prune' }
  const auditItems = []
  const auditKnown = new Set()
  for (const def of auditDefs) {
    const present = hasDep(def.name) || def.name === SELF_PACKAGE
    if (!present) continue
    let savedSessionCny = 0, savedTodayCny = 0
    if (def.status === 'quantified') {
      const k = quantKeys[def.name]
      savedSessionCny = num(sessionItems.find((it) => it.key === k)?.savedCny)
      savedTodayCny = num(dayItems.find((it) => it.key === k)?.savedCny)
    }
    auditItems.push({ name: def.name, label: def.label, status: def.status, savedSessionCny, savedTodayCny, note: def.note })
    auditKnown.add(def.name)
  }
  auditItems.sort((a, b) => b.savedTodayCny - a.savedTodayCny || b.savedSessionCny - a.savedSessionCny)
  const pluginAudit = await analyzePlugins({
    installedDeps,
    profileDir,
    runtime: {
      compressSessionCny: num(sessionItems.find((it) => it.key === 'compress')?.savedCny),
      compressDayCny: num(dayItems.find((it) => it.key === 'compress')?.savedCny),
      batchSessionCny: num(sessionItems.find((it) => it.key === 'batch')?.savedCny),
      batchDayCny: num(dayItems.find((it) => it.key === 'batch')?.savedCny),
      pruneSessionCny: num(sessionItems.find((it) => it.key === 'prune')?.savedCny),
      pruneDayCny: num(dayItems.find((it) => it.key === 'prune')?.savedCny),
      guardSessionCny: num(sessionItems.find((it) => it.key === 'guard')?.savedCny),
      guardDayCny: num(dayItems.find((it) => it.key === 'guard')?.savedCny),
    },
  })
  const activeIntervals = Array.isArray(ledger?.active) ? ledger.active : []
  const sidCanonical = canonicalSessionId(sessionId)
  const openInterval = activeIntervals.find((it) => canonicalSessionId(it?.sessionId) === sidCanonical && it?.open && (it.endMs === null || it.endMs === undefined))
  const turnOpen = !!(proj && proj.turnOpen) || !!openInterval
  const lastTurnHint = Math.max(num(proj?.lastTurn) || 0, num(openInterval?.turn) || 0) || null
  const live = buildLive(trajectory, { turnOpen, lastTurnHint, rate, extraSteps: codexSteps })
  const currentInterval = openInterval || activeIntervals.find((it) => canonicalSessionId(it?.sessionId) === sidCanonical && num(it?.turn) === num(live.lastTurn))
  if (currentInterval && num(currentInterval.startMs) > 0 && live.turn) live.turn.startedAtMs = num(currentInterval.startMs)
  const dayStartMs = (() => { const d = new Date(nowMs); d.setHours(0, 0, 0, 0); return d.getTime() })()
  const burn = buildBurnRates({
    nowMs, sessionId, live, active: activeIntervals,
    turnTotalCny: num(live.turn?.costCny),
    sessionTotalCny: active ? num(active.totalCostCny) : num(live.session?.costCny),
    todayTotalCny: todayTotal, dayStartMs,
  })

  // tips
  const tips = []
  if (contextPct === null && !active) tips.push({ level: 'info', text: '当前会话还没有花费或上下文数据；先正常对话几轮，预测会自动校准。' })
  if (contextPct !== null && contextPct >= opt.contextHardPct) tips.push({ level: 'warn', text: `上下文已占 ${contextPct.toFixed(0)}%（${fmtInt(contextUsed)} / ${fmtInt(contextWindow)}），建议先压缩或新开会话：继续每批都会重复读取长上下文，且更容易跑偏。` })
  else if (contextPct !== null && contextPct >= opt.contextWarnPct) tips.push({ level: 'info', text: `上下文已占 ${contextPct.toFixed(0)}%，接近提醒线；完成当前小步后考虑压缩或新开一轮。` })
  const peak = peakStatus(cfg, nowMs)
  tips.push({ level: peak.isPeak ? 'warn' : 'info', text: peak.isPeak ? '当前处于峰时（约 2 倍价）；重任务（实现/长跑）建议等谷时再开。' : '当前是谷时价，重任务适合现在跑。' })
  if (leadToday > Math.max(0, todayTotal - leadToday) * opt.reviewTargetRatio && leadToday > 0) tips.push({ level: 'warn', text: `今日复核/管理类已花 ¥${leadToday.toFixed(2)}，高于实现侧的 ${Math.round(opt.reviewTargetRatio * 100)}%：复核会话尽量只看完成报告/测试结果，少跑大输出工具，并用短会话。` })
  if (failedToday > 0) tips.push({ level: 'warn', text: `今日失败调用 ${Math.round(failedCallsToday)} 次、¥${failedToday.toFixed(2)}；遇到余额不足 402 或反复报错就停手，不要机械重试。` })
  if (todayTotal >= opt.dailyBudgetCny) tips.push({ level: 'warn', text: `今日合计 ¥${todayTotal.toFixed(2)}，已超过日预算建议 ¥${opt.dailyBudgetCny}。` })
  if (prediction.hasActive) {
    if (prediction.status === 'over-p75') tips.push({ level: 'warn', text: `本对话已花 ¥${prediction.spentTotal.toFixed(2)}，超过同类历史 P75（¥${prediction.history.p75.toFixed(2)}）；注意收敛任务范围或及时收尾。` })
    else if (prediction.status === 'above-median') tips.push({ level: 'info', text: `本对话已花 ¥${prediction.spentTotal.toFixed(2)}，已超过同类中位（¥${prediction.history.median.toFixed(2)}），但仍在 P75（¥${prediction.history.p75.toFixed(2)}）以内。` })
    if (prediction.peersCount < 3) tips.push({ level: 'info', text: `同类「${prediction.type.label}」历史样本只有 ${prediction.peersCount} 个，预测区间仅供参考。` })
  }
  const activeDayCount = active ? Object.values(active.days || {}).filter((d) => num(d.costCny) > 0 || num(d.calls) > 0).length : 0
  if (active && activeDayCount >= 2) {
    tips.push({ level: 'info', text: `本会话已跨 ${activeDayCount} 个活跃日、累计 ¥${active.totalCostCny.toFixed(2)}（每活跃日 ¥${(active.totalCostCny / activeDayCount).toFixed(2)}）。长期项目建议一个任务/阶段新开一次会话，避免每批重复读旧上下文。` })
  }
  if (active && active.totalOutput > 0 && active.totalCostCny > 0) {
    const outCost = (active.totalOutput * sessionU.output) / 1e6
    if (outCost / active.totalCostCny >= 0.15) {
      const ratio = sessionU.cacheRead > 0 ? Math.round(sessionU.output / sessionU.cacheRead) : '—'
      tips.push({ level: 'info', text: `本对话输出约 ¥${outCost.toFixed(2)}（占 ${((outCost / active.totalCostCny) * 100).toFixed(0)}%）：输出单价是缓存读的 ${ratio} 倍，精简输出预计可减少费用约 ¥${(outCost * trimRatio).toFixed(2)}（按 ${Math.round(trimRatio * 100)}% 估算）。` })
    }
  }

  return {
    ok: true,
    generatedAt: new Date(nowMs).toISOString(),
    sessionId,
    display: { currency: cfg.symbol || '¥', rate },
    today: { date: today, dshCny: todayDsh, codexCny: todayCodex, totalCny: todayTotal, leadCny: leadToday, failedCny: failedToday, failedCalls: failedCallsToday, sessions: todaySessions },
    auto: deps.auto || null,
    codex,
    session: active ? {
      id: active.id, title: active.title, type: active.type, calls: active.calls,
      dshCny: active.dshCostCny, codexCny: active.codexCostCny, totalCny: active.totalCostCny,
      dshCalls: active.dshCalls, codexCalls: active.codexCalls,
      input: active.totalInput, cacheRead: active.totalCacheRead, cacheWrite: active.totalCacheWrite, output: active.totalOutput, reasoning: active.totalReasoning,
      costPerCall: active.costPerCall, models: active.models,
      contextUsed, contextRaw, contextWindow, contextPct,
    } : { id: sessionId, title: '', type: prediction.type, calls: 0, dshCny: 0, codexCny: 0, totalCny: 0, contextUsed, contextRaw, contextWindow, contextPct },
    prediction,
    turnEstimate,
    live,
    burn,
    waterfall,
    waterfalls: { session: sessionWaterfall, day: dayWaterfall },
    items,
    sessionItems,
    dayItems,
    opportunities,
    manualItems,
    longTerm,
    longAutoItems,
    plugins,
    pluginAudit,
    tips,
    peak,
    topSessions: sessions.filter((s) => s.totalCostCny > 0).slice(0, 5).map((s) => ({ id: s.id, title: s.title, type: s.type, totalCny: s.totalCostCny, calls: s.calls })),
    basisNote: '实时费用构成与本轮消耗由插件根据 DSH 会话日志和价格表计算（仅含已完成调用）；费用瀑布只统计可归因的优化估算（上下文压缩、批量工具调用、工具结果整理），不含平台自动缓存与峰谷价差；带「预计」的项为假设性对照，不是账单金额。',
  }
}

function fmtM(n) { const v = num(n); return v >= 1e6 ? `${(v / 1e6).toFixed(2)}M` : v >= 1e3 ? `${(v / 1e3).toFixed(1)}k` : String(Math.round(v)) }
function fmtInt(n) { return Math.round(num(n)).toLocaleString('en-US') }
