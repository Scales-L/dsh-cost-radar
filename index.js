/**
 * @scales-l/dsh-cost-guard（Cordis plugin id: dsh-cost-guard） — Host side (v0.6).
 *
 * 1) Report route: GET /cost-guard/report?id=<session> returns the live fee
 *    breakdown, waterfall savings ledger (only plugin-caused savings), manual
 *    opportunities, long-term view, installed-plugin analysis and the auto
 *    optimizer book for the "DSH Cost Guard" conversation tab and the right sidebar.
 * 2) Settings route: GET/POST /cost-guard/settings persists auto-optimizer
 *    switches under <dshHome>/storages/dsh-cost-guard/settings.json.
 * 3) Automatic optimizations while loaded (all reversible / conservative):
 *    - prune oversized historical tool results via toolResultPruner.pruneSession;
 *    - compact idle sessions whose context pressure crosses the threshold;
 *    - inject a fixed "final review" system-prompt section via systemPrompt.section;
 *    - intercept obviously wasteful tool calls before execution (empty shell
 *      commands, and the same tool + identical arguments repeated immediately:
 *      read-only tools on the 2nd call, other tools on the 3rd call).
 *    Every automatic action is recorded in the auto book and shown in the UI.
 *
 * It never writes cost-meter ledgers, bridge state or session files.
 */
import os from 'node:os'
import path from 'node:path'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import { buildReport, readProjections } from './lib/guard.js'
import { createAutoBook, estimateTokens, recordAuto, summarizeAuto } from './lib/auto.js'

export const name = 'dsh-cost-guard'
export const REPORT_ROUTE = '/cost-guard/report'
export const SETTINGS_ROUTE = '/cost-guard/settings'
const MAP_STEP_LIMIT = 400
const TAIL_STEP_LIMIT = 100
const MAX_SETTINGS_BODY = 4096

const JSON_HEADERS = {
  'content-type': 'application/json; charset=utf-8',
  'cache-control': 'no-store',
  'x-content-type-options': 'nosniff',
}

const PROMPT_REVIEW_NAME = 'dsh-cost-guard:final-review'
const PROMPT_REVIEW_TEXT = [
  '【费用与效率守则 · 最终审查（@scales-l/dsh-cost-guard 自动注入）】',
  '在开始动手前与给出最终答复前，各做一次快速检查：',
  '1. 先读任务单/关键文件再动手；能用一次检索或读取拿到的信息，不拆成多次同类调用。',
  '2. 同一工具、同一参数不要连续重复调用；上一次调用失败时不要原样重试——先读报错、缩小范围或换思路。',
  '3. 命令要给出具体参数，不要发出空命令；能用一条命令完成的事不拆成多条；互不依赖的读取/检索尽量合并成一批。',
  '4. 文件没有变化时不反复重读；改完代码优先用测试/构建结果判断，不要反复打印整段长日志。',
  '5. 最终答复只给结论、证据与下一步；不复述大段日志、不重复粘贴代码、不重复已经说过的内容。',
  '6. 发现重复报错、余额不足或无效循环时立即停下来说明情况。',
].join('\n')

function send(res, status, payload, extra = {}) {
  res.writeHead(status, { ...JSON_HEADERS, ...extra })
  res.end(`${JSON.stringify(payload)}\n`)
}

function clampNum(v, lo, hi, fallback) {
  const n = Number(v)
  return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : fallback
}

export function normalizeSettings(raw, base = {}) {
  const src = raw && typeof raw === 'object' ? raw : {}
  const out = {
    autoOptimize: src.autoOptimize === undefined ? base.autoOptimize !== false : !!src.autoOptimize,
    autoPrune: src.autoPrune === undefined ? base.autoPrune !== false : !!src.autoPrune,
    autoCompact: src.autoCompact === undefined ? base.autoCompact !== false : !!src.autoCompact,
    autoPromptReview: src.autoPromptReview === undefined ? base.autoPromptReview !== false : !!src.autoPromptReview,
    autoCallGuard: src.autoCallGuard === undefined ? base.autoCallGuard !== false : !!src.autoCallGuard,
    autoCompactPct: clampNum(src.autoCompactPct === undefined ? base.autoCompactPct : src.autoCompactPct, 0.3, 0.98, 0.85),
  }
  return out
}

export function settingsPath(dshHome) {
  return path.join(dshHome || os.homedir(), 'storages', 'dsh-cost-guard', 'settings.json')
}

export function loadSettingsSync(dshHome, base = {}) {
  try {
    const raw = JSON.parse(fs.readFileSync(settingsPath(dshHome), 'utf8'))
    return normalizeSettings(raw, base)
  } catch {
    return normalizeSettings({}, base)
  }
}

export async function saveSettings(dshHome, settings) {
  const file = settingsPath(dshHome)
  await fsp.mkdir(path.dirname(file), { recursive: true })
  await fsp.writeFile(file, `${JSON.stringify(normalizeSettings(settings), null, 2)}\n`, 'utf8')
}

export function createSettingsHandler({ settings, onApply, persist, logger } = {}) {
  return async function handleSettings(req, res, peer) {
    if (peer?.principal?.kind !== 'owner') { send(res, 403, { ok: false, error: 'owner access required' }); return }
    if (req.method === 'GET' || req.method === 'HEAD') {
      if (req.method === 'HEAD') { res.writeHead(200, JSON_HEADERS); res.end(); return }
      send(res, 200, { ok: true, settings: { ...settings } })
      return
    }
    if (req.method !== 'POST') { send(res, 405, { ok: false, error: 'method not allowed' }, { allow: 'GET, HEAD, POST' }); return }
    try {
      const chunks = []
      let size = 0
      for await (const chunk of req) {
        size += chunk.length
        if (size > MAX_SETTINGS_BODY) { send(res, 413, { ok: false, error: 'settings body too large' }); return }
        chunks.push(chunk)
      }
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')
      const patch = body && typeof body === 'object' ? body : {}
      const next = normalizeSettings(patch, settings)
      Object.assign(settings, next)
      try { await onApply?.(next) } catch (error) { logger?.warn?.(`[dsh-cost-guard] apply settings failed: ${error?.message || error}`) }
      let persisted = true
      try { await persist?.(next) } catch (error) {
        persisted = false
        logger?.warn?.(`[dsh-cost-guard] persist settings failed: ${error?.message || error}`)
      }
      send(res, 200, { ok: true, settings: { ...settings }, persisted })
    } catch (error) {
      send(res, 400, { ok: false, error: `invalid settings request: ${error?.message || error}` })
    }
  }
}

/**
 * Fetch cost-meter's per-step fee trajectory for one session (map for short
 * sessions, full tail for long ones).
 */
export async function fetchSessionTrajectory(meter, sessionId) {
  if (!meter || typeof meter.getSessionTrajectory !== 'function') return null
  // Full detail is required for two things the chart needs:
  //  - operationGroups / operations metadata (same leaves and colors as the
  //    cost-meter "费用类型构成" treemap), and
  //  - each step's `rows` billing parts, so a single step can show its own pie.
  // `map` drops both (rows: [], groups/operations/operationGroups: []).
  const base = { sessionId, detail: 'full', basis: 'total', order: 'time', displayCurrency: 'CNY', offset: 0 }
  const first = await meter.getSessionTrajectory(base)
  if (!first) return null
  const total = Number(first.totalSteps) || 0
  if (total <= TAIL_STEP_LIMIT) return first
  try {
    // Full detail returns at most 100 steps per page. Walk backwards from the
    // tail (up to 4 pages) so the active turn's steps are complete, then keep
    // the session-wide metadata from the first response.
    const tailOffset = Math.max(0, total - TAIL_STEP_LIMIT)
    const tail = await meter.getSessionTrajectory({ ...base, offset: tailOffset })
    if (!tail || !Array.isArray(tail.steps) || !tail.steps.length) return first
    let steps = [...tail.steps]
    const seen = new Set(steps.map((s) => s.key).filter(Boolean))
    const turnOf = (s) => { const n = Number(s?.turn); return Number.isFinite(n) && n > 0 ? n : 0 }
    const lastTurn = steps.reduce((m, s) => Math.max(m, turnOf(s)), 0)
    let cursor = tailOffset
    for (let page = 1; page < 4 && cursor > 0; page++) {
      const nextOffset = Math.max(0, cursor - TAIL_STEP_LIMIT)
      const older = await meter.getSessionTrajectory({ ...base, offset: nextOffset })
      if (!older || !Array.isArray(older.steps) || !older.steps.length) break
      const fresh = older.steps.filter((s) => !seen.has(s.key))
      for (const s of fresh) {
        if (s.key) seen.add(s.key)
        steps = [s, ...steps]
      }
      cursor = nextOffset
      const olderMaxTurn = older.steps.reduce((m, s) => Math.max(m, turnOf(s)), 0)
      if (olderMaxTurn < lastTurn || !fresh.length) break
    }
    return { ...first, offset: tailOffset, steps, partial: cursor > 0 }
  } catch { /* fall back to the first page */ }
  return first
}

export function createReportHandler({ dshHome, options = {}, logger, cache, costMeter, autoBook, autoConfig, settings, shared } = {}) {
  const state = cache || { projections: new Map() }
  let memo = null
  return async function handleReport(req, res, peer) {
    if (peer?.principal?.kind !== 'owner') {
      send(res, 403, { ok: false, error: 'owner access required' })
      return
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      send(res, 405, { ok: false, error: 'method not allowed' }, { allow: 'GET, HEAD' })
      return
    }
    let url
    try {
      url = new URL(req.url ?? REPORT_ROUTE, 'http://localhost')
    } catch {
      send(res, 400, { ok: false, error: 'bad request url' })
      return
    }
    let id = String(url.searchParams.get('id') || url.searchParams.get('session') || '')
    if (id === 'auto' || id === 'latest') id = String(shared?.lastSessionId || '')
    if (!id) {
      send(res, 409, { ok: false, error: 'no active session observed yet' })
      return
    }
    if (!/^[A-Za-z0-9_.:-]{1,200}$/.test(id)) {
      send(res, 400, { ok: false, error: 'missing or invalid session id' })
      return
    }
    try {
      const now = Date.now()
      if (shared) shared.lastSessionId = id
      if (!memo || memo.id !== id || now - memo.at > 3000) {
        let trajectory = null
        try {
          const meter = typeof costMeter === 'function' ? costMeter() : costMeter
          trajectory = await fetchSessionTrajectory(meter, id)
        } catch (error) {
          logger?.warn?.(`[dsh-cost-guard] trajectory unavailable: ${error?.message || error}`)
        }
        const report = await buildReport({ dshHome, sessionId: id, nowMs: now, options, cache: state, deps: { ...(trajectory ? { trajectory } : {}), ...(autoBook ? { autoBook } : {}) } })
        memo = { id, at: now, report }
        try {
          const steps = Number(report.live?.session?.totalSteps) || 0
          const cost = Number(report.live?.session?.costCny) || 0
          if (shared?.avgStep) shared.avgStep.set(id, { cny: steps > 0 && cost > 0 ? cost / steps : 0.012, at: now })
        } catch { /* ignore */ }
      }
      const payload = JSON.parse(JSON.stringify(memo.report))
      payload.auto = autoBook
        ? summarizeAuto(autoBook, { sessionId: id, enabled: !!(settings ? settings.autoOptimize : autoConfig?.enabled !== false), thresholds: autoConfig || {}, diag: autoBook.diag })
        : (payload.auto || null)
      if (settings) payload.settings = { ...settings }
      if (shared) payload.promptReview = { active: !!shared.promptActive, enabled: !!(settings?.autoOptimize && settings?.autoPromptReview) }
      if (req.method === 'HEAD') {
        res.writeHead(200, JSON_HEADERS)
        res.end()
        return
      }
      send(res, 200, payload)
    } catch (error) {
      logger?.warn?.(`[dsh-cost-guard] report failed: ${error?.message || error}`)
      send(res, 500, { ok: false, error: error?.message || String(error) })
    }
  }
}

// ---------------------------------------------------------------------------
// Automatic prompt section (final review)
// ---------------------------------------------------------------------------

export function setupPromptReview(ctx, { getEnabled, logger } = {}) {
  let scoped = null
  let dispose = null
  let active = false
  const apply = (on) => {
    if (!scoped) return false
    try {
      if (on && !active) {
        const d = scoped.systemPrompt.section({ name: PROMPT_REVIEW_NAME, order: 9510, text: PROMPT_REVIEW_TEXT })
        dispose = typeof d === 'function' ? d : (d && typeof d.dispose === 'function' ? () => d.dispose() : null)
        active = true
      } else if (!on && active) {
        if (dispose) { try { dispose() } catch { /* ignore */ } dispose = null }
        active = false
      }
      return true
    } catch (error) {
      logger?.warn?.(`[dsh-cost-guard] prompt review section failed: ${error?.message || error}`)
      return false
    }
  }
  try {
    if (typeof ctx.inject === 'function') {
      ctx.inject(['systemPrompt'], (sctx) => {
        scoped = sctx
        try {
          sctx.effect(() => {
            apply(getEnabled?.() !== false)
            return () => { try { if (dispose) dispose() } catch { /* ignore */ } dispose = null; active = false }
          }, 'dsh-cost-guard: prompt review')
        } catch { apply(getEnabled?.() !== false) }
      })
    } else if (ctx.systemPrompt && typeof ctx.systemPrompt.section === 'function') {
      scoped = ctx
      apply(getEnabled?.() !== false)
    }
  } catch (error) { logger?.warn?.(`[dsh-cost-guard] prompt review setup failed: ${error?.message || error}`) }
  return { apply, name: PROMPT_REVIEW_NAME, get active() { return active }, text: PROMPT_REVIEW_TEXT }
}

// ---------------------------------------------------------------------------
// Automatic tool-call guard (empty shell commands, consecutive duplicate calls)
// ---------------------------------------------------------------------------

const SHELL_TOOL_RE = /^(pwsh|powershell|bash|sh|shell|cmd|terminal|exec)$/i
const READ_ONLY_TOOLS = new Set(['read', 'read_file', 'grep', 'glob', 'ls', 'list_dir', 'find', 'search', 'web_search', 'web_fetch', 'read_image', 'view_image', 'stat'])

function stableStringify(v, depth = 0) {
  try {
    if (v === null || typeof v !== 'object') return JSON.stringify(v)
    if (depth > 4) return '"…"'
    if (Array.isArray(v)) return `[${v.slice(0, 30).map((x) => stableStringify(x, depth + 1)).join(',')}]`
    const keys = Object.keys(v).sort().slice(0, 40)
    return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify(v[k], depth + 1)}`).join(',')}}`
  } catch { return String(v) }
}

export function createToolGuard({ getSettings, logger, autoBook, estimateStepCny, sessionIdOf } = {}) {
  const states = new Map()
  const stateOf = (sid) => {
    let st = states.get(sid)
    if (!st) { st = { lastKey: '', streak: 0, lastAt: 0 }; states.set(sid, st); if (states.size > 60) states.delete(states.keys().next().value) }
    return st
  }
  const resetAgent = (agent) => {
    try { const sid = sessionIdOf?.(agent); if (sid) states.delete(sid) } catch { /* ignore */ }
  }
  const block = (sid, name, count, reason, detail) => {
    const cny = Math.max(0, Number(estimateStepCny?.(sid)) || 0.012)
    try {
      recordAuto(autoBook, {
        sessionId: sid || '', kind: 'guard', ok: true, label: '拦截无效工具调用',
        detail: `${detail}；按该会话每步均价 ¥${cny.toFixed(4)} 估算避免一次步骤`,
        avoidedCny: cny,
      })
    } catch { /* ignore */ }
    try { logger?.info?.(`[dsh-cost-guard] blocked ${name} in ${sid}: ${reason}`) } catch { /* ignore */ }
    return { kind: 'deny', reason }
  }
  const onPreTool = async (exec, next) => {
    let settings = {}
    try { settings = getSettings?.() || {} } catch { settings = {} }
    if (!(settings.autoOptimize !== false && settings.autoCallGuard !== false)) return next()
    try {
      const name = String(exec?.name || '').trim()
      const args = exec?.arguments
      const sid = String(sessionIdOf?.(exec?.agent) || '')
      const st = stateOf(sid || '__global__')
      const now = Date.now()
      if (SHELL_TOOL_RE.test(name)) {
        const cmd = args && typeof args === 'object' ? (args.command ?? args.cmd ?? args.script ?? args.input ?? '') : ''
        if (typeof cmd === 'string' && cmd.trim() === '') {
          const id = sid
          return block(id, name, 1, '[DSH Cost Guard] 检测到空命令：它不会产生任何效果，已拦截。请给出实际命令，或直接跳过这一步。', `拦截了空白的 ${name} 调用`)
        }
      }
      const key = `${name}:${stableStringify(args)}`
      const limit = READ_ONLY_TOOLS.has(name) ? 1 : 2 // previous consecutive count at which we deny
      if (st.lastKey === key && st.streak >= limit && now - st.lastAt < 180000) {
        const nextCount = st.streak + 1
        return block(sid, name, nextCount,
          `[DSH Cost Guard] 已拦截重复调用：${name} 以完全相同的参数连续执行了 ${st.streak} 次，结果不会变；再跑一次只会重复消耗。请换参数、换思路，或直接汇报已有结果。`,
          `拦截了 ${name} 的第 ${nextCount} 次连续相同参数调用（未执行）`)
      }
      if (st.lastKey === key) st.streak += 1
      else { st.lastKey = key; st.streak = 1 }
      st.lastAt = now
      return next()
    } catch (error) {
      logger?.warn?.(`[dsh-cost-guard] tool guard failed open: ${error?.message || error}`)
      return next()
    }
  }
  return { onPreTool, resetAgent, states }
}

// ---------------------------------------------------------------------------
// Auto optimizer (prune + compact)
// ---------------------------------------------------------------------------

export function setupAutoOptimizer(ctx, { dshHome, logger, autoBook, autoConfig } = {}) {
  const live = new Map()
  const projCache = new Map()
  const cacheDir = path.join(dshHome || '', 'storages', 'session_projcache', 'sessions')
  const lastPruneAt = new Map()
  const lastCompactAt = new Map()
  const lastNoteAt = new Map()
  const sessionIdOf = (agent) => {
    try { return String(agent?.id || agent?.session?.id || agent?.sessionId || '') || '' } catch { return '' }
  }
  const noteError = (id, kind, message) => {
    const text = String(message?.message || message || '').slice(0, 200)
    autoBook.lastError = `${kind}: ${text}`
    try { logger?.warn?.(`[dsh-cost-guard] auto ${kind} skipped: ${text}`) } catch { /* ignore */ }
  }
  const register = (payload) => {
    try {
      const agent = payload?.agent ?? payload
      if (!agent || typeof agent !== 'object') return
      const id = sessionIdOf(agent)
      if (!id) return
      live.set(id, agent)
      try {
        const scoped = agent.ctx
        const get = typeof scoped?.get === 'function' ? (n) => scoped.get(n) : () => null
        autoBook.diag = {
          ...(autoBook.diag || {}),
          sessionId: id,
          keys: Object.keys(agent).slice(0, 40),
          hasSession: !!agent.session,
          hasWhenIdle: typeof agent.whenIdle === 'function',
          hasPruner: !!get('toolResultPruner'),
          hasCompaction: !!get('compaction'),
          sessionKeys: agent.session && typeof agent.session === 'object' ? Object.keys(agent.session).slice(0, 24) : [],
        }
      } catch (error) { autoBook.lastError = `diag: ${String(error?.message || error)}` }
    } catch { /* ignore */ }
  }

  const tryPrune = (id, agent) => {
    if (!autoConfig.enabled || !autoConfig.prune) return
    const now = Date.now()
    if (now - (lastPruneAt.get(id) || 0) < autoConfig.pruneEveryMs) return
    lastPruneAt.set(id, now)
    try {
      const scoped = agent?.ctx
      const pruner = typeof scoped?.get === 'function' ? scoped.get('toolResultPruner') : null
      if (!pruner || typeof pruner.pruneSession !== 'function') return
      const session = agent.session
      if (!session) return
      const res = pruner.pruneSession(session)
      const charsRemoved = Number(res?.charsRemoved) || 0
      const prunedBlocks = Array.isArray(res?.pruned) ? res.pruned.length : 0
      if (charsRemoved > 0) {
        const tokensSaved = estimateTokens(charsRemoved)
        recordAuto(autoBook, {
          sessionId: id, kind: 'prune', ok: true, label: '自动修剪超大工具结果',
          detail: `裁剪 ${prunedBlocks} 条历史工具结果（可逆影子替换），释放 ${charsRemoved.toLocaleString('en-US')} 字符 ≈ ${tokensSaved.toLocaleString('en-US')} tokens`,
          charsRemoved, tokensSaved, prunedBlocks,
        })
      }
    } catch (error) {
      const k = `prune:${id}`
      if (Date.now() - (lastNoteAt.get(k) || 0) > 300000) { lastNoteAt.set(k, Date.now()); noteError(id, 'prune', error) }
    }
  }

  const tryCompact = async (id, agent, proj) => {
    if (!autoConfig.enabled || !autoConfig.compact) return
    if (!proj || !(Number(proj.contextWindow) > 0)) return
    const pct = Number(proj.contextUsed) / Number(proj.contextWindow)
    if (!(pct >= autoConfig.compactPct)) return
    if (proj.turnOpen) return
    const now = Date.now()
    if (now - (lastCompactAt.get(id) || 0) < autoConfig.compactCooldownMs) return
    lastCompactAt.set(id, now)
    const pctText = `${(pct * 100).toFixed(0)}%`
    try {
      const scoped = agent?.ctx
      const compaction = typeof scoped?.get === 'function' ? scoped.get('compaction') : null
      if (!compaction || typeof compaction.compactNow !== 'function') return
      const ac = new AbortController()
      const timer = setTimeout(() => ac.abort(), 120000)
      timer.unref?.()
      let res = null
      try { res = await compaction.compactNow(agent, ac.signal) } finally { clearTimeout(timer) }
      if (res) {
        const shadowed = Number(res.shadowedTokens ?? res.shadowedTokenCount ?? 0) || 0
        recordAuto(autoBook, {
          sessionId: id, kind: 'compact', ok: true, label: '自动压缩上下文',
          detail: `上下文压力 ${pctText} ≥ 阈值 ${(autoConfig.compactPct * 100).toFixed(0)}%，自动压缩完成${shadowed ? `，影子化约 ${Math.round(shadowed).toLocaleString('en-US')} tokens` : ''}`,
          tokensSaved: shadowed,
        })
      } else {
        recordAuto(autoBook, {
          sessionId: id, kind: 'compact', ok: false, label: '自动压缩上下文（未执行）',
          detail: `上下文压力 ${pctText} ≥ 阈值 ${(autoConfig.compactPct * 100).toFixed(0)}%，但当前预设/策略拒绝了自动压缩（如由其他压缩插件接管）；已跳过，冷却期内不再重试。`,
        })
      }
    } catch (error) {
      recordAuto(autoBook, {
        sessionId: id, kind: 'compact', ok: false, label: '自动压缩上下文（未成功）',
        detail: `尝试自动压缩被拒绝或失败：${String(error?.message || error).slice(0, 160)}`,
      })
    }
  }

  let sweeping = false
  const sweep = async () => {
    if (sweeping) return
    sweeping = true
    try {
      if (autoConfig.enabled && autoConfig.prune) {
        for (const [id, agent] of [...live.entries()]) {
          try { tryPrune(id, agent) } catch { /* ignore */ }
        }
      }
      if (autoConfig.enabled && autoConfig.compact) {
        let projections = new Map()
        try { projections = await readProjections(cacheDir, projCache) } catch { projections = new Map() }
        for (const [id, agent] of [...live.entries()]) {
          try { await tryCompact(id, agent, projections.get(id) || null) } catch { /* ignore */ }
        }
      }
    } finally {
      sweeping = false
      autoBook.diag = { ...(autoBook.diag || {}), liveAgents: live.size, lastSweepAt: Date.now() }
    }
  }

  let agentsSvc = null
  try { agentsSvc = (typeof ctx.get === 'function' ? ctx.get('agents') : undefined) || ctx.agents || null } catch { agentsSvc = null }
  try {
    const initial = typeof agentsSvc?.list === 'function' ? agentsSvc.list() : null
    if (Array.isArray(initial)) initial.forEach(register)
    else if (initial && typeof initial.then === 'function') initial.then((arr) => { if (Array.isArray(arr)) arr.forEach(register) }).catch(() => {})
    autoBook.diag = { ...(autoBook.diag || {}), hasAgentsSvc: !!agentsSvc, liveAgents: live.size }
  } catch (error) { autoBook.lastError = `agents: ${String(error?.message || error)}` }
  let offCreated = null
  let offDisposed = null
  try {
    if (typeof ctx.on === 'function') {
      offCreated = ctx.on('agent/created', register)
      offDisposed = ctx.on('agent/disposed', (payload) => {
        try { const id = sessionIdOf(payload?.agent ?? payload); if (id) live.delete(id) } catch { /* ignore */ }
      })
    }
  } catch (error) { noteError('', 'listen', error) }

  const timer = setInterval(() => { void sweep() }, autoConfig.pruneEveryMs)
  timer.unref?.()
  if (typeof ctx.effect === 'function') {
    ctx.effect(() => () => {
      clearInterval(timer)
      try { offCreated?.() } catch { /* ignore */ }
      try { offDisposed?.() } catch { /* ignore */ }
    }, 'dsh-cost-guard: auto optimizer')
  }
  void sweep()
  return { sweep, live }
}

export function apply(ctx, config = {}) {
  const env = process.env
  const dshHome = config.dshHome || env.DSH_HOME || path.join(os.homedir(), '.dsh')
  const logger = {
    info: (...args) => console.log(...args),
    warn: (...args) => console.warn(...args),
    error: (...args) => console.error(...args),
  }
  const options = {
    contextWarnPct: Number(config.contextWarnPct) || undefined,
    contextHardPct: Number(config.contextHardPct) || undefined,
    contextTargetTokens: Number(config.contextTargetTokens) || undefined,
    dailyBudgetCny: Number(config.dailyBudgetCny) || undefined,
    reviewTargetRatio: Number(config.reviewTargetRatio) || undefined,
    outputTrimRatio: config.outputTrimRatio !== undefined ? Number(config.outputTrimRatio) : undefined,
    longTermDays: Number(config.longTermDays) || undefined,
    taskTypes: config.taskTypes && typeof config.taskTypes === 'object' ? config.taskTypes : undefined,
  }
  for (const k of Object.keys(options)) if (options[k] === undefined || Number.isNaN(options[k])) delete options[k]

  const defaults = {
    autoOptimize: config.autoOptimize !== false,
    autoPrune: config.autoPrune !== false,
    autoCompact: config.autoCompact !== false,
    autoPromptReview: config.autoPromptReview !== false,
    autoCallGuard: config.autoCallGuard !== false,
    autoCompactPct: clampNum(config.autoCompactPct, 0.3, 0.98, 0.85),
  }
  const settings = loadSettingsSync(dshHome, defaults)
  const autoConfig = {
    get enabled() { return settings.autoOptimize },
    get prune() { return settings.autoOptimize && settings.autoPrune },
    get compact() { return settings.autoOptimize && settings.autoCompact },
    get compactPct() { return settings.autoCompactPct },
    pruneEveryMs: Math.max(8000, Number(config.autoPruneEveryMs) || 30000),
    compactCooldownMs: Math.max(60000, Number(config.autoCompactCooldownMs) || 600000),
  }
  const autoBook = createAutoBook()
  const shared = { avgStep: new Map(), promptActive: false }

  const sessionIdOf = (agent) => {
    try { return String(agent?.id || agent?.session?.id || agent?.sessionId || '') || '' } catch { return '' }
  }

  let autoApi = null
  try { autoApi = setupAutoOptimizer(ctx, { dshHome, logger, autoBook, autoConfig }) } catch (error) { logger.warn('[dsh-cost-guard] auto optimizer failed to start', error) }

  // final-review prompt section
  let promptReview = null
  try {
    promptReview = setupPromptReview(ctx, { getEnabled: () => !!(settings.autoOptimize && settings.autoPromptReview), logger })
  } catch (error) { logger.warn('[dsh-cost-guard] prompt review failed to start', error) }
  const syncPromptActive = () => { shared.promptActive = !!(promptReview && promptReview.active) }
  const promptTimer = setInterval(syncPromptActive, 2000)
  promptTimer.unref?.()
  syncPromptActive()

  // automatic tool-call guard
  let toolGuard = null
  try {
    toolGuard = createToolGuard({
      getSettings: () => settings, logger, autoBook,
      estimateStepCny: (sid) => {
        const rec = shared.avgStep.get(sid)
        return rec && rec.cny > 0 ? rec.cny : 0.012
      },
      sessionIdOf,
    })
    let offPre = null, offClaimed = null, offDisposed = null
    if (typeof ctx.on === 'function') {
      offPre = ctx.on('tools/pre-execute', toolGuard.onPreTool)
      offClaimed = ctx.on('agent/inbox/claimed', (payload) => { try { toolGuard.resetAgent(payload?.agent ?? payload) } catch { /* ignore */ } })
      offDisposed = ctx.on('agent/disposed', (payload) => { try { toolGuard.resetAgent(payload?.agent ?? payload) } catch { /* ignore */ } })
      if (typeof ctx.effect === 'function') {
        ctx.effect(() => () => { try { offPre?.() } catch { /* ignore */ } try { offClaimed?.() } catch { /* ignore */ } try { offDisposed?.() } catch { /* ignore */ } clearInterval(promptTimer) }, 'dsh-cost-guard: tool guard')
      }
    }
    autoBook.diag = { ...(autoBook.diag || {}), hasToolGuard: true, hasPromptReview: !!promptReview }
  } catch (error) { logger.warn('[dsh-cost-guard] tool guard registration failed', error) }

  let registered = false
  const readCostMeter = () => {
    try { return typeof ctx.get === 'function' ? ctx.get('costMeter') : undefined } catch { return undefined }
  }
  try {
    if (typeof ctx.inject === 'function') {
      ctx.inject(['webServer'], (webCtx) => {
        try {
          webCtx.effect(
            () => webCtx.webServer.register({
              kind: 'exact', auth: 'required', path: REPORT_ROUTE,
              handler: createReportHandler({ dshHome, options, logger, costMeter: readCostMeter, autoBook, autoConfig, settings, shared }),
            }),
            'dsh-cost-guard: report route',
          )
          webCtx.effect(
            () => webCtx.webServer.register({
              kind: 'exact', auth: 'required', path: SETTINGS_ROUTE,
              handler: createSettingsHandler({
                settings, logger,
                onApply: () => { syncPromptActive(); setTimeout(syncPromptActive, 300) },
                persist: (next) => saveSettings(dshHome, next),
              }),
            }),
            'dsh-cost-guard: settings route',
          )
          registered = true
          logger.info(`[dsh-cost-guard] ready: ${REPORT_ROUTE}, ${SETTINGS_ROUTE} (auto: ${settings.autoOptimize ? 'on' : 'off'})`)
        } catch (error) {
          logger.warn('[dsh-cost-guard] route registration failed', error)
        }
      })
    }
  } catch (error) {
    logger.warn('[dsh-cost-guard] webServer injection failed', error)
  }
  return { registered, dshHome, auto: settings.autoOptimize, hasAutoApi: !!autoApi, settings }
}
