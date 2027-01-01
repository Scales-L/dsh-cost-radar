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
    billingMode: src.billingMode || '',
    peakSchedule: src.peakSchedule || '',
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
  const names = new Set()
  const add = (value) => {
    const v = String(value || '').trim().toLowerCase()
    if (!v) return
    names.add(v)
    // "deepseek-account:DeepSeek V4.1 Flash" and "provider/model" are
    // display/provider labels, while price tables are keyed by short ids.
    const shortId = v.replace(/\s+/g, '-')
    names.add(shortId)
  }
  add(raw)
  const short = raw.split('/').pop()
  add(short)
  const colon = short.lastIndexOf(':')
  if (colon >= 0) add(short.slice(colon + 1))
  return [...names]
}

function lookupModel(map, names) {
  if (!map || typeof map !== 'object') return null
  const lower = new Map()
  for (const [k, v] of Object.entries(map)) {
    const key = String(k).toLowerCase()
    lower.set(key, v)
    lower.set(key.replace(/\s+/g, '-'), v)
  }
  for (const name of names) if (lower.has(name)) return lower.get(name)
  return null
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
  if (provKey) entry = lookupModel(providers[provKey]?.models, names)
  if (!entry) entry = lookupModel(models, names)
  if (!entry && !provKey) {
    const hits = []
    for (const k of provKeys) { const hit = lookupModel(providers[k]?.models, names); if (hit && !hits.includes(hit)) hits.push(hit) }
    if (hits.length === 1) entry = hits[0]
  }
  if (!entry) return prices?.default || null
  // Provider price tables can carry shared peak schedules; the host merges
  // those into each entry before quoting. Keep the same override order.
  let table = provKey ? providers[provKey] : null
  if (!table && ['', 'deepseek', 'deepseek-account', 'deepseek-official'].includes(p)) table = providers.deepseek || null
  if (table && typeof table === 'object') {
    const merged = { ...entry }
    for (const key of ['peakWindows', 'peakHolidays', 'peakSchedule']) {
      if (!(key in merged) && table[key] !== undefined) merged[key] = table[key]
    }
    const inheritDeepSeek = merged.billingMode === undefined
      && ['', 'deepseek', 'deepseek-account', 'deepseek-official'].includes(p)
    const hasSchedule = ['peakWindows', 'peakHolidays', 'peakSchedule'].some((key) => merged[key] !== undefined)
    const usePeakRates = (merged.peak || merged.offPeak) && merged.billingMode !== 'flat' && (inheritDeepSeek || hasSchedule)
    if (usePeakRates && merged.billingMode === undefined) merged.billingMode = 'deepseek-peak'
    return merged
  }
  return entry
}

const PEAK_SCHEDULES = new Set(['deepseek', 'volcengine', 'ollama', 'daily', 'utc-weekdays'])
const DEFAULT_PEAK_WINDOWS = [{ start: 1, end: 4 }, { start: 6, end: 10 }]
const LEGACY_BASE_BOUNDARY = Date.parse('2026-08-16T16:00:00Z')
const OLLAMA_CLOUD_PEAK_EFFECTIVE_AT = Date.parse('2026-08-31T00:00:00Z')
const hasOwn = (value, key) => !!value && Object.prototype.hasOwnProperty.call(value, key)

function inPeakWindow(hour, windows) {
  return windows.some((w) => {
    const start = toNum(w?.start)
    const end = toNum(w?.end)
    if (!(end > start)) return start > end && (hour >= start || hour < end)
    return hour >= start && hour < end
  })
}

function isPeakHour(atMs, effectiveMs, windows, holidays) {
  if (!Array.isArray(windows) || windows.length === 0 || !Number.isFinite(atMs)) return false
  if (Number.isFinite(effectiveMs) && atMs < effectiveMs) return false
  const local = new Date(atMs + 8 * 3600000)
  const dow = local.getUTCDay()
  if (dow === 0 || dow === 6) return false
  if (Array.isArray(holidays) && holidays.includes(local.toISOString().slice(0, 10))) return false
  const d = new Date(atMs)
  const hour = d.getUTCHours() + d.getUTCMinutes() / 60 + d.getUTCSeconds() / 3600 + d.getUTCMilliseconds() / 3600000
  return inPeakWindow(hour, windows)
}

/**
 * Effective price tier phase. Mirrors the host schedule rules: explicit
 * per-model windows/holidays/schedule first, then Ollama / UTC-peak tables,
 * then legacy-base dates, then UTC windows with UTC+8 weekends and holidays.
 * Returns 'base' when peak pricing is disabled or not yet effective.
 */
function peakPhaseAt(config, atMs, entry = null) {
  const cfg = config || {}
  const eff = entry || Object.fromEntries(
    ['peakEnabled', 'peakEffectiveAt', 'peakSchedule', 'peakWindows', 'peakHolidays', 'billingMode']
      .filter((key) => cfg[key] !== undefined).map((key) => [key, cfg[key]]),
  )
  const enabled = eff.peakEnabled !== undefined ? eff.peakEnabled !== false : cfg.peakEnabled !== false
  const effective = Date.parse(eff.peakEffectiveAt || cfg.peakEffectiveAt || '')
  const effectiveMs = Number.isFinite(effective) ? effective : undefined
  const rawSchedule = String(eff.peakSchedule || '').toLowerCase()
  const schedule = PEAK_SCHEDULES.has(rawSchedule) ? rawSchedule : ''
  const explicit = hasOwn(eff, 'peakWindows') || hasOwn(eff, 'peakHolidays')
    || ['daily', 'utc-weekdays', 'deepseek'].includes(schedule)
  const cfgWindows = Array.isArray(cfg.peakWindows) ? cfg.peakWindows : DEFAULT_PEAK_WINDOWS
  const cfgHolidays = Array.isArray(cfg.peakHolidays) ? cfg.peakHolidays : []
  const d = new Date(atMs)
  const local = new Date(atMs + 8 * 3600000)
  const hour = d.getUTCHours() + d.getUTCMinutes() / 60 + d.getUTCSeconds() / 3600 + d.getUTCMilliseconds() / 3600000

  if (explicit) {
    if (!enabled || !Number.isFinite(atMs) || (effectiveMs !== undefined && atMs < effectiveMs)) return 'base'
    const sch = schedule || (eff.billingMode === 'utc-peak' ? 'utc-weekdays' : 'deepseek')
    const windows = Array.isArray(eff.peakWindows)
      ? eff.peakWindows
      : (sch === 'ollama' ? [{ start: 12, end: 18 }] : cfgWindows)
    const holidays = hasOwn(eff, 'peakHolidays')
      ? (Array.isArray(eff.peakHolidays) ? eff.peakHolidays : [])
      : (['ollama', 'volcengine', 'utc-weekdays', 'daily'].includes(sch) ? [] : cfgHolidays)
    const day = ['ollama', 'utc-weekdays'].includes(sch) ? d.getUTCDay() : local.getUTCDay()
    if ((sch !== 'daily' && (day === 0 || day === 6)) || holidays.includes(local.toISOString().slice(0, 10))) return 'offPeak'
    return inPeakWindow(hour, windows) ? 'peak' : 'offPeak'
  }

  if (schedule === 'ollama' || eff.billingMode === 'utc-peak') {
    if (!enabled || !Number.isFinite(atMs) || (schedule === 'ollama' && atMs < OLLAMA_CLOUD_PEAK_EFFECTIVE_AT)) return 'base'
    const day = d.getUTCDay()
    const high = day > 0 && day < 6 && (schedule === 'ollama'
      ? hour >= 12 && hour < 18
      : (hour >= 1 && hour < 4) || (hour >= 6 && hour < 10))
    return high ? 'peak' : 'offPeak'
  }

  if (Number.isFinite(atMs) && atMs < LEGACY_BASE_BOUNDARY) {
    return eff.legacyBase !== undefined ? 'legacyBase' : 'base'
  }
  if (!enabled) return 'base'
  if (isPeakHour(atMs, effectiveMs, cfgWindows, schedule === 'volcengine' ? [] : cfgHolidays)) return 'peak'
  return effectiveMs === undefined || atMs >= effectiveMs ? 'offPeak' : 'base'
}

/**
 * Peak/off-peak check using the host's schedule rules. `entry` may override
 * windows, holidays or schedule for a single model.
 */
export function isPeakAt(config, atMs, entry = null) {
  return peakPhaseAt(config, atMs, entry) === 'peak'
}

function resolveCurrencyEntry(prices, raw) {
  if (!raw || typeof raw !== 'object') return { entry: null, currency: 'USD' }
  const explicit = String(raw.currency || '').toUpperCase()
  if (explicit === 'CNY' || explicit === 'USD') return { entry: raw, currency: explicit }
  const table = String(prices?.currency || '').toUpperCase() === 'CNY' ? 'CNY' : 'USD'
  if (table === 'CNY' && raw.cny && typeof raw.cny === 'object') {
    const merged = { ...raw, ...raw.cny }
    // Only inherit rates that were explicitly supplied in the CNY block.
    for (const key of ['peak', 'offPeak', 'rateHistory']) if (!(key in raw.cny)) delete merged[key]
    delete merged.cny
    return { entry: merged, currency: 'CNY' }
  }
  // Mirrors the host price table's currency basis: a CNY table only means CNY
  // for entries that carry a CNY block or use DeepSeek peak/off-peak billing.
  // Flat entries (and UTC-peak entries without a CNY block) stay USD and are
  // converted with this machine's CNY rate.
  const billing = raw.billingMode || ((raw.peak || raw.offPeak) ? 'deepseek-peak' : 'flat')
  if (table === 'CNY' && billing === 'deepseek-peak') return { entry: raw, currency: 'CNY' }
  return { entry: raw, currency: 'USD' }
}

function priceFactor(entry, path) {
  return (entry?.separateMultipliers ? entry.multipliers?.[path] : undefined) ?? entry?.multiplier ?? 1
}

function multipliedTier(price, entry, path = 'base') {
  const tier = { ...price }
  for (const field of ['cacheHit', 'cacheMiss', 'cacheWrite', 'output', 'reasoning']) {
    if (price?.[field] !== undefined) tier[field] = price[field] * priceFactor(entry, `${path}.${field}`)
  }
  if (price?.longContext) {
    tier.longContext = {
      ...multipliedTier(price.longContext, entry, 'longContext'),
      aboveInputTokens: price.longContext.aboveInputTokens,
    }
  }
  return tier
}

function priceHistoryAt(entry, atMs) {
  if (!Array.isArray(entry?.rateHistory) || !Number.isFinite(atMs)) return entry
  let chosen = null
  let boundary = Infinity
  for (const period of entry.rateHistory) {
    const until = Date.parse(period.before)
    if (atMs < until && until < boundary) { chosen = period; boundary = until }
  }
  if (!chosen) return entry
  const { before, ...rates } = chosen
  return { ...entry, ...rates }
}

function tierFor(config, provider, model, atMs, _totalInput, { applyPeak = true } = {}) {
  const raw = entryFor(config?.prices, provider, model)
  const resolved = resolveCurrencyEntry(config?.prices, raw)
  const entry = resolved.entry
  if (!entry || typeof entry !== 'object') return { tier: null, entry: null, priced: false, currency: 'USD' }
  const base = { ...priceHistoryAt(entry, atMs), currency: resolved.currency }
  const phase = applyPeak ? peakPhaseAt(config, atMs, base) : 'base'
  let path = 'base'
  let chosen = base
  if (phase === 'legacyBase') {
    path = 'legacyBase'
    if (base.legacyBase && typeof base.legacyBase === 'object') chosen = { ...base, ...base.legacyBase }
  } else if (phase === 'peak' || phase === 'offPeak') {
    if (base[phase] && typeof base[phase] === 'object') { path = phase; chosen = { ...base, ...base[phase] } }
  }
  const tier = { ...multipliedTier(chosen, base, path), currency: resolved.currency }
  const priced = Number.isFinite(Number(tier.cacheMiss)) && Number.isFinite(Number(tier.output))
  return { tier, entry: raw, priced, currency: resolved.currency }
}

function exchangeRateOfConfig(config) {
  return num(config?.fxRates?.CNY) || num(config?.exchangeRate) || 1
}

/**
 * Effective off-peak/base unit prices in CNY per 1M tokens for a configured
 * model. USD tables are converted by the machine's own CNY exchange rate;
 * CNY tables are already denominated in CNY. Returns null when the model has
 * no usable price entry.
 */
export function unitPrices(config, provider, model, atMs = Date.now(), { peak = false } = {}) {
  const { tier, priced, currency } = tierFor(config, provider, model, atMs, 0, { applyPeak: peak })
  if (!priced) return null
  const rate = exchangeRateOfConfig(config)
  const toCny = currency === 'CNY' ? 1 : rate
  const read = (key, fallback) => toNum(tier[key] ?? fallback) * toCny
  return {
    input: read('cacheMiss'),
    cacheRead: read('cacheHit'),
    cacheWrite: read('cacheWrite', tier.cacheMiss),
    output: read('output'),
    currency: 'CNY',
  }
}

export function quoteUsage(config, provider, model, usage, atMs = Date.now()) {
  const u = normalizeUsage(usage)
  const totalInput = u.input + u.cacheRead + u.cacheWrite
  const selected = tierFor(config, provider, model, atMs, totalInput)
  const { priced, currency } = selected
  let tier = selected.tier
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
  if (tier.longContext && totalInput > num(tier.longContext.aboveInputTokens)) tier = { ...tier, ...tier.longContext }
  const million = (tokens, price) => (tokens * toNum(price)) / 1_000_000
  const amounts = {
    cacheRead: million(u.cacheRead, tier.cacheHit),
    input: million(u.input, tier.cacheMiss),
    cacheWrite: million(u.cacheWrite, tier.cacheWrite ?? tier.cacheMiss),
    output: million(u.output, tier.output),
    reasoning: million(u.reasoning, tier.reasoning),
  }
  const rows = []
  // Ledger amounts are always USD: CNY-denominated tables are converted with
  // this machine's configured CNY rate so display code can multiply back to CNY
  // without turning ¥1/M into $1/M (the old 6.6x inflation bug).
  const toUsd = currency === 'CNY' ? 1 / exchangeRateOfConfig(config) : 1
  for (const bucket of ['cacheRead', 'input', 'cacheWrite', 'output', 'reasoning']) {
    if (u[bucket] > 0) rows.push({ bucket, tokens: u[bucket], cost: amounts[bucket] * toUsd })
  }
  const costUsd = rows.reduce((a, r) => a + r.cost, 0)
  return { costUsd, priced: true, rows }
}

export function parseSessionEvents(text, { sessionId = '', title = '' } = {}) {
  let id = sessionId
  let titleText = title
  let createdAt = 0
  let seeded = false
  let lastAssistantAt = 0
  let lastAtMs = 0
  let headerProvider = ''
  let headerModel = ''
  const turnStarts = new Map()
  const turnEnds = new Map()
  const steps = new Map()
  const tools = new Map()
  let order = 0
  for (const line of String(text || '').split('\n')) {
    if (!line.trim()) continue
    let ev
    try { ev = JSON.parse(line) } catch { continue }
    const data = ev?.data && typeof ev.data === 'object' ? ev.data : {}
    const atMs = toNum(ev.time ?? ev.timestamp ?? data.time ?? data.timestamp)
    if (atMs > lastAtMs) lastAtMs = atMs
    if (ev.type === 'session') {
      id = String(ev.id || data.id || data.sessionId || id)
      createdAt = toNum(ev.createdAt ?? data.createdAt ?? ev.time)
      seeded = ev.isSeeded === true || data.isSeeded === true
    } else if (ev.type === 'session/title') {
      titleText = String(data.title || titleText)
    } else if (ev.type === 'session/title-llm-request') {
      /* title generation requests are not billed as assistant steps here */
    } else if (ev.type === 'turn/start' || ev.type === 'turn/end') {
      const turn = toNum(data.turn ?? ev.turn)
      if (turn > 0) {
        if (ev.type === 'turn/start') {
          const prev = turnStarts.get(turn)
          if (!(prev > 0) || (atMs > 0 && atMs < prev)) turnStarts.set(turn, atMs)
        } else if (atMs > 0) {
          turnEnds.set(turn, atMs)
        }
      }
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
  // turn/start → turn/end intervals drive the active-time burn rate. Seeded
  // turns copied from a parent session are ignored for the same reason as its
  // copied assistant calls; an unfinished turn keeps endMs=null.
  const billedTurns = new Set(list.map((s) => s.turn))
  const allTurns = [...new Set([...turnStarts.keys(), ...turnEnds.keys()])]
  const latestTurn = allTurns.reduce((m, t) => Math.max(m, t), 0)
  const turnTimes = allTurns
    .filter((turn) => {
      const start = turnStarts.get(turn) ?? turnEnds.get(turn) ?? 0
      if (seeded && createdAt > 0 && start < createdAt) return false
      return billedTurns.has(turn) || (turn === latestTurn && turnStarts.has(turn) && !turnEnds.has(turn))
    })
    .map((turn) => {
      const startMs = toNum(turnStarts.get(turn)) || toNum(turnEnds.get(turn))
      return {
        turn, startMs, endMs: turnEnds.has(turn) ? toNum(turnEnds.get(turn)) : null,
        open: !turnEnds.has(turn), lastAtMs,
      }
    })
    .filter((t) => t.startMs > 0)
    .sort((a, b) => a.startMs - b.startMs)
  if (id && !id.startsWith('session-')) id = `session-${id}`
  return { id, title: titleText, createdAt, seeded, lastAssistantAt, lastAtMs, steps: list, turnTimes }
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
  return { id: rec.id, title: rec.title, total, days, lastAssistantAt: rec.lastAssistantAt, turnTimes: Array.isArray(rec.turnTimes) ? rec.turnTimes : [] }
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
        rec = {
          size: st.size, mtimeMs: st.mtimeMs, id: parsed.id, title: parsed.title,
          lastAssistantAt: parsed.lastAssistantAt, lastAtMs: parsed.lastAtMs, turnTimes: parsed.turnTimes || [], steps,
        }
        rec.summary = summarizeSteps(rec, rate)
        rec.trajectory = {
          cost: steps.reduce((a, s) => a + s.cost, 0), apiCost: steps.reduce((a, s) => a + s.cost, 0),
          totalSteps: steps.length, totalCalls: steps.length, steps, operations: [], operationGroups: [],
          turnTimes: rec.turnTimes,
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
  const active = []
  for (const { rec } of records) {
    if (!rec.id || seen.has(rec.id)) continue
    seen.add(rec.id)
    const sessionKey = rec === currentRec && sessionId ? String(sessionId) : rec.id
    for (const t of rec.summary.turnTimes || []) {
      if (!(toNum(t.startMs) > 0)) continue
      active.push({
        sessionId: sessionKey, turn: t.turn, startMs: t.startMs, endMs: t.endMs,
        open: !!t.open, lastAtMs: t.lastAtMs || rec.lastAtMs || t.startMs,
      })
    }
    for (const [day, s] of Object.entries(rec.summary.days || {})) {
      const d = days[day] || (days[day] = { costCny: 0, apiCostCny: 0, calls: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0, sessions: [] })
      d.costCny += s.cost * rate
      d.apiCostCny += s.cost * rate
      d.calls += s.calls
      for (const k of ['input', 'output', 'cacheRead', 'cacheWrite', 'reasoning']) d[k] += s[k]
      const byProviderModel = {}
      for (const [mk, m] of Object.entries(s.models || {})) byProviderModel[mk] = { costCny: m.cost * rate, calls: m.calls, unpriced: m.unpriced }
      d.sessions.push({
        id: sessionKey,
        title: rec.title || '', calls: s.calls, costCny: s.cost * rate, apiCostCny: s.cost * rate,
        input: s.input, output: s.output, cacheRead: s.cacheRead, cacheWrite: s.cacheWrite, reasoning: s.reasoning,
        byProviderModel,
      })
    }
  }
  // The active session may not have produced its first assistant message yet.
  if (sessionId && !currentRec) {
    currentRec = { id: sessionId, title: '', lastAssistantAt: 0, lastAtMs: 0, turnTimes: [], trajectory: { cost: 0, apiCost: 0, totalSteps: 0, totalCalls: 0, steps: [], operations: [], operationGroups: [], turnTimes: [] }, summary: { days: {}, turnTimes: [] } }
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
    active,
  }
  const trajectory = currentRec.trajectory || { cost: 0, apiCost: 0, totalSteps: 0, totalCalls: 0, steps: [], operations: [], operationGroups: [], turnTimes: [] }
  return { ledger, trajectory, config, sessionId, lastAssistantAt: currentRec.lastAssistantAt || 0, title: currentRec.title || '' }
}

export function selfLedgerStatus(ledger) {
  return { source: 'self', days: Object.keys(ledger?.days || {}).length }
}
