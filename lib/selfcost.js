import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import zlib from 'node:zlib'

const DEFAULT_PRICING = JSON.parse(fs.readFileSync(new URL('./self-pricing.json', import.meta.url), 'utf8'))
const num = (v) => { const n = Number(v); return Number.isFinite(n) && n > 0 ? n : 0 }
const toNum = (v) => { const n = Number(v); return Number.isFinite(n) ? n : 0 }

export function defaultPricing() { return DEFAULT_PRICING }

function cleanPricing(raw, base = DEFAULT_PRICING) {
  const src = raw && typeof raw === 'object' ? raw : {}
  const rate = num(src.fxRates?.CNY) || num(src.exchangeRate) || num(base.exchangeRate) || 1
  return {
    currency: src.currency || 'CNY',
    symbol: src.symbol || '¥',
    exchangeRate: rate,
    fxRates: { ...(src.fxRates || {}), CNY: rate },
    peakEnabled: src.peakEnabled !== undefined ? src.peakEnabled !== false : base.peakEnabled !== false,
    peakEffectiveAt: src.peakEffectiveAt || base.peakEffectiveAt || '',
    peakWindows: Array.isArray(src.peakWindows) && src.peakWindows.length ? src.peakWindows : (base.peakWindows || []),
    peakHolidays: Array.isArray(src.peakHolidays) ? src.peakHolidays : (base.peakHolidays || []),
    prices: src.prices && typeof src.prices === 'object' ? src.prices : base.prices,
  }
}

export async function loadSelfPricing(dshHome, cache) {
  const custom = dshHome ? path.join(dshHome, 'storages', 'dsh-cost-guard', 'pricing.json') : ''
  if (custom) {
    try {
      const st = await fsp.stat(custom)
      if (cache) {
        if (!cache.pricing || cache.pricing.path !== custom || cache.pricing.mtimeMs !== st.mtimeMs) {
          cache.pricing = { path: custom, mtimeMs: st.mtimeMs, value: cleanPricing(JSON.parse(await fsp.readFile(custom, 'utf8'))) }
        }
        return cache.pricing.value
      }
      return cleanPricing(JSON.parse(await fsp.readFile(custom, 'utf8')))
    } catch { /* fall through to the meter ledger / bundled snapshot */ }
  }
  // The meter ledger is only a price-table source here; its recorded costs are
  // never read. When the meter is absent the bundled snapshot is used instead.
  const ledgerPath = dshHome ? path.join(dshHome, 'storages', 'cost-meter', 'ledger.json') : ''
  if (ledgerPath) {
    try {
      const st = await fsp.stat(ledgerPath)
      if (cache) {
        if (!cache.pricing || cache.pricing.path !== ledgerPath || cache.pricing.mtimeMs !== st.mtimeMs) {
          const ledger = JSON.parse(await fsp.readFile(ledgerPath, 'utf8'))
          cache.pricing = { path: ledgerPath, mtimeMs: st.mtimeMs, value: cleanPricing(ledger?.config || {}) }
        }
        return cache.pricing.value
      }
      const ledger = JSON.parse(await fsp.readFile(ledgerPath, 'utf8'))
      return cleanPricing(ledger?.config || {})
    } catch { /* fall through to the bundled snapshot */ }
  }
  return cleanPricing(DEFAULT_PRICING)
}

export function normalizeUsage(u) {
  return {
    input: num(u?.inputTokens ?? u?.promptTokens ?? u?.input),
    output: num(u?.outputTokens ?? u?.completionTokens ?? u?.output),
    cacheRead: num(u?.cacheReadTokens ?? u?.cachedInputTokens ?? u?.cacheRead),
    cacheWrite: num(u?.cacheWriteTokens ?? u?.cacheCreationInputTokens ?? u?.cacheWrite),
    reasoning: num(u?.reasoningTokens ?? u?.reasoning),
  }
}

function modelNames(model) {
  const raw = String(model || '').trim().toLowerCase()
  const short = raw.split('/').pop()
  return raw === short ? [raw] : [raw, short]
}

function entryFor(prices, provider, model) {
  const models = prices?.models || {}
  const providers = prices?.providers || {}
  const p = String(provider || '').trim().toLowerCase()
  const provKeys = Object.keys(providers)
  const provKey = provKeys.find((k) => k.toLowerCase() === p)
    || provKeys.find((k) => p && (p.includes(k.toLowerCase()) || k.toLowerCase().includes(p)))
  const names = modelNames(model)
  let entry = null
  if (provKey) {
    for (const name of names) { const hit = providers[provKey]?.models?.[name] ?? providers[provKey]?.models?.[String(model || '').trim()]; if (hit) { entry = hit; break } }
  }
  if (!entry) {
    for (const name of names) { const hit = models[name] ?? models[String(model || '').trim()]; if (hit) { entry = hit; break } }
  }
  if (!entry && !provKey) {
    const hits = []
    for (const k of provKeys) for (const name of names) { const hit = providers[k]?.models?.[name]; if (hit && !hits.includes(hit)) hits.push(hit) }
    if (hits.length === 1) entry = hits[0]
  }
  return entry || prices?.default || null
}

function isPeakAt(config, atMs) {
  const cfg = config || {}
  const effective = Date.parse(cfg.peakEffectiveAt || '') || 0
  if (cfg.peakEnabled === false || atMs < effective) return false
  const windows = Array.isArray(cfg.peakWindows) && cfg.peakWindows.length ? cfg.peakWindows : [{ start: 1, end: 4 }, { start: 6, end: 10 }]
  const hour = new Date(atMs).getUTCHours()
  const dateKey = new Date(atMs).toISOString().slice(0, 10)
  const holiday = Array.isArray(cfg.peakHolidays) && cfg.peakHolidays.includes(dateKey)
  return !holiday && windows.some((w) => hour >= toNum(w.start) && hour < toNum(w.end))
}

function tierFor(config, provider, model, atMs, totalInput) {
  const entry = entryFor(config?.prices, provider, model)
  if (!entry || typeof entry !== 'object') return { tier: null, entry: null, priced: false }
  let tier = { ...entry }
  // Historical rate rows apply to requests before their `before` instant.
  if (Array.isArray(entry.rateHistory)) {
    const row = entry.rateHistory.find((r) => !r.before || atMs < Date.parse(r.before))
    if (row) tier = { ...tier, ...row }
  }
  const peak = isPeakAt(config, atMs)
  if (entry.peak && entry.offPeak) {
    const windowRates = peak ? entry.peak : entry.offPeak
    if (windowRates && typeof windowRates === 'object') tier = { ...tier, ...windowRates }
  }
  if (entry.longContext && totalInput > num(entry.longContext.aboveInputTokens)) {
    const lc = entry.longContext
    const windowRates = peak ? lc.peak : lc.offPeak
    tier = { ...tier, ...lc, ...(windowRates && typeof windowRates === 'object' ? windowRates : {}) }
    delete tier.longContext
  }
  const priced = Number.isFinite(Number(tier.cacheMiss)) && Number.isFinite(Number(tier.output))
  return { tier, entry, priced }
}

export function quoteUsage(config, provider, model, usage, atMs = Date.now()) {
  const u = normalizeUsage(usage)
  const totalInput = u.input + u.cacheRead + u.cacheWrite
  const { tier, priced } = tierFor(config, provider, model, atMs, totalInput)
  if (!priced) {
    return {
      costUsd: 0, priced: false, rows: [
        ...(u.cacheRead > 0 ? [{ bucket: 'cacheRead', tokens: u.cacheRead, cost: 0 }] : []),
        ...(u.input > 0 ? [{ bucket: 'input', tokens: u.input, cost: 0 }] : []),
        ...(u.cacheWrite > 0 ? [{ bucket: 'cacheWrite', tokens: u.cacheWrite, cost: 0 }] : []),
        ...(u.output > 0 ? [{ bucket: 'output', tokens: u.output, cost: 0 }] : []),
        ...(u.reasoning > 0 ? [{ bucket: 'reasoning', tokens: u.reasoning, cost: 0 }] : []),
      ],
    }
  }
  const million = (tokens, price) => (tokens * toNum(price)) / 1_000_000
  const amounts = {
    cacheRead: million(u.cacheRead, tier.cacheHit),
    input: million(u.input, tier.cacheMiss),
    cacheWrite: million(u.cacheWrite, tier.cacheWrite ?? tier.cacheMiss),
    output: million(u.output, tier.output),
    reasoning: million(u.reasoning, tier.reasoning),
  }
  const rows = []
  for (const bucket of ['cacheRead', 'input', 'cacheWrite', 'output', 'reasoning']) {
    if (u[bucket] > 0) rows.push({ bucket, tokens: u[bucket], cost: amounts[bucket] })
  }
  const costUsd = Object.values(amounts).reduce((a, b) => a + b, 0)
  return { costUsd, priced: true, rows }
}

export function parseSessionEvents(text, { sessionId = '', title = '' } = {}) {
  let id = sessionId
  let titleText = title
  let createdAt = 0
  let seeded = false
  let lastAssistantAt = 0
  let headerProvider = ''
  let headerModel = ''
  const steps = new Map()
  const tools = new Map()
  let order = 0
  for (const line of String(text || '').split('\n')) {
    if (!line.trim()) continue
    let ev
    try { ev = JSON.parse(line) } catch { continue }
    const data = ev?.data && typeof ev.data === 'object' ? ev.data : {}
    const atMs = toNum(ev.time ?? ev.timestamp ?? data.time ?? data.timestamp)
    if (ev.type === 'session') {
      id = String(ev.id || data.id || data.sessionId || id)
      createdAt = toNum(ev.createdAt ?? data.createdAt ?? ev.time)
      seeded = ev.isSeeded === true || data.isSeeded === true
    } else if (ev.type === 'session/title') {
      titleText = String(data.title || titleText)
    } else if (ev.type === 'session/title-llm-request') {
      /* title generation requests are not billed as assistant steps here */
    } else if (ev.type === 'request/header') {
      headerProvider = String(data?.header?.config?.provider || data?.config?.provider || headerProvider)
      headerModel = String(data?.header?.config?.model || data?.config?.model || headerModel)
    } else if (ev.type === 'assistant/message') {
      const turn = toNum(data.turn)
      const step = toNum(data.step)
      if (!(turn > 0 && step > 0)) continue
      const u = normalizeUsage(data.usage)
      if (!(u.input + u.output + u.cacheRead + u.cacheWrite + u.reasoning > 0)) continue
      const key = `${turn}:${step}`
      const message = data.message && typeof data.message === 'object' ? data.message : {}
      const source = message.source && typeof message.source === 'object' ? message.source : {}
      const provider = String(source.provider || message.provider || headerProvider || '')
      const model = String(source.model || message.model || headerModel || 'unknown')
      steps.set(key, {
        key, turn, step, provider, model, usage: u, atMs,
        time: atMs, seq: toNum(ev.seq), order: order++,
      })
      if (atMs > lastAssistantAt) lastAssistantAt = atMs
    } else if (ev.type === 'tool/call') {
      const turn = toNum(data.turn)
      const step = toNum(data.step)
      if (!(turn > 0 && step > 0)) continue
      const key = `${turn}:${step}`
      const name = String(data.name || data.tool || data.toolName || data.call?.name || '').trim()
      if (name) {
        const list = tools.get(key) || []
        list.push(name)
        tools.set(key, list)
      }
    }
  }
  const list = [...steps.values()]
    .sort((a, b) => a.order - b.order || a.atMs - b.atMs)
    // Seeded sessions copy the parent's history at fork time. Those copied
    // calls were already billed under the parent session, so only calls made
    // by this session after its creation belong to it.
    .filter((s) => !seeded || !(createdAt > 0) || s.atMs >= createdAt)
    .map((s) => ({ ...s, tools: [...new Set(tools.get(s.key) || [])] }))
  if (id && !id.startsWith('session-')) id = `session-${id}`
  return { id, title: titleText, createdAt, seeded, lastAssistantAt, steps: list }
}

function dayKeyLocal(ms) {
  const d = new Date(ms)
  const p = (n) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`
}

function priceStep(config, step) {
  const q = quoteUsage(config, step.provider, step.model, step.usage, step.atMs)
  return {
    key: `self-${step.turn}-${step.step}`,
    turn: step.turn, step: step.step, kind: 'model', tools: step.tools,
    atMs: step.atMs, cost: q.costUsd, apiCost: q.costUsd, calls: 1,
    unpriced: !q.priced, rows: q.rows,
  }
}

function summarizeSteps(rec, rate) {
  const days = {}
  let total = 0
  for (const step of rec.steps) {
    const day = dayKeyLocal(step.atMs)
    const d = days[day] || (days[day] = { cost: 0, calls: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0, models: {} })
    d.cost += step.cost
    d.calls += 1
    for (const k of ['input', 'output', 'cacheRead', 'cacheWrite', 'reasoning']) d[k] += step.usage[k]
    const mk = `${step.provider}/${step.model}`
    const m = d.models[mk] || (d.models[mk] = { cost: 0, calls: 0, unpriced: false })
    m.cost += step.cost
    m.calls += 1
    m.unpriced = m.unpriced || step.unpriced
    total += step.cost
  }
  return { id: rec.id, title: rec.title, total, days, lastAssistantAt: rec.lastAssistantAt }
}

async function readSessionFile(file) {
  const buf = await fsp.readFile(file)
  const text = file.endsWith('.zstd') ? zlib.zstdDecompressSync(buf).toString('utf8') : buf.toString('utf8')
  return text
}

async function listSessionFiles(dshHome) {
  const root = path.join(dshHome, 'sessions')
  const out = []
  let workspaces
  try { workspaces = await fsp.readdir(root, { withFileTypes: true }) } catch { return out }
  for (const ws of workspaces) {
    if (!ws.isDirectory()) continue
    const wsDir = path.join(root, ws.name)
    let sessions
    try { sessions = await fsp.readdir(wsDir, { withFileTypes: true }) } catch { continue }
    for (const s of sessions) {
      if (!s.isDirectory()) continue
      const sd = path.join(wsDir, s.name)
      for (const name of ['session.v4.jsonl.zstd', 'session.v4.jsonl', 'session.jsonl.zstd', 'session.jsonl']) {
        const candidate = path.join(sd, name)
        try { if ((await fsp.stat(candidate)).isFile()) { out.push(candidate); break } } catch { /* next */ }
      }
    }
  }
  return out
}

/**
 * Rebuild cost data from DSH's own session logs (`assistant/message` usage +
 * provider/model) using the bundled or configured price table. No cost-meter
 * ledger or API is read for the numbers. File summaries are cached in memory
 * and only re-parsed when size/mtime changes; the active session is always
 * re-read so its growing tail is current.
 */
export async function buildSelfLedger({ dshHome, sessionId, nowMs = Date.now(), cache, pricing } = {}) {
  if (!dshHome) throw new Error('buildSelfLedger requires dshHome')
  const state = cache || {}
  if (!(state.files instanceof Map)) state.files = new Map()
  const config = pricing ? cleanPricing(pricing) : await loadSelfPricing(dshHome, state)
  const rate = num(config.exchangeRate) || 1
  const files = await listSessionFiles(dshHome)
  const requestedId = String(sessionId || '').replace(/^session-/, '')
  const canonicalCurrentId = requestedId ? `session-${requestedId}` : ''
  const records = []
  let currentRec = null
  for (const file of files) {
    let st
    try { st = await fsp.stat(file) } catch { continue }
    const folderUuid = path.basename(path.dirname(file)).replace(/^session-/, '')
    const folderId = `session-${folderUuid}`
    let rec = state.files.get(file)
    const isCurrent = !!requestedId && folderUuid === requestedId
    if (isCurrent || !rec || rec.size !== st.size || rec.mtimeMs !== st.mtimeMs) {
      try {
        const parsed = parseSessionEvents(await readSessionFile(file), { sessionId: folderId })
        if (!parsed.id) parsed.id = folderId
        const steps = parsed.steps.map((s) => { const p = priceStep(config, s); return { ...p, usage: s.usage, provider: s.provider, model: s.model } })
        rec = { size: st.size, mtimeMs: st.mtimeMs, id: parsed.id, title: parsed.title, lastAssistantAt: parsed.lastAssistantAt, steps }
        rec.summary = summarizeSteps(rec, rate)
        rec.trajectory = {
          cost: steps.reduce((a, s) => a + s.cost, 0), apiCost: steps.reduce((a, s) => a + s.cost, 0),
          totalSteps: steps.length, totalCalls: steps.length, steps, operations: [], operationGroups: [],
        }
        rec.expandable = false
        if (!isCurrent && steps.length > 0) { rec.summary = summarizeSteps(rec, rate); delete rec.steps; delete rec.trajectory }
        state.files.set(file, rec)
      } catch {
        continue
      }
    }
    if (!isCurrent && requestedId && rec.id === canonicalCurrentId) continue
    records.push({ rec, isCurrent })
    if (isCurrent) currentRec = rec
  }
  const days = {}
  const seen = new Set()
  for (const { rec } of records) {
    if (!rec.id || seen.has(rec.id)) continue
    seen.add(rec.id)
    for (const [day, s] of Object.entries(rec.summary.days || {})) {
      const d = days[day] || (days[day] = { costCny: 0, apiCostCny: 0, calls: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0, sessions: [] })
      d.costCny += s.cost * rate
      d.apiCostCny += s.cost * rate
      d.calls += s.calls
      for (const k of ['input', 'output', 'cacheRead', 'cacheWrite', 'reasoning']) d[k] += s[k]
      const byProviderModel = {}
      for (const [mk, m] of Object.entries(s.models || {})) byProviderModel[mk] = { costCny: m.cost * rate, calls: m.calls, unpriced: m.unpriced }
      d.sessions.push({
        id: rec === currentRec && sessionId ? String(sessionId) : rec.id,
        title: rec.title || '', calls: s.calls, costCny: s.cost * rate, apiCostCny: s.cost * rate,
        input: s.input, output: s.output, cacheRead: s.cacheRead, cacheWrite: s.cacheWrite, reasoning: s.reasoning,
        byProviderModel,
      })
    }
  }
  // The active session may not have produced its first assistant message yet.
  if (sessionId && !currentRec) {
    currentRec = { id: sessionId, title: '', lastAssistantAt: 0, trajectory: { cost: 0, apiCost: 0, totalSteps: 0, totalCalls: 0, steps: [], operations: [], operationGroups: [] }, summary: { days: {} } }
    const today = dayKeyLocal(nowMs)
    if (!days[today]) days[today] = { costCny: 0, apiCostCny: 0, calls: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0, sessions: [] }
    if (!days[today].sessions.some((s) => s.id === sessionId)) {
      days[today].sessions.push({ id: sessionId, title: '', calls: 0, costCny: 0, apiCostCny: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0, byProviderModel: {} })
    }
  }
  // Fix per-session day costs to match the deduplicated session list (a forked
  // or archived copy of the same id must not be counted twice).
  for (const d of Object.values(days)) {
    d.costCny = d.sessions.reduce((a, s) => a + s.costCny, 0)
    d.apiCostCny = d.costCny
    d.calls = d.sessions.reduce((a, s) => a + s.calls, 0)
  }
  const ledger = {
    source: 'dsh-cost-radar/self',
    config: {
      currency: 'CNY', symbol: '¥', exchangeRate: rate, fxRates: { CNY: rate },
      peakEnabled: config.peakEnabled, peakEffectiveAt: config.peakEffectiveAt,
      peakWindows: config.peakWindows, peakHolidays: config.peakHolidays,
    },
    days,
  }
  const trajectory = currentRec.trajectory || { cost: 0, apiCost: 0, totalSteps: 0, totalCalls: 0, steps: [], operations: [], operationGroups: [] }
  return { ledger, trajectory, config, sessionId, lastAssistantAt: currentRec.lastAssistantAt || 0, title: currentRec.title || '' }
}

export function selfLedgerStatus(ledger) {
  return { source: 'self', days: Object.keys(ledger?.days || {}).length }
}
