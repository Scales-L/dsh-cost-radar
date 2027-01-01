import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import zlib from 'node:zlib'
import { buildLive, buildBurnRates, buildReport, buildWaterfall, classifyTask, collectSessions, exchangeRateOf, leafKeyOf, localDayKey, mergeActiveMs, peakStatus, predict, quantile, readProjections, stepCategoryLabel, summarizeParts } from '../lib/guard.js'
import { createReportHandler, fetchSessionTrajectory, REPORT_ROUTE, SETTINGS_ROUTE, normalizeSettings, createSettingsHandler, createToolGuard, setupPromptReview } from '../index.js'
import { createAutoBook, estimateTokens, recordAuto, summarizeAuto } from '../lib/auto.js'
import { defaultPricing, isPeakAt, loadSelfPricing, parseSessionEvents, quoteUsage, unitPrices } from '../lib/selfcost.js'
import { createBalanceReader, convertBalanceToCny, parseAccountBalance, parseMeterBalance } from '../lib/balance.js'

let passed = 0
const tests = []
const test = (name, fn) => { tests.push([name, fn]) }

test('classifyTask: review/docs/rules/fix/feat/other', () => {
  assert.equal(classifyTask('格域战线首席交接确认').key, 'review')
  assert.equal(classifyTask('首席 · 格域战线总控').key, 'review')
  assert.equal(classifyTask('更新 README 文档').key, 'docs')
  assert.equal(classifyTask('格域战线规则与图鉴更新').key, 'rules')
  assert.equal(classifyTask('修复沙盒模式误判已开局问题').key, 'fix')
  assert.equal(classifyTask('v0.116 主实现接手').key, 'feat')
  assert.equal(classifyTask('Codex 任务').key, 'other')
  assert.equal(classifyTask('').key, 'other')
})

test('quantile interpolation', () => {
  assert.equal(quantile([1, 2, 3, 4], 0.5), 2.5)
  assert.equal(quantile([5], 0.75), 5)
  assert.equal(quantile([], 0.5), 0)
})

test('peakStatus honours UTC windows + holidays', () => {
  const cfg = { peakEnabled: true, peakEffectiveAt: '2020-01-01T00:00:00Z', peakWindows: [{ start: 1, end: 4 }, { start: 6, end: 10 }], peakHolidays: [] }
  assert.equal(peakStatus(cfg, Date.UTC(2026, 11, 30, 13)).isPeak, false)
  assert.equal(peakStatus(cfg, Date.UTC(2026, 11, 30, 2)).isPeak, true)
  assert.equal(peakStatus(cfg, Date.UTC(2026, 11, 30, 10)).isPeak, false)
  assert.equal(peakStatus({ ...cfg, peakHolidays: ['2026-12-30'] }, Date.UTC(2026, 11, 30, 2)).isPeak, false)
  assert.equal(peakStatus({ ...cfg, peakEnabled: false }, Date.UTC(2026, 11, 30, 2)).isPeak, false)
})

const ledger = {
  config: { currency: 'CNY', symbol: '¥', exchangeRate: 6.5, peakEnabled: true, peakEffectiveAt: '2020-01-01T00:00:00Z', peakWindows: [{ start: 1, end: 4 }, { start: 6, end: 10 }], peakHolidays: [] },
  days: {
    '2026-12-30': {
      date: '2026-12-30', costCny: 9.0, calls: 60,
      sessions: [
        { id: 'session-a', title: '格域战线规则与图鉴更新', costCny: 2.0, calls: 10, input: 100000, output: 50000, cacheRead: 10000000, cacheWrite: 0, reasoning: 0, byProviderModel: { 'deepseek-account:deepseek-flash': {} } },
        { id: 'session-lead', title: '格域战线首席交接确认', costCny: 6.0, calls: 50, input: 100000, output: 10000, cacheRead: 5000000, cacheWrite: 0, reasoning: 0, byProviderModel: { 'deepseek-account:deepseek-flash': {} } },
      ],
      attempts: { failed: { calls: 3, costCny: 0.3 } },
    },
    '2026-12-29': {
      date: '2026-12-29', costCny: 4.0, calls: 20, attempts: {},
      sessions: [{ id: 'session-b', title: '修复沙盒入口', costCny: 4.0, calls: 20, input: 200000, output: 60000, cacheRead: 20000000, cacheWrite: 0, reasoning: 0, byProviderModel: {} }],
    },
  },
}
const bridgeState = {
  version: 2,
  sessions: {
    'session-a.json': { dshSessionId: 'session-a', model: 'deepseek-flash', days: { '2026-12-30': { input: 200000, cached: 40000000, output: 100000, reasoning: 40000, calls: 100, costUsd: 0.6 } } },
    'session-c.json': { dshSessionId: 'session-c', model: 'deepseek-flash', days: { '2026-12-29': { input: 100000, cached: 10000000, output: 50000, reasoning: 10000, calls: 30, costUsd: 0.12 } } },
  },
}
const nowMs = new Date(2026, 11, 30, 21, 0, 0).getTime()
const projections = new Map([['session-a', { sessionId: 'session-a', contextUsed: 650000, contextRaw: 1250000, contextWindow: 1000000, turns: 5, turnSteps: [1, 2, 20, 20, 22], steps: 100, multiToolSteps: 12, avoidedSteps: 20 }]])

test('collectSessions merges ledger + bridge by dshSessionId', () => {
  const ss = collectSessions(ledger, bridgeState)
  const a = ss.find((s) => s.id === 'session-a')
  assert.ok(Math.abs(a.totalCostCny - 5.9) < 1e-9)
  assert.equal(a.calls, 110)
  assert.equal(a.totalCacheRead, 50000000)
  assert.equal(a.codexCostCny, 3.9)
  assert.equal(a.type.key, 'rules')
  const c = ss.find((s) => s.id === 'session-c')
  assert.ok(Math.abs(c.totalCostCny - 0.78) < 1e-9)
  assert.equal(c.title, 'Codex 任务')
  assert.equal(c.calls, 30)
})

test('predict falls back to all history when type peers < 2 and never predicts below spent', () => {
  const ss = collectSessions(ledger, bridgeState)
  const p = predict({ sessions: ss, sessionId: 'session-a', nowMs })
  assert.equal(p.hasActive, true)
  assert.equal(p.peersCount, 3)
  assert.equal(p.predictedTotal, 5.9)
  assert.ok(p.range[0] >= p.spentTotal && p.range[1] >= p.range[0])
  assert.equal(p.status, 'over-p75')
  const empty = predict({ sessions: ss, sessionId: 'session-new', nowMs })
  assert.equal(empty.hasActive, false)
  assert.equal(empty.spentTotal, 0)
  assert.ok(empty.predictedTotal > 0)
})

test('buildReport async: expected optimization ledger values', async () => {
  const profileDeps = { 'billion-context': '1', 'dsh-batch-tool-calls': '1', 'dsh-cost-radar': '1', 'cc-safety-net': '1', 'dsh-tool-budget': '1', 'some-ui-plugin': '1' }
  const r = await buildReport({ sessionId: 'session-a', nowMs, deps: { ledger, bridgeState, projections, profileDeps } })
  assert.equal(r.ok, true)
  assert.ok(Math.abs(r.today.totalCny - 12.9) < 1e-9)
  assert.ok(Math.abs(r.today.leadCny - 6.0) < 1e-9)
  assert.ok(Math.abs(r.today.codexCny - 3.9) < 1e-9)
  assert.ok(Math.abs(r.today.failedCny - 0.3) < 1e-9)
  assert.ok(Math.abs(r.session.totalCny - 5.9) < 1e-9)
  assert.equal(r.session.contextPct, 65)
  // ---- conversation scope (sessionItems) ----
  const sByKey = Object.fromEntries(r.sessionItems.map((i) => [i.key, i]))
  assert.deepEqual(r.sessionItems.map((i) => i.key).sort(), ['batch', 'compress'])
  assert.ok(!sByKey.cache && !sByKey.offpeak, 'platform cache / peak discounts are not counted')
  // compress (same scope: 上下文重复读取的缓存费): 优化前 = 1,250,000 * 0.02/M * 110 = 2.75；优化后 = 650,000 * 0.02/M * 110 = 1.43；省 1.32
  assert.ok(Math.abs(sByKey.compress.savedCny - 1.32) < 1e-9)
  assert.ok(Math.abs(sByKey.compress.beforeCny - 2.75) < 1e-9)
  assert.ok(Math.abs(sByKey.compress.afterCny - 1.43) < 1e-9)
  assert.ok(sByKey.compress.scope.includes('上下文'))
  assert.ok(sByKey.compress.explain.includes('没压缩'))
  assert.equal(sByKey.compress.owner, 'billion-context（上下文压缩）')
  // batch: 20 avoided steps × (5.9 / 100 per step) = 1.18 ; before = 5.9 + 1.18
  assert.ok(Math.abs(sByKey.batch.savedCny - 1.18) < 1e-9)
  assert.ok(Math.abs(sByKey.batch.beforeCny - 7.08) < 1e-9)
  assert.ok(Math.abs(sByKey.batch.afterCny - 5.9) < 1e-9)
  assert.equal(sByKey.batch.owner, 'dsh-batch-tool-calls（批量工具调用）')

  // ---- whole-day scope (dayItems / legacy items) ----
  const dByKey = Object.fromEntries(r.dayItems.map((i) => [i.key, i]))
  for (const key of ['compress', 'batch', 'self']) assert.ok(dByKey[key], 'missing day item ' + key)
  for (const key of ['cache', 'offpeak', 'review', 'failed', 'prune']) assert.ok(!dByKey[key], 'unexpected day item ' + key)
  assert.equal(r.items, r.dayItems)
  // day compress = 1.32 × (session-a's today cost 2.0 / its total cost 5.9) = 0.4474576
  const shareA = 2.0 / 5.9
  assert.ok(Math.abs(dByKey.compress.savedCny - 1.32 * shareA) < 1e-9)
  assert.ok(Math.abs(dByKey.compress.afterCny - 12.9) < 1e-9)
  assert.equal(dByKey.compress.owner, 'billion-context（上下文压缩）')
  // day batch = 1.18 × (2.0 / 5.9) = 0.4
  assert.ok(Math.abs(dByKey.batch.savedCny - 0.4) < 1e-9)
  assert.ok(Math.abs(dByKey.batch.beforeCny - 13.3) < 1e-9)
  assert.equal(dByKey.batch.owner, 'dsh-batch-tool-calls（批量工具调用）')
  // self: running cost 0 → 0
  assert.equal(dByKey.self.savedCny, 0)
  assert.equal(dByKey.self.beforeCny, 0)
  assert.equal(dByKey.self.afterCny, 0)

  // ---- opportunities (estimated, not realized) ----
  const oByKey = Object.fromEntries(r.opportunities.map((i) => [i.key, i]))
  // context: (650000-250000)*0.02/1e6 = 0.008 per call * 100 = 0.8
  assert.ok(Math.abs(oByKey.context.savedCny - 0.8) < 1e-9)
  assert.equal(oByKey.context.estimated, true)
  // output: session 150000 tokens × 4/M = 0.6 × 25% = 0.15
  assert.ok(Math.abs(oByKey.output.savedCny - 0.15) < 1e-9)
  assert.equal(oByKey.output.beforeCny, 0.6)
  // outputDay: today 160000 tokens × 4/M = 0.64 × 25% = 0.16
  assert.ok(Math.abs(oByKey.outputDay.savedCny - 0.16) < 1e-9)
  // per-plugin attribution
  const byOwner = Object.fromEntries(r.plugins.map((p) => [p.owner, p]))
  assert.ok(byOwner['billion-context（上下文压缩）'])
  assert.equal(byOwner['billion-context（上下文压缩）'].auto, true)
  assert.ok(Math.abs(byOwner['billion-context（上下文压缩）'].savedCny - (1.32 + 1.32 * (2.0 / 5.9))) < 1e-9)
  assert.ok(byOwner['dsh-batch-tool-calls（批量工具调用）'])
  assert.ok(Math.abs(byOwner['dsh-batch-tool-calls（批量工具调用）'].savedCny - 1.58) < 1e-9)
  assert.ok(!byOwner['DeepSeek 自动上下文缓存（平台）'])
  assert.ok(byOwner['dsh-cost-radar（本插件，自动）'])
  assert.ok(byOwner['dsh-codexserver-cost-bridge（归因桥接，自动）']?.support)
  // plugin audit: quantified savings per plugin + qualitative notes for other installed plugins
  const pa = Object.fromEntries(r.pluginAudit.items.map((p) => [p.name, p]))
  assert.equal(pa['billion-context'].status, 'quantified')
  assert.ok(Math.abs(pa['billion-context'].savedSessionCny - 1.32) < 1e-9)
  assert.ok(Math.abs(pa['billion-context'].savedTodayCny - 1.32 * shareA) < 1e-9)
  assert.equal(pa['dsh-batch-tool-calls'].status, 'quantified')
  assert.ok(Math.abs(pa['dsh-batch-tool-calls'].savedTodayCny - 0.4) < 1e-9)
  assert.equal(pa['dsh-cost-radar'].status, 'quantified')
  assert.equal(pa['cc-safety-net'].status, 'support')
  assert.equal(pa['dsh-tool-budget'].status, 'indirect')
  assert.equal(r.pluginAudit.otherCount, 0)
  // unknown plugins are classified from their package name/description text, never counted as quantified savings
  assert.equal(pa['some-ui-plugin'].status, 'none')
  assert.equal(pa['some-ui-plugin'].savedTodayCny, 0)
  assert.equal(r.pluginAudit.items.length, 6)
  assert.ok(r.tips.some((t) => t.level === 'warn' && t.text.includes('上下文')))
  assert.ok(r.tips.some((t) => t.text.includes('复核/管理')))
  assert.equal(localDayKey(nowMs), '2026-12-30')
  // 本轮（输入一句 → 开始预测）：本会话 5 轮逐轮步数中位 20，每批均价 5.9/110 → 每轮 1.0727
  assert.equal(r.turnEstimate.source, 'session')
  assert.equal(r.turnEstimate.sessionTurns, 5)
  assert.equal(r.turnEstimate.medianTurnCalls, 20)
  assert.ok(Math.abs(r.turnEstimate.perCallCostCny - 5.9 / 110) < 1e-12)
  assert.ok(Math.abs(r.turnEstimate.avgTurnCostCny - (5.9 / 110) * 20) < 1e-9)
  assert.ok(Math.abs(r.turnEstimate.callsPerTurn - 22) < 1e-9)
})

test('report on unknown session still returns today + predictions', async () => {
  const r = await buildReport({ sessionId: 'session-new', nowMs, deps: { ledger, bridgeState, projections } })
  assert.equal(r.ok, true)
  assert.equal(r.session.totalCny, 0)
  assert.equal(r.session.contextPct, null)
  assert.equal(r.prediction.hasActive, false)
  assert.equal(r.prediction.predictedTotal > 0, true)
  // 新会话还没轮数：回退到历史会话「花费/轮数」的中位（session-a: 5.9/5 = 1.18），再按每批均价折回批数
  assert.equal(r.turnEstimate.source, 'history')
  assert.equal(r.turnEstimate.sessionTurns, 0)
  assert.ok(Math.abs(r.turnEstimate.avgTurnCostCny - 1.18) < 1e-9)
  assert.ok(Math.abs(r.turnEstimate.medianTurnCalls - 1.18 / r.turnEstimate.perCallCostCny) < 1e-9)
  assert.equal(r.turnEstimate.source, 'history')
})

test('readProjections prefers pressureTokens over raw surfaceTokens (DSH footer 口径)', async () => {
  const fs = await import('node:fs/promises')
  const os = await import('node:os')
  const path = await import('node:path')
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'guard-proj-'))
  const surface = [{ seq: 1, cat: 'user', tokens: 10 }, { seq: 2, cat: 'assistant', tokens: 50 }, { seq: 3, cat: 'assistant', tokens: 30 }, { seq: 4, cat: 'user', tokens: 8 }, { seq: 5, cat: 'tool', tokens: 20 }, { seq: 6, cat: 'user', tokens: 7 }, { seq: 7, cat: 'assistant', tokens: 9 }]
  await fs.writeFile(path.join(tmp, 'session-xyz.json'), JSON.stringify({ record: { rows: { contextPressure: { val: { surfaceTokens: 1236691, contextWindow: 1048576, pressureTokens: 361522, sampledSurfaceTokens: 1235736 } }, contextActivity: { val: { days: { '2026-12-30': { turns: 4 }, '2026-12-29': { turns: 3 } } } }, contextTimeline: { val: { surface } } } } }))
  const m = await readProjections(tmp)
  const p = m.get('session-xyz')
  assert.equal(p.contextUsed, 361522)
  assert.equal(p.contextRaw, 1236691)
  assert.equal(p.contextWindow, 1048576)
  assert.equal(p.turns, 7)
  assert.deepEqual(p.turnSteps, [2, 1])
  await fs.rm(tmp, { recursive: true, force: true })
})

test('readProjections picks up turnOpen / lastTurn for in-progress detection', async () => {
  const fs = await import('node:fs/promises')
  const os = await import('node:os')
  const path = await import('node:path')
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'guard-proj2-'))
  await fs.writeFile(path.join(tmp, 'session-open.json'), JSON.stringify({ record: { rows: {
    contextPressure: { val: { pressureTokens: 100, surfaceTokens: 200, contextWindow: 1000 } },
    approvalState: { val: { turnOpen: true } },
    turnBoundary: { val: { lastTurn: 44, openTurnStartSeq: 500 } },
    contextActivity: { val: { days: {} } },
  } } }))
  const m = await readProjections(tmp)
  const p = m.get('session-open')
  assert.equal(p.turnOpen, true)
  assert.equal(p.lastTurn, 44)
  await fs.rm(tmp, { recursive: true, force: true })
})

const trajectory = {
  cost: 1.5, apiCost: 1.3, totalSteps: 5, totalCalls: 3,
  operations: [
    { kind: 'tool', tools: ['pwsh'], cost: 0.6, calls: 2, steps: 3 },
    { kind: 'tool', tools: ['read'], cost: 0.3, calls: 1, steps: 1 },
    { kind: 'model', tools: [], cost: 0.4, calls: 1, steps: 1 },
  ],
  steps: [
    { turn: 7, kind: 'tool', tools: ['pwsh'], cost: 0.3, calls: 1 },
    { turn: 7, kind: 'tool', tools: ['read'], cost: 0.1, calls: 1 },
    { turn: 6, kind: 'model', tools: [], cost: 0.4, calls: 1 },
  ],
}

test('buildLive: session & current-turn fee breakdown from cost-meter trajectory', () => {
  assert.equal(stepCategoryLabel({ kind: 'model' }), '模型回复')
  assert.equal(stepCategoryLabel({ kind: 'tool', tools: ['pwsh'] }), 'PowerShell 执行')
  assert.equal(stepCategoryLabel({ kind: 'tool', tools: ['pwsh', 'read'] }), 'PowerShell 执行 + 读取文件')
  assert.equal(stepCategoryLabel({ kind: 'tool', tools: ['write'] }), '写入文件')
  assert.equal(stepCategoryLabel({ kind: 'tool', tools: ['unknown-tool'] }), 'unknown-tool')
  assert.equal(stepCategoryLabel({ kind: 'multi-tool', tools: [] }), '多类工具')
  assert.equal(stepCategoryLabel({}), '未归类调用')
  const live = buildLive(trajectory, { turnOpen: true, lastTurnHint: 7 })
  assert.equal(live.available, true)
  assert.equal(live.turnOpen, true)
  assert.equal(live.lastTurn, 7)
  assert.ok(Math.abs(live.session.costCny - 1.5) < 1e-9)
  assert.equal(live.session.categories[0].label, 'PowerShell 执行')
  assert.ok(Math.abs(live.session.categories[0].costCny - 0.6) < 1e-9)
  assert.equal(live.session.categories[0].calls, 2)
  assert.equal(live.session.categories[0].steps, 3)
  assert.ok(Math.abs(live.session.categories.reduce((n, c) => n + c.sharePct, 0) - 100) < 1e-9)
  assert.equal(live.turn.number, 7)
  assert.ok(Math.abs(live.turn.costCny - 0.4) < 1e-9)
  assert.equal(live.turn.steps, 2)
  assert.equal(live.turn.calls, 2)
  assert.deepEqual(live.turn.categories.map((c) => c.label), ['PowerShell 执行', '读取文件'])
  const none = buildLive(null, { turnOpen: false, lastTurnHint: 3 })
  assert.equal(none.available, false)
  assert.equal(none.lastTurn, 3)
})

test('live pie data: calls grouped by kind+tools (distinct slices), steps carry billing parts', () => {
  const traj = {
    cost: 1.9, totalSteps: 2, totalCalls: 4,
    operationGroups: [
      { kind: 'command', tools: ['pwsh'], cost: 0.8, calls: 3, steps: 2 },
      { kind: 'multi-tool', tools: ['cua', 'cua_run_code'], cost: 0.5, calls: 2, steps: 1 },
      { kind: 'command', tools: ['pwsh'], cost: 0.2, calls: 1, steps: 1 },
      { kind: 'model', tools: [], cost: 0.4, calls: 1, steps: 1 },
    ],
    steps: [
      { key: 't9-s1', turn: 9, step: 1, kind: 'multi-tool', tools: ['cua', 'cua_run_code'], cost: 0.5, calls: 2, rows: [
        { bucket: 'cacheRead', cost: 0.3, tokens: 200000 },
        { bucket: 'input', cost: 0.12, tokens: 5000 },
        { bucket: 'output', cost: 0.08, tokens: 1000 },
      ] },
      { key: 't9-s2', turn: 9, step: 2, kind: 'model', tools: [], cost: 0.4, calls: 1, rows: [{ bucket: 'output', cost: 0.4, tokens: 9000 }] },
    ],
  }
  const live = buildLive(traj, { turnOpen: true, lastTurnHint: 9 })
  const cat = live.session.categories
  assert.equal(cat.length, 3, 'same kind+tools merge; different kind/tools stay separate slices')
  const pwsh = cat.find((c) => c.tools[0] === 'pwsh')
  assert.equal(pwsh.label, 'PowerShell 执行')
  assert.ok(Math.abs(pwsh.costCny - 1.0) < 1e-9)
  assert.equal(pwsh.calls, 4)
  assert.equal(pwsh.steps, 3)
  assert.equal(new Set(cat.map((c) => c.key)).size, cat.length)
  assert.deepEqual(live.turn.categories.map((c) => c.key).sort(), ['model|', 'tool|cua+cua_run_code'])
  const step = live.turn.stepList.find((s) => s.step === 1)
  assert.equal(step.key, 't9-s1')
  assert.deepEqual(step.parts.map((p) => p.bucket), ['cacheRead', 'input', 'output'])
  assert.equal(step.parts[0].label, '缓存读取')
  assert.ok(Math.abs(step.parts.reduce((n, p) => n + p.sharePct, 0) - 100) < 1e-9)
  assert.equal(live.turn.stepList.find((s) => s.step === 2).parts.length, 1)
})

test('real DSH trajectory shape: every step kind is "model", tool calls live in tools[] (labels/keys must use tools)', () => {
  // Shape observed live from cost-meter getSessionTrajectory(detail:'full') in DSH:
  // [turn, step, kind='model', tools=['cua','cua_run_code'], ...] / tools=['pwsh'] / tools=[] for real model replies.
  assert.equal(stepCategoryLabel({ kind: 'model', tools: ['pwsh'] }), 'PowerShell 执行')
  assert.equal(stepCategoryLabel({ kind: 'model', tools: ['cua', 'cua_run_code'] }), '电脑操作 + 电脑操作')
  assert.equal(stepCategoryLabel({ kind: 'model', tools: ['grep'] }), '内容搜索')
  assert.equal(stepCategoryLabel({ kind: 'model', tools: [] }), '模型回复')
  assert.equal(leafKeyOf({ kind: 'model', tools: ['pwsh'] }), 'tool|pwsh')
  assert.equal(leafKeyOf({ kind: 'model', tools: ['pwsh'] }), leafKeyOf({ kind: 'command', tools: ['pwsh'] }), 'provider kind must not split the same tool call')
  assert.equal(leafKeyOf({ kind: 'model', tools: ['cua_run_code', 'cua'] }), leafKeyOf({ kind: 'multi-tool', tools: ['cua', 'cua_run_code'] }))
  assert.equal(leafKeyOf({ kind: 'model', tools: [] }), 'model|')
  const traj = {
    cost: 0.05, totalSteps: 5, totalCalls: 5,
    operationGroups: [
      { kind: 'model', tools: ['pwsh'], cost: 0.02, calls: 2, steps: 2 },
      { kind: 'model', tools: ['cua', 'cua_run_code'], cost: 0.012, calls: 1, steps: 1 },
      { kind: 'model', tools: [], cost: 0.008, calls: 1, steps: 1 },
    ],
    steps: [
      { key: 't48-s59', turn: 48, step: 59, kind: 'model', tools: ['pwsh'], cost: 0.0023, calls: 1, rows: [{ bucket: 'cacheRead', cost: 0.002, tokens: 100000 }, { bucket: 'output', cost: 0.0003, tokens: 80 }] },
      { key: 't48-s58', turn: 48, step: 58, kind: 'model', tools: ['pwsh'], cost: 0.0019, calls: 1, rows: [] },
      { key: 't48-s57', turn: 48, step: 57, kind: 'model', tools: ['cua', 'cua_run_code'], cost: 0.012, calls: 1, rows: [{ bucket: 'input', cost: 0.002, tokens: 1000 }, { bucket: 'cacheRead', cost: 0.008, tokens: 400000 }, { bucket: 'output', cost: 0.002, tokens: 500 }] },
      { key: 't48-s56', turn: 48, step: 56, kind: 'model', tools: [], cost: 0.008, calls: 1, rows: [] },
    ],
  }
  const live = buildLive(traj, { turnOpen: true, lastTurnHint: 48 })
  const cats = live.session.categories
  assert.equal(cats.length, 3)
  assert.equal(cats[0].label, 'PowerShell 执行')
  assert.equal(cats[0].key, 'tool|pwsh')
  assert.ok(Math.abs(cats[0].costCny - 0.02) < 1e-9)
  assert.equal(cats[0].calls, 2)
  assert.ok(cats.some((c) => c.label === '电脑操作 + 电脑操作' && c.key === 'tool|cua+cua_run_code'))
  assert.ok(cats.some((c) => c.label === '模型回复' && c.key === 'model|'))
  assert.equal(new Set(cats.map((c) => c.label)).size, 3, 'slices must have distinct labels, no repeated 模型回复')
  const turnCats = live.turn.categories
  assert.equal(turnCats.length, 3)
  assert.deepEqual(turnCats.map((c) => c.label).sort(), ['PowerShell 执行', '模型回复', '电脑操作 + 电脑操作'].sort())
  const pwshSteps = live.turn.stepList.filter((s) => s.tools[0] === 'pwsh')
  assert.equal(pwshSteps.length, 2)
  assert.ok(pwshSteps.every((s) => s.label === 'PowerShell 执行' && s.kind === 'tool'))
  const detail = live.turn.stepList.find((s) => s.step === 59)
  assert.deepEqual(detail.parts.map((p) => p.bucket), ['cacheRead', 'output'])
})

test('buildReport live + waterfall: baseline = actual + Σ saved, chain stays consistent', async () => {
  const mine = new Map(projections)
  mine.set('session-a', { ...projections.get('session-a'), turnOpen: true, lastTurn: 7 })
  const r = await buildReport({ sessionId: 'session-a', nowMs, deps: { ledger, bridgeState, projections: mine, trajectory } })
  assert.equal(r.live.available, true)
  assert.equal(r.live.turnOpen, true)
  assert.equal(r.live.lastTurn, 7)
  assert.ok(Math.abs(r.live.session.costCny - 1.5 * 6.5) < 1e-9, 'trajectory amounts are USD and use the ledger CNY rate')
  assert.ok(Math.abs(r.live.turn.costCny - 0.4 * 6.5) < 1e-9)
  // whole-day waterfall (== legacy alias r.waterfall)
  const wfD = r.waterfalls.day
  assert.equal(r.waterfall, wfD)
  assert.deepEqual(wfD.steps.map((s) => s.key), ['compress', 'batch'])
  const sumSavedD = wfD.steps.reduce((n, s) => n + s.savedCny, 0)
  assert.ok(Math.abs(wfD.baselineCny - (r.today.totalCny + sumSavedD)) < 1e-9)
  assert.ok(Math.abs(wfD.actualCny - r.today.totalCny) < 1e-9)
  assert.ok(Math.abs(sumSavedD - wfD.totalSavedCny) < 1e-9)
  assert.ok(Math.abs(wfD.steps[0].fromCny - wfD.baselineCny) < 1e-9)
  for (let i = 1; i < wfD.steps.length; i += 1) assert.ok(Math.abs(wfD.steps[i].fromCny - wfD.steps[i - 1].toCny) < 1e-9)
  assert.ok(Math.abs(wfD.steps[wfD.steps.length - 1].toCny - wfD.actualCny) < 1e-9)
  assert.equal(wfD.self.savedCny, 0)
  assert.equal(wfD.self.costCny, 0)
  // conversation waterfall (session scope only)
  const wfS = r.waterfalls.session
  assert.deepEqual(wfS.steps.map((s) => s.key), ['compress', 'batch'])
  const sumSavedS = wfS.steps.reduce((n, s) => n + s.savedCny, 0)
  assert.ok(Math.abs(wfS.baselineCny - (r.session.totalCny + sumSavedS)) < 1e-9)
  assert.ok(Math.abs(wfS.actualCny - r.session.totalCny) < 1e-9)
  assert.ok(Math.abs(wfS.actualCny - 5.9) < 1e-9)
  assert.equal(wfS.self, null)
  for (let i = 1; i < wfS.steps.length; i += 1) assert.ok(Math.abs(wfS.steps[i].fromCny - wfS.steps[i - 1].toCny) < 1e-9)
  assert.ok(Math.abs(wfS.steps[wfS.steps.length - 1].toCny - wfS.actualCny) < 1e-9)
  // standalone waterfall with a tiny actual: self stays 0, no negative running balance
  const small = buildWaterfall(r.items, 0.5)
  assert.ok(Math.abs(small.actualCny - 0.5) < 1e-9)
  assert.ok(small.baselineCny >= small.actualCny)
  for (const s of small.steps) assert.ok(s.toCny >= 0)
})

test('long-term view: history facts, 30-day extrapolation and avoidable items', async () => {
  const r = await buildReport({ sessionId: 'session-a', nowMs, deps: { ledger, bridgeState, projections } })
  const lt = r.longTerm
  // history: 4 sessions on 2 active days; all four sessions are single-day
  assert.equal(lt.days.count, 2)
  assert.equal(lt.multiDay.count, 0)
  assert.equal(lt.singleDay.count, 4)
  assert.ok(Math.abs(lt.singleDay.medianCny - 4.95) < 1e-9)
  assert.ok(Math.abs(lt.projection.dailyCny - 12.9) < 1e-9)
  assert.equal(lt.projection.days, 30)
  assert.ok(Math.abs(lt.projection.totalCny - 387) < 1e-9)
  const byKey = Object.fromEntries(lt.items.map((i) => [i.key, i]))
  for (const key of ['compressLong', 'batchLong', 'outputLong']) assert.ok(byKey[key], 'missing long-term item ' + key)
  assert.ok(!byKey.reviewLong && !byKey.failedLong, 'practice-based extrapolations are not ledger savings')
  const shareA = 2.0 / 5.9
  assert.ok(Math.abs(byKey.compressLong.savedCny - 1.32 * shareA * 30) < 1e-9)
  assert.ok(Math.abs(byKey.batchLong.savedCny - 0.4 * 30) < 1e-9)
  assert.ok(Math.abs(byKey.outputLong.savedCny - 0.16 * 30) < 1e-9)
  assert.ok(!byKey.longSplit, 'no multi-day sessions in the fixture')
  assert.ok(lt.items.every((i) => i.estimated === true))
  // unknown session: still returns long-term view, session waterfall is empty with actual 0
  const r2 = await buildReport({ sessionId: 'session-new', nowMs, deps: { ledger, bridgeState, projections } })
  assert.equal(r2.waterfalls.session.actualCny, 0)
  assert.equal(r2.waterfalls.session.steps.length, 0)
  assert.equal(r2.waterfalls.session.baselineCny, 0)
  assert.ok(r2.longTerm.singleDay.count === 4)
})

test('autoBook wiring: pruned tool results become a quantified prune item (session & day)', async () => {
  const autoBook = {
    bySession: { 'session-a': { tokensSaved: 50000 } },
    actions: [
      { at: nowMs, sessionId: 'session-a', kind: 'prune', ok: true, tokensSaved: 50000 },
      { at: nowMs, sessionId: 'session-a', kind: 'compact', ok: true },
      { at: nowMs - 2 * 86400000, sessionId: 'session-a', kind: 'prune', ok: true, tokensSaved: 999999 },
    ],
  }
  const r = await buildReport({ sessionId: 'session-a', nowMs, deps: { ledger, bridgeState, projections, autoBook } })
  const sByKey = Object.fromEntries(r.sessionItems.map((i) => [i.key, i]))
  const dByKey = Object.fromEntries(r.dayItems.map((i) => [i.key, i]))
  // 50,000 tokens × ¥0.02/M = ¥0.001
  assert.ok(Math.abs(sByKey.prune.savedCny - 0.001) < 1e-12)
  assert.ok(Math.abs(dByKey.prune.savedCny - 0.001) < 1e-12)
  assert.equal(sByKey.prune.owner, 'dsh-cost-radar（自动修剪工具结果）')
  assert.deepEqual(r.waterfalls.session.steps.map((s) => s.key), ['compress', 'batch', 'prune'])
  assert.deepEqual(r.waterfalls.day.steps.map((s) => s.key), ['compress', 'batch', 'prune'])
  const pa = Object.fromEntries(r.pluginAudit.items.map((p) => [p.name, p]))
  assert.ok(Math.abs(pa['dsh-cost-radar'].savedTodayCny - 0.001) < 1e-12)
  // with an empty injected profileDeps, only the canonical scoped self package is listed (always present)
  const rEmpty = await buildReport({ sessionId: 'session-a', nowMs, deps: { ledger, bridgeState, projections, autoBook, profileDeps: {} } })
  assert.deepEqual(rEmpty.pluginAudit.items.map((p) => p.name), ['dsh-cost-radar'])
})

test('long session split estimate: multi-day sessions vs single-day median (hypothetical)', async () => {
  const ledger2 = JSON.parse(JSON.stringify(ledger))
  ledger2.days['2026-12-28'] = {
    date: '2026-12-28', costCny: 4.0, calls: 20, attempts: {}, sessions: [
      { id: 'session-a', title: '格域战线规则与图鉴更新', costCny: 4.0, calls: 20, input: 100000, output: 50000, cacheRead: 10000000, cacheWrite: 0, reasoning: 0, byProviderModel: {} },
    ],
  }
  const r = await buildReport({ sessionId: 'session-a', nowMs, deps: { ledger: ledger2, bridgeState, projections } })
  const lt = r.longTerm
  // session-a now spans 2 days (12-28 and 12-30): total 5.9 + 4.0 = 9.9 ; other three are single-day
  assert.equal(lt.multiDay.count, 1)
  assert.equal(lt.multiDay.activeDays, 2)
  assert.ok(Math.abs(lt.multiDay.totalCny - 9.9) < 1e-9)
  assert.equal(lt.multiDay.sessions[0].title, '格域战线规则与图鉴更新')
  assert.equal(lt.singleDay.count, 3)
  // singles: 6.0, 4.0, 0.78 → median 4.0
  assert.ok(Math.abs(lt.singleDay.medianCny - 4.0) < 1e-9)
  const split = lt.items.find((i) => i.key === 'longSplit')
  assert.ok(split, 'missing longSplit')
  assert.ok(Math.abs(split.beforeCny - 9.9) < 1e-9)
  assert.ok(Math.abs(split.afterCny - 2 * 4.0) < 1e-9)
  assert.ok(Math.abs(split.savedCny - 1.9) < 1e-9)
  assert.ok(r.tips.some((t) => t.text.includes('已跨 2 个活跃日')))
})

test('fetchSessionTrajectory: full detail (keeps step parts + call leaves), tail merged across pages for long sessions', async () => {
  const calls = []
  const short = {
    async getSessionTrajectory(q) {
      calls.push(q)
      return { totalSteps: 5, cost: 1, steps: trajectory.steps, operations: [] }
    },
  }
  const a = await fetchSessionTrajectory(short, 'session-a')
  assert.equal(calls.length, 1)
  assert.equal(calls[0].detail, 'full')
  assert.equal(calls[0].order, 'time')
  assert.equal(a.totalSteps, 5)
  const longCalls = []
  const long = {
    async getSessionTrajectory(q) {
      longCalls.push(q)
      if (q.offset === 0) {
        return {
          totalSteps: 900, cost: 5,
          steps: [{ key: 's-1-1', turn: 1, step: 1, kind: 'tool', tools: ['pwsh'], cost: 1, calls: 1, rows: [] }],
          operations: [{ kind: 'tool', tools: ['pwsh'], cost: 4, calls: 10, steps: 20 }],
          operationGroups: [{ kind: 'tool', tools: ['pwsh'], cost: 4, calls: 10, steps: 20 }],
        }
      }
      if (q.offset === 800) {
        return {
          totalSteps: 900, cost: 5, offset: 800,
          steps: [{ key: 's-44-1', turn: 44, step: 1, kind: 'model', tools: [], cost: 0.2, calls: 1, rows: [
            { bucket: 'input', cost: 0.05, tokens: 1000 }, { bucket: 'cacheRead', cost: 0.01, tokens: 50000 }, { bucket: 'output', cost: 0.14, tokens: 800 },
          ] }],
        }
      }
      return { totalSteps: 900, cost: 5, offset: q.offset, steps: [{ key: 's-43-1', turn: 43, step: 1, kind: 'tool', tools: ['pwsh'], cost: 0.3, calls: 1, rows: [] }] }
    },
  }
  const b = await fetchSessionTrajectory(long, 'session-big')
  assert.equal(longCalls.length, 3, 'first page + tail page + one older page until previous turn is reached')
  assert.equal(longCalls[0].detail, 'full')
  assert.equal(longCalls[1].detail, 'full')
  assert.equal(longCalls[1].offset, 800)
  assert.equal(longCalls[1].order, 'time')
  assert.equal(longCalls[2].offset, 700)
  assert.equal(b.steps.length, 2, 'merged tail + older page, first page steps not duplicated')
  assert.equal(b.operationGroups[0].tools[0], 'pwsh')
  const liveB = buildLive(b, { turnOpen: true, lastTurnHint: 44 })
  assert.ok(Math.abs(liveB.turn.costCny - 0.2) < 1e-9, 'turn only counts the current turn steps')
  const st = liveB.turn.stepList[0]
  assert.equal(st.key, 's-44-1')
  assert.deepEqual(st.parts.map((p) => p.bucket), ['output', 'input', 'cacheRead'])
  assert.equal(liveB.session.categories[0].label, 'PowerShell 执行')
  assert.equal(await fetchSessionTrajectory(null, 'x'), null)
})

test('HTTP handler: self-calculated report without cost-meter, owner auth and methods', async () => {
  const fs = await import('node:fs/promises')
  const os = await import('node:os')
  const path = await import('node:path')
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'guard-test-'))
  const now = Date.now()
  const usage = { inputTokens: 1000000, outputTokens: 1000000, cacheReadTokens: 1000000, cacheWriteTokens: 0, reasoningTokens: 0 }
  const lines = [
    { type: 'session', id: 'a', createdAt: now - 10000, time: now - 10000, isSeeded: false },
    { type: 'session/title', time: now - 9000, data: { title: '自算测试' } },
    { type: 'assistant/message', time: now - 5000, data: { turn: 1, step: 1, message: { source: { provider: 'test-provider', model: 'test-model' } }, usage } },
    { type: 'assistant/message', time: now - 1000, data: { turn: 2, step: 1, message: { source: { provider: 'test-provider', model: 'test-model' } }, usage } },
  ].map((e) => JSON.stringify(e)).join('\n')
  const sessionDir = path.join(tmp, 'sessions', 'ws', 'session-a')
  await fs.mkdir(sessionDir, { recursive: true })
  await fs.writeFile(path.join(sessionDir, 'session.v4.jsonl.zstd'), zlib.zstdCompressSync(Buffer.from(lines + '\n')))
  await fs.mkdir(path.join(tmp, 'storages', 'dsh-cost-guard'), { recursive: true })
  await fs.writeFile(path.join(tmp, 'storages', 'dsh-cost-guard', 'pricing.json'), JSON.stringify({
    currency: 'CNY', symbol: '¥', exchangeRate: 7, peakEnabled: false,
    prices: { models: { 'test-model': { cacheHit: 0.1, cacheMiss: 1, output: 2, cacheWrite: 1, reasoning: 0 } } },
  }))
  assert.equal(await fs.stat(path.join(tmp, 'storages', 'cost-meter', 'ledger.json')).then(() => true, () => false), false, 'test home must not contain a cost-meter ledger')
  const h2 = createReportHandler({ dshHome: tmp, cache: { projections: new Map() } })
  const call = async (url, method = 'GET', peer = { principal: { kind: 'owner' } }) => {
    const res = { status: 0, headers: {}, body: '', writeHead(s, h) { this.status = s; this.headers = h }, end(b) { if (b) this.body += b } }
    await h2({ method, url }, res, peer)
    return { status: res.status, json: res.body ? JSON.parse(res.body) : null }
  }
  const ok = await call(REPORT_ROUTE + '?id=session-a')
  assert.equal(ok.status, 200)
  assert.equal(ok.json.ok, true)
  assert.equal(JSON.stringify(ok.json).includes('items'), true)
  assert.equal(ok.json.live.available, true)
  // $0.1 cacheRead + $1 input + $2 output = $3.1 per call × 7 CNY/USD = ¥21.7.
  assert.ok(Math.abs(ok.json.live.session.costCny - 43.4) < 1e-6, 'live.session is self-calculated in CNY without cost-meter')
  assert.ok(Math.abs(ok.json.live.turn.costCny - 21.7) < 1e-6, 'the last turn contains only its own step')
  assert.equal(ok.json.live.turn.steps, 1)
  assert.ok(Math.abs(ok.json.today.dshCny - 43.4) < 1e-6, 'today comes from the same self-calculated ledger')
  assert.ok(Math.abs(ok.json.waterfall.actualCny - ok.json.today.totalCny) < 1e-9)
  // DSH before 0.2.2-rc.2 calls HTTP handlers with no Peer; legacy hosts must still work.
  const legacy = await call(REPORT_ROUTE + '?id=session-a', 'GET', undefined)
  assert.equal(legacy.status, 200, 'handler without Peer must work on older DSH')
  assert.equal(legacy.json.ok, true)
  assert.equal((await call(REPORT_ROUTE + '?id=session-a', 'GET', { principal: { kind: 'guest' } })).status, 403)
  assert.equal((await call(REPORT_ROUTE + '?id=session-a', 'GET', { principal: { kind: 'share-viewer' } })).status, 403)
  assert.equal((await call(REPORT_ROUTE + '?id=bad%20id')).status, 400)
  assert.equal((await call(REPORT_ROUTE + '?id=session-a', 'POST')).status, 405)
  await fs.rm(tmp, { recursive: true, force: true })
})

test('codex: conversation-native usage comes from bridge state v2 (today / total / days)', async () => {
  const r = await buildReport({ sessionId: 'session-a', nowMs, deps: { ledger, bridgeState, projections } })
  const cx = r.codex
  assert.ok(cx, 'report.codex missing')
  assert.equal(cx.matched, true)
  assert.equal(cx.model, 'deepseek-flash')
  assert.equal(cx.latest, null)
  // session-a bridge row: input 200000, cached 40000000, output 100000, reasoning 40000, calls 100, costUsd 0.6 → ×6.5 = ¥3.9
  assert.equal(cx.today.calls, 100)
  assert.equal(cx.today.input, 200000)
  assert.equal(cx.today.cacheRead, 40000000)
  assert.equal(cx.today.output, 100000)
  assert.equal(cx.today.reasoning, 40000)
  assert.equal(cx.today.cacheWrite, 0)
  assert.ok(Math.abs(cx.today.costCny - 3.9) < 1e-9)
  assert.equal(cx.today.tokens, 200000 + 40000000 + 100000)
  assert.ok(Math.abs(cx.month.costCny - 3.9) < 1e-9)
  assert.ok(Math.abs(cx.total.costCny - 3.9) < 1e-9)
  assert.equal(cx.days.length, 1)
  assert.equal(cx.days[0].date, '2026-12-30')
  assert.ok(Math.abs(cx.days[0].costCny - 3.9) < 1e-9)
  assert.equal(cx.days[0].tokens, 200000 + 40000000 + 100000)
  // unknown conversation → matched false, zeros, no throw
  const r2 = await buildReport({ sessionId: 'session-new', nowMs, deps: { ledger, bridgeState, projections } })
  assert.equal(r2.codex.matched, false)
  assert.equal(r2.codex.total.tokens, 0)
  assert.equal(r2.codex.total.calls, 0)
  assert.deepEqual(r2.codex.days, [])
})

test('codex: per-step usage is merged into live turn, step list and step spend parts', async () => {
  const codexStepState = {
    version: 2,
    sessions: {
      'session-a.json': {
        dshSessionId: 'session-a', model: 'deepseek-flash',
        days: { '2026-12-30': { input: 1200, cached: 12000, output: 600, reasoning: 120, calls: 3, costUsd: 0.046 } },
        steps: {
          '7:2': { turn: 7, step: 2, atMs: nowMs - 2000, model: 'deepseek-flash', calls: 1, tokens: { input: 1000, cacheRead: 10000, cacheWrite: 0, output: 500, reasoning: 100 }, costUsd: 0.012, unpriced: false },
          '7:3': { turn: 7, step: 3, atMs: nowMs - 1000, model: 'deepseek-flash', calls: 2, tokens: { input: 200, cacheRead: 2000, cacheWrite: 0, output: 100, reasoning: 20 }, costUsd: 0.034, unpriced: true },
        },
      },
    },
  }
  const mine = new Map(projections)
  mine.set('session-a', { ...projections.get('session-a'), turnOpen: true, lastTurn: 7 })
  const native = {
    cost: 0.3, apiCost: 0.3, totalSteps: 1, totalCalls: 1,
    operationGroups: [{ kind: 'model', tools: ['pwsh'], cost: 0.3, calls: 1, steps: 1 }],
    steps: [{ key: 't7-s1', turn: 7, step: 1, kind: 'model', tools: ['pwsh'], cost: 0.3, calls: 1, rows: [{ bucket: 'cacheRead', cost: 0.3, tokens: 100000 }] }],
  }
  const r = await buildReport({ sessionId: 'session-a', nowMs, deps: { ledger, bridgeState: codexStepState, projections: mine, trajectory: native } })
  const live = r.live
  assert.equal(live.turn.steps, 3)
  assert.ok(Math.abs(live.turn.costCny - (0.3 + 0.012 + 0.034) * 6.5) < 1e-9, JSON.stringify(live.turn))
  const codexSteps = live.turn.stepList.filter((s) => s.via === 'codex')
  assert.equal(codexSteps.length, 2)
  assert.ok(codexSteps.every((s) => s.turn === 7 && s.label === 'Codex 调用' && s.kind === 'tool' && s.tools[0] === 'codex_tool'))
  const latest = live.recentSteps[0]
  assert.equal(latest.via, 'codex')
  assert.equal(latest.key, 'codex-7-3')
  assert.deepEqual(latest.parts.map((p) => p.bucket).sort(), ['cacheRead', 'input', 'output'])
  assert.ok(Math.abs(latest.parts.reduce((n, p) => n + p.sharePct, 0) - 100) < 1e-9)
  assert.equal(live.turn.categories.some((c) => c.label === 'Codex 调用'), true)
  assert.equal(r.live.available, true)
  // Unpriced bridge step falls back to the bundled local price table, so the
  // step is never dropped from the top ring when the bridge has no price yet.
  const noPrice = JSON.parse(JSON.stringify(codexStepState))
  noPrice.sessions['session-a.json'].steps['7:3'].costUsd = 0
  const r2 = await buildReport({ sessionId: 'session-a', nowMs, deps: { ledger, bridgeState: noPrice, projections: mine, trajectory: native } })
  const fallback = r2.live.recentSteps.find((s) => s.key === 'codex-7-3')
  assert.ok(fallback && fallback.costCny > 0 && fallback.parts.length > 0, JSON.stringify(fallback))
})

test('wiring: guard owns the Codex view; bridge withdraws its standalone view when guard is present', async () => {
  const fs = await import('node:fs')
  const path = await import('node:path')
  const dir = path.dirname(fileURLToPath(import.meta.url))
  const guardClient = fs.readFileSync(path.join(dir, '..', 'client.js'), 'utf8')
  assert.ok(guardClient.includes('__DSH_COST_GUARD_ACTIVE__ = true'))
  assert.ok(guardClient.includes("dispatchEvent(new Event('dsh-cost-guard:ready'))"))
  assert.ok(guardClient.includes('Codex 原生用量（本对话）'))
  assert.ok(guardClient.includes('本对话费用瀑布'))
  assert.ok(guardClient.includes('整天费用瀑布'))
  assert.ok(guardClient.includes('手动项（需你配合，全部归在这里）'))
  assert.ok(guardClient.includes('短期机会') && guardClient.includes('长期假设'))
  assert.ok(guardClient.includes('今日合计（DSH + Codex）'))
  assert.ok(guardClient.includes("title: '实时消耗'"))
  assert.ok(guardClient.includes('本轮消耗 · 第 '))
  assert.ok(guardClient.includes('已装插件 · 费用评估'))
  assert.ok(guardClient.includes('费用瀑布只统计这台电脑实际安装且可量化的优化'))
  assert.ok(!guardClient.includes('缓存命中红利'), 'platform cache savings must not be listed')
  assert.ok(!guardClient.includes('谷时运行红利'), 'peak/off-peak price savings must not be listed')
  assert.ok(!guardClient.includes('预计本会话总花费'))
  assert.ok(!guardClient.includes('下一轮预估'))
  const bridgePath = path.join(dir, '..', '..', 'codex-cost-bridge', 'client.js')
  if (fs.existsSync(bridgePath)) {
    const bridgeClient = fs.readFileSync(bridgePath, 'utf8')
    assert.ok(bridgeClient.includes('__DSH_COST_GUARD_ACTIVE__'))
    assert.ok(bridgeClient.includes("addEventListener('dsh-cost-guard:ready', withdraw)"))
    assert.ok(bridgeClient.includes('codex-cost-bridge-usage'))
  }
})

test('auto optimizer book: records prunes & compactions and summarizes per session', () => {
  const book = createAutoBook()
  recordAuto(book, { at: 1000, sessionId: 'session-a', kind: 'prune', ok: true, label: '自动修剪超大工具结果', detail: 'x', charsRemoved: 4000, prunedBlocks: 2 })
  recordAuto(book, { at: 2000, sessionId: 'session-a', kind: 'compact', ok: false, label: '自动压缩上下文（未执行）', detail: 'blocked' })
  recordAuto(book, { at: 3000, sessionId: 'session-b', kind: 'prune', ok: true, charsRemoved: 800, prunedBlocks: 1 })
  const sum = summarizeAuto(book, { sessionId: 'session-a', enabled: true, thresholds: { compactPct: 0.85 } })
  assert.equal(sum.totals.pruneRuns, 2)
  assert.equal(sum.totals.charsRemoved, 4800)
  assert.equal(sum.totals.tokensSaved, 1200)
  assert.equal(sum.totals.prunedBlocks, 3)
  assert.equal(sum.totals.compactAttempts, 1)
  assert.equal(sum.totals.compactOk, 0)
  assert.equal(sum.session.pruneRuns, 1)
  assert.equal(sum.session.charsRemoved, 4000)
  assert.equal(sum.session.compactAttempts, 1)
  assert.equal(sum.actions.length, 3)
  assert.equal(sum.actions[0].sessionId, 'session-b')
  assert.equal(sum.sessionActions[0].kind, 'compact')
  assert.equal(estimateTokens(4000), 1000)
  // disabled + empty book never throws
  const empty = summarizeAuto(null, { enabled: false })
  assert.equal(empty.enabled, false)
  assert.equal(empty.actions.length, 0)
  assert.equal(empty.totals.charsRemoved, 0)
})

test('buildReport carries auto snapshot and today sessions (for UI composition)', async () => {
  const book = createAutoBook()
  recordAuto(book, { sessionId: 'session-a', kind: 'prune', ok: true, charsRemoved: 1200, prunedBlocks: 1 })
  const auto = summarizeAuto(book, { sessionId: 'session-a', enabled: true })
  const r = await buildReport({ sessionId: 'session-a', nowMs, deps: { ledger, bridgeState, projections, auto } })
  assert.deepEqual(r.auto, auto)
  assert.ok(Array.isArray(r.today.sessions))
  assert.ok(r.today.sessions.length > 0)
  assert.ok(r.today.sessions.every((x) => typeof x.title === 'string' && typeof x.costCny === 'number'))
  assert.ok(r.today.sessions.every((x, i, arr) => i === 0 || arr[i - 1].costCny >= x.costCny), 'today sessions sorted by cost')
})

test('client UI: no 说人话 wording; has charts, Codex-in-category merge, auto panel', async () => {
  const fs = await import('node:fs')
  const path = await import('node:path')
  const here = path.dirname(fileURLToPath(import.meta.url))
  const clientSrc = fs.readFileSync(path.join(here, '..', 'client.js'), 'utf8')
  const indexSrc = fs.readFileSync(path.join(here, '..', 'index.js'), 'utf8')
  assert.ok(!clientSrc.includes('说人话'), 'client must not contain 说人话')
  for (const text of ['本会话费用构成（含 Codex）', '今日花费构成（按会话 & Codex）', '自动优化（插件自动执行）', '费用瀑布', 'Codex 原生调用', 'mergeCodexCats']) {
    assert.ok(clientSrc.includes(text), 'client missing ' + text)
  }
  assert.ok(indexSrc.includes('toolResultPruner'), 'index should use official toolResultPruner')
  assert.ok(indexSrc.includes('compactNow'), 'index should try official compaction')
  assert.ok(indexSrc.includes('agent/created'), 'index should listen for agents')
})

test('0.6 settings: normalize clamps, handler enforces owner and round-trips', async () => {
  const n = normalizeSettings({ autoCompactPct: 1.7, autoPromptReview: false, autoCallGuard: 0 })
  assert.equal(n.autoCompactPct, 0.98)
  assert.equal(n.autoPromptReview, false)
  assert.equal(n.autoCallGuard, false)
  assert.equal(n.autoOptimize, true)
  const settings = normalizeSettings({})
  const applied = []
  const persisted = []
  const handle = createSettingsHandler({ settings, onApply: (s) => applied.push(s), persist: (s) => persisted.push(s) })
  const call = async (method, body, peer) => {
    const out = { status: 0, payload: null }
    const res = { writeHead(s) { out.status = s }, end(txt) { try { out.payload = JSON.parse(txt) } catch { out.payload = txt } } }
    const req = { method, async *[Symbol.asyncIterator]() { if (body !== undefined) yield Buffer.from(JSON.stringify(body)) } }
    await handle(req, res, peer)
    return out
  }
  const denied = await call('GET', undefined, { principal: { kind: 'guest' } })
  assert.equal(denied.status, 403)
  const legacy = await call('GET', undefined, undefined)
  assert.equal(legacy.status, 200, 'settings handler without Peer must work on older DSH')
  assert.equal(legacy.payload.settings.autoCompactPct, 0.85)
  assert.equal((await call('POST', { autoCompactPct: 0.7 }, { principal: { kind: 'share-viewer' } })).status, 403)
  const got = await call('GET', undefined, { principal: { kind: 'owner' } })
  assert.equal(got.status, 200)
  assert.equal(got.payload.settings.autoCompactPct, 0.85)
  const post = await call('POST', { autoPromptReview: false, autoCompactPct: 0.7 }, { principal: { kind: 'owner' } })
  assert.equal(post.status, 200)
  assert.equal(post.payload.settings.autoPromptReview, false)
  assert.equal(post.payload.settings.autoCompactPct, 0.7)
  assert.equal(post.payload.persisted, true)
  assert.equal(applied.length, 1)
  assert.equal(persisted.length, 1)
  assert.equal(settings.autoPromptReview, false)
  assert.equal(SETTINGS_ROUTE, '/cost-guard/settings')
})

test('0.6 tool guard: blocks empty shell, duplicate reads on 2nd call, other tools on 3rd call; different args pass', async () => {
  const autoBook = createAutoBook()
  const settings = normalizeSettings({})
  const guard = createToolGuard({ getSettings: () => settings, autoBook, estimateStepCny: () => 0.01, sessionIdOf: (a) => a?.sessionId || 's1' })
  const exec = (name, args, agent = { sessionId: 's1' }) => ({ name, args, agent, arguments: args })
  const next = () => Promise.resolve({ kind: 'allow', marker: true })
  // empty shell command denied
  const d0 = await guard.onPreTool(exec('pwsh', { command: '   ' }), next)
  assert.equal(d0.kind, 'deny')
  assert.ok(d0.reason.includes('空命令'))
  // first read allowed, second identical read denied
  const r1 = await guard.onPreTool(exec('read', { path: 'a.bin' }), next)
  assert.equal(r1.kind, 'allow')
  const r2 = await guard.onPreTool(exec('read', { path: 'a.bin' }), next)
  assert.equal(r2.kind, 'deny')
  // different args reset the streak
  const r3 = await guard.onPreTool(exec('read', { path: 'b.bin' }), next)
  assert.equal(r3.kind, 'allow')
  // other tool: first and second allowed, third identical denied
  const w1 = await guard.onPreTool(exec('write', { path: 'x', content: '1' }), next)
  const w2 = await guard.onPreTool(exec('write', { path: 'x', content: '1' }), next)
  const w3 = await guard.onPreTool(exec('write', { path: 'x', content: '1' }), next)
  assert.equal(w1.kind, 'allow')
  assert.equal(w2.kind, 'allow')
  assert.equal(w3.kind, 'deny')
  // reset allows again
  guard.resetAgent({ sessionId: 's1' })
  const w4 = await guard.onPreTool(exec('write', { path: 'x', content: '1' }), next)
  assert.equal(w4.kind, 'allow')
  // disabled guard passes everything
  settings.autoCallGuard = false
  const off = await guard.onPreTool(exec('write', { path: 'x', content: '1' }), next)
  assert.equal(off.kind, 'allow')
  assert.equal(guard.states.size, 1)
  const s = summarizeAuto(autoBook, { sessionId: 's1', enabled: true })
  assert.ok(s.totals.guardBlocks >= 2, 'guard blocks are recorded')
  assert.ok(s.session.guardBlocks >= 2)
  assert.ok(s.totals.guardSavedCny > 0)
})

test('0.6 prompt review: registers section only when enabled and disposes on disable', () => {
  const sections = []
  let disposed = 0
  const scoped = {
    systemPrompt: { section(opt) { sections.push(opt); return () => { disposed += 1 } } },
    effect(fn) { const cleanup = fn(); return cleanup },
  }
  let active = true
  const ctx = { inject(deps, cb) { assert.deepEqual(deps, ['systemPrompt']); cb(scoped) } }
  const pr = setupPromptReview(ctx, { getEnabled: () => active })
  assert.equal(pr.active, true)
  assert.equal(sections.length, 1)
  assert.equal(sections[0].name, 'dsh-cost-guard:final-review')
  assert.ok(sections[0].text.includes('最终审查'))
  assert.equal(pr.apply(false), true)
  assert.equal(pr.active, false)
  assert.equal(disposed, 1)
  assert.equal(pr.apply(true), true)
  assert.equal(sections.length, 2)
  assert.equal(pr.apply(true), true)
  assert.equal(sections.length, 2, 'idempotent enable')
})

test('0.6 analyzer: classify unknown plugins by text, never quantify unknown savings', async () => {
  const { analyzePlugins } = await import('../lib/analyzer.js')
  const res = await analyzePlugins({
    installedDeps: { 'billion-context': '1', 'dsh-batch-tool-calls': '1', 'my-compress-helper': '1', 'x-billing-tool': '1', 'x-theme-pack': '1' },
    profileDir: '',
    runtime: { compressSessionCny: 0.5, compressDayCny: 0.2, batchSessionCny: 0.1, batchDayCny: 0.05 },
  })
  const by = Object.fromEntries(res.items.map((p) => [p.name, p]))
  assert.equal(by['my-compress-helper'].status, 'likely')
  assert.equal(by['x-billing-tool'].status, 'support')
  assert.equal(by['x-theme-pack'].status, 'none')
  for (const n of ['my-compress-helper', 'x-billing-tool', 'x-theme-pack']) {
    assert.equal(by[n].savedSessionCny, 0)
    assert.equal(by[n].savedTodayCny, 0)
  }
  assert.ok(Math.abs(by['billion-context'].savedTodayCny - 0.2) < 1e-9)
  assert.equal(by['dsh-cost-radar'].status, 'quantified')
  assert.equal(res.items.length, 6)
})

test('0.6 client wiring: right sidebar, folds, settings, step donut, opportunities group', async () => {
  const fs = await import('node:fs')
  const path = await import('node:path')
  const here = path.dirname(fileURLToPath(import.meta.url))
  const clientSrc = fs.readFileSync(path.join(here, '..', 'client.js'), 'utf8')
  for (const text of ['sidebarRightTabs', 'sidebar.right.pane.tab', 'sidebar.right.pane.tab.title', "id: 'dsh-cost-radar'", "SIDEBAR_ID = 'dsh-cost-guard'", 'StepSpend', 'SettingsPanel', '/cost-guard/settings', 'function Fold', '收起设置', '手动项（需你配合，全部归在这里）']) {
    assert.ok(clientSrc.includes(text), 'client missing ' + text)
  }
  assert.ok(!clientSrc.includes('说人话'))
})

test('0.7 client pie colors: fixed distinct color per call type, step rows expandable with own pie', async () => {
  const fs = await import('node:fs')
  const vm = await import('node:vm')
  const path = await import('node:path')
  const here = path.dirname(fileURLToPath(import.meta.url))
  const clientSrc = fs.readFileSync(path.join(here, '..', 'client.js'), 'utf8')
  const ReactStub = { createElement() { return null }, useEffect() {}, useState(v) { return [v, () => {}] }, useRef(v) { return { current: v } } }
  const sandbox = { window: { __ModuleLoader__: { load(d) { sandbox.__def = d } }, addEventListener() {}, dispatchEvent() {} }, console, setTimeout, clearTimeout }
  vm.runInNewContext(clientSrc, sandbox)
  const plugin = sandbox.__def.factory((id) => (id === 'react' ? ReactStub : {}))
  const { callColor, leafKeyOfClient, bucketColor } = plugin.__test
  const pwsh = { kind: 'command', tools: ['pwsh'], label: 'PowerShell 执行' }
  const read = { kind: 'read', tools: ['read'], label: '读取文件' }
  const cua = { kind: 'multi-tool', tools: ['cua_run_code', 'cua'], label: '电脑操作 + 电脑操作' }
  const model = { kind: 'model', tools: [], label: '模型回复' }
  assert.equal(leafKeyOfClient(cua), leafKeyOfClient({ kind: 'multi-tool', tools: ['cua', 'cua_run_code'] }), 'tool order does not change leaf')
  const colors = [pwsh, read, cua, model].map((c) => callColor(c))
  assert.equal(new Set(colors).size, 4, 'different calls must use different colors')
  assert.equal(callColor(pwsh), callColor({ kind: 'command', tools: ['pwsh'] }), 'same call keeps the same color across steps')
  assert.equal(callColor(model), '#ff648f')
  assert.equal(callColor({ kind: 'command', tools: ['pwsh'] }), callColor({ kind: 'command', tools: ['pwsh'], label: 'x' }), 'color is driven by kind+tools, not label or index')
  // real trajectory shape: kind='model' + tools ['pwsh'] must NOT be colored/labelled as model reply
  const realPwsh = { kind: 'model', tools: ['pwsh'], label: '模型回复' }
  assert.equal(callColor(realPwsh), callColor(pwsh), 'pwsh step (kind=model, tools=[pwsh]) gets the pwsh color')
  assert.notEqual(callColor(realPwsh), callColor(model))
  assert.equal(leafKeyOfClient(realPwsh), 'tool|pwsh')
  assert.equal(leafKeyOfClient({ kind: 'model', tools: ['cua_run_code', 'cua'] }), 'tool|cua+cua_run_code')
  assert.equal(leafKeyOfClient(model), 'model|')
  assert.equal(callColor({ kind: 'model', tools: [] }), '#ff648f')
  assert.equal(callColor({ kind: 'model', tools: ['read'] }), '#ffae19')
  assert.notEqual(bucketColor('input'), bucketColor('cacheRead'))
  assert.notEqual(bucketColor('output'), bucketColor('reasoning'))
  for (const text of ['aria-expanded', 'data-step-detail', 'useState(null)', 'expandable-hint-not-needed']) {
    if (text === 'expandable-hint-not-needed') continue
    assert.ok(clientSrc.includes(text), 'client missing ' + text)
  }
  assert.ok(!clientSrc.includes('PALETTE[groups.length % PALETTE.length]'), 'no index-cycled pie colors')
})

test('0.9 whole-round billing buckets: summarizeParts merges by bucket and turn.parts covers every step', () => {
  const merged = summarizeParts([
    { parts: [{ bucket: 'input', costCny: 0.1, tokens: 100 }, { bucket: 'cacheRead', costCny: 0.2, tokens: 200 }, { bucket: 'input', costCny: 0.05, tokens: 50 }] },
    { parts: [{ bucket: 'output', costCny: 0.3, tokens: 30 }, { bucket: 'cacheRead', costCny: 0.05, tokens: 50 }] },
  ])
  assert.deepEqual(merged.parts.map((p) => p.bucket), ['output', 'cacheRead', 'input'])
  assert.ok(Math.abs(merged.totalCny - 0.7) < 1e-9)
  const by = Object.fromEntries(merged.parts.map((p) => [p.bucket, p]))
  assert.ok(Math.abs(by.input.costCny - 0.15) < 1e-9)
  assert.equal(by.input.tokens, 150)
  assert.ok(Math.abs(by.cacheRead.costCny - 0.25) < 1e-9)
  assert.ok(Math.abs(merged.parts.reduce((n, p) => n + p.sharePct, 0) - 100) < 1e-9)
  assert.deepEqual(summarizeParts([]), { parts: [], totalCny: 0 })

  const steps = []
  for (let i = 0; i < 38; i++) {
    steps.push({ key: `t5-s${i + 1}`, turn: 5, step: i + 1, kind: 'model', tools: ['pwsh'], cost: 0.01, calls: 1, rows: [
      { bucket: 'cacheRead', cost: 0.006, tokens: 1000 },
      { bucket: 'output', cost: 0.004, tokens: 100 },
    ] })
  }
  steps.push({ key: 't4-s1', turn: 4, step: 1, kind: 'model', tools: [], cost: 0.5, calls: 1, rows: [{ bucket: 'input', cost: 0.5, tokens: 5000 }] })
  const live = buildLive({ cost: 0.88, totalSteps: 39, totalCalls: 39, operationGroups: [{ kind: 'model', tools: ['pwsh'], cost: 0.38, calls: 38, steps: 38 }, { kind: 'model', tools: [], cost: 0.5, calls: 1, steps: 1 }], steps }, { turnOpen: true, lastTurnHint: 5 })
  assert.equal(live.turn.number, 5)
  assert.equal(live.turn.steps, 38)
  assert.equal(live.turn.stepList.length, 38, 'every step of the round is kept for the per-step donut')
  assert.equal(live.turn.stepList[0].step, 38)
  assert.equal(live.turn.stepList[37].step, 1)
  assert.ok(Math.abs(live.turn.stepList.reduce((n, s) => n + s.costCny, 0) - live.turn.costCny) < 1e-9, 'per-step slices sum to the round total')
  assert.ok(Math.abs(live.turn.costCny - 0.38) < 1e-9)
  assert.ok(Math.abs(live.turn.partsCny - 0.38) < 1e-9)
  const tp = Object.fromEntries(live.turn.parts.map((p) => [p.bucket, p]))
  assert.ok(Math.abs(tp.cacheRead.costCny - 0.228) < 1e-9)
  assert.ok(Math.abs(tp.output.costCny - 0.152) < 1e-9)
  assert.ok(Math.abs(live.turn.parts.reduce((n, p) => n + p.costCny, 0) - live.turn.costCny) < 1e-9, 'whole-round parts are not truncated with the 36-row step list')
})

test('0.9 live trajectory is USD-based: CNY rate converts step, round and bucket amounts', async () => {
  assert.equal(exchangeRateOf({ config: { currency: 'CNY', exchangeRate: 6.6621, fxRates: { USD: 1, CNY: 6.6621 } } }), 6.6621)
  assert.equal(exchangeRateOf({ config: { currency: 'USD', exchangeRate: 1, fxRates: { USD: 1, CNY: 6.6621 } } }), 6.6621, 'CNY display rate must come from fxRates when cost-meter display currency is USD')
  assert.equal(exchangeRateOf({ config: { currency: 'CNY', exchangeRate: 6.5 } }), 6.5)
  const trajectory = {
    cost: 0.000904674, apiCost: 0.000904674, totalSteps: 1, totalCalls: 1,
    operationGroups: [{ kind: 'model', tools: [], cost: 0.000904674, calls: 1, steps: 1 }],
    steps: [{
      key: 't12-s1', turn: 12, step: 1, kind: 'model', tools: [], cost: 0.000904674, calls: 1,
      rows: [
        { bucket: 'cacheRead', tokens: 151808, rate: 0.003, cost: 0.000455424 },
        { bucket: 'output', tokens: 620, rate: 0.6, cost: 0.000372 },
        { bucket: 'input', tokens: 515, rate: 0.15, cost: 0.00007725 },
      ],
    }],
  }
  const raw = JSON.stringify(trajectory)
  const range = 6.6621
  const live = buildLive(trajectory, { turnOpen: false, lastTurnHint: 12, rate: range })
  const expect = (usd) => usd * range
  assert.ok(Math.abs(live.turn.costCny - expect(0.000904674)) < 1e-12, 'turn total is converted to CNY')
  assert.ok(Math.abs(live.turn.partsCny - expect(0.000904674)) < 1e-12)
  assert.ok(Math.abs(live.session.costCny - expect(0.000904674)) < 1e-12)
  const parts = Object.fromEntries(live.turn.parts.map((p) => [p.bucket, p.costCny]))
  assert.ok(Math.abs(parts.cacheRead - expect(0.000455424)) < 1e-12)
  assert.ok(Math.abs(parts.output - expect(0.000372)) < 1e-12)
  assert.ok(Math.abs(parts.input - expect(0.00007725)) < 1e-12)
  assert.ok(Math.abs(parts.cacheRead + parts.output + parts.input - live.turn.costCny) < 1e-12)
  assert.ok(Math.abs(live.turn.stepList[0].costCny - expect(0.000904674)) < 1e-12)
  assert.equal(JSON.stringify(trajectory), raw, 'the shared trajectory snapshot is not mutated')
  assert.ok(Math.abs(live.turn.costCny - 0.006027) < 1e-5, 'turn 12 matches the native footer ¥0.006')

  const report = await buildReport({ sessionId: 'session-a', nowMs, deps: { ledger, bridgeState, projections, trajectory } })
  assert.ok(Math.abs(report.live.turn.costCny - 0.000904674 * 6.5) < 1e-12, 'buildReport applies the ledger rate automatically')
})

test('0.9 sidebar dual donut: every-round bucket slices merge, keep bucket colors and reconcile with round total', async () => {
  const fs = await import('node:fs')
  const vm = await import('node:vm')
  const path = await import('node:path')
  const here = path.dirname(fileURLToPath(import.meta.url))
  const clientSrc = fs.readFileSync(path.join(here, '..', 'client.js'), 'utf8')
  const ReactStub = { createElement() { return null }, useEffect() {}, useState(v) { return [v, () => {}] }, useRef(v) { return { current: v } } }
  const sandbox = { window: { __ModuleLoader__: { load(d) { sandbox.__def = d } }, addEventListener() {}, dispatchEvent() {} }, console, setTimeout, clearTimeout }
  vm.runInNewContext(clientSrc, sandbox)
  const plugin = sandbox.__def.factory((id) => (id === 'react' ? ReactStub : {}))
  const { roundPartSlices, bucketColor } = plugin.__test
  const r = roundPartSlices([
    { bucket: 'cacheRead', label: '缓存读取', costCny: 0.2 },
    { bucket: 'input', label: '输入', costCny: 0.05 },
    { bucket: 'cacheRead', label: '缓存读取', costCny: 0.1 },
    { bucket: 'output', label: '输出', costCny: 0.05 },
  ], 0.5)
  assert.ok(Math.abs(r.total - 0.5) < 1e-9)
  const by = Object.fromEntries(r.parts.map((p) => [p.key, p]))
  assert.ok(Math.abs(by.cacheRead.value - 0.3) < 1e-9)
  assert.ok(Math.abs(by.input.value - 0.05) < 1e-9)
  assert.ok(Math.abs(by.output.value - 0.05) < 1e-9)
  assert.equal(by.input.color, bucketColor('input'))
  assert.equal(by.cacheRead.color, bucketColor('cacheRead'))
  assert.equal(by.output.color, bucketColor('output'))
  assert.ok(Math.abs(r.parts.reduce((n, p) => n + p.value, 0) - 0.5) < 1e-9)
  const withResidual = roundPartSlices([{ bucket: 'input', costCny: 0.2 }], 0.31)
  const other = withResidual.parts.find((p) => p.key === 'other')
  assert.ok(other, 'rounding / missing step details are absorbed into one residual slice')
  assert.ok(Math.abs(other.value - 0.11) < 1e-9)
  assert.ok(Math.abs(withResidual.parts.reduce((n, p) => n + p.value, 0) - 0.31) < 1e-9)
  for (const text of ["data-round-pie': '1'", 'roundPie: true', 'roundPartSlices(rawParts, total)', 'stepChartSlices', 'fmtRoundMoney', 'fmtCxMoney']) {
    assert.ok(clientSrc.includes(text), 'client missing ' + text)
  }
})

test('0.10.1 sidebar top donut: current single step only (call + cost); bottom cumulative bucket donut stays; totals formatting', async () => {
  const fs = await import('node:fs')
  const vm = await import('node:vm')
  const path = await import('node:path')
  const here = path.dirname(fileURLToPath(import.meta.url))
  const clientSrc = fs.readFileSync(path.join(here, '..', 'client.js'), 'utf8')
  const ReactStub = { createElement() { return null }, useEffect() {}, useState(v) { return [v, () => {}] }, useRef(v) { return { current: v } } }
  const sandbox = { window: { __ModuleLoader__: { load(d) { sandbox.__def = d } }, addEventListener() {}, dispatchEvent() {} }, console, setTimeout, clearTimeout }
  vm.runInNewContext(clientSrc, sandbox)
  const plugin = sandbox.__def.factory((id) => (id === 'react' ? ReactStub : {}))
  const { stepChartSlices, currentStepChart, stepColor, fmtRoundMoney, fmtCxMoney } = plugin.__test
  const steps = [
    { turn: 17, step: 17, kind: 'model', tools: ['read'], label: '读取文件', costCny: 0.02, calls: 1 },
    { turn: 17, step: 16, kind: 'model', tools: ['read'], label: '读取文件', costCny: 0.03, calls: 1 },
    { turn: 17, step: 15, kind: 'model', tools: ['pwsh'], label: 'PowerShell 执行', costCny: 0.05, calls: 1 },
  ]
  const slices = stepChartSlices(steps)
  assert.equal(slices.length, 3, 'two same-type read steps stay two separate slices')
  assert.deepEqual(slices.map((s) => s.step), [17, 16, 15], 'newest executed step first')
  assert.deepEqual(slices.map((s) => s.value), [0.02, 0.03, 0.05])
  assert.equal(new Set(slices.map((s) => s.color)).size, 3)
  assert.equal(slices[0].color, stepColor(steps[0]))
  assert.ok(slices[0].label.includes('第 17 步') && slices[0].label.includes('读取文件'))
  const grown = stepChartSlices([{ turn: 17, step: 18, kind: 'model', tools: ['cua'], label: '电脑操作', costCny: 0.01, calls: 1 }, ...steps])
  assert.equal(grown.find((s) => s.step === 17).color, slices[0].color, 'a step keeps its color when later steps are appended')
  assert.equal(stepChartSlices([{ turn: 17, step: 18, kind: 'model', tools: [], label: '模型回复', costCny: 0 }]).length, 0, 'zero-cost steps are not charted')
  const top = currentStepChart(steps)
  assert.equal(top.stepNo, 17, 'the top donut uses the newest billed step only')
  assert.equal(top.current.step, 17)
  assert.equal(top.slices.length, 1, 'the top donut is a single step, never a multi-step series')
  assert.equal(top.slices[0].step, 17)
  assert.equal(top.slices[0].value, 0.02)
  assert.equal(top.total, 0.02)
  assert.ok(top.label.includes('读取文件'))
  assert.equal(top.slices[0].color, stepColor(steps[0]))
  const advanced = currentStepChart([{ turn: 17, step: 18, kind: 'model', tools: ['cua'], label: '电脑操作', costCny: 0.01, calls: 1 }, ...steps])
  assert.equal(advanced.stepNo, 18, 'when step 18 is reached the top donut shows step 18')
  assert.deepEqual(Array.from(advanced.slices, (s) => s.step), [18])
  assert.equal(advanced.total, 0.01)
  const emptyTop = currentStepChart([])
  assert.equal(emptyTop.slices.length, 0)
  assert.equal(emptyTop.total, 0)
  assert.equal(fmtRoundMoney(0.006027), '¥0.006')
  assert.equal(fmtRoundMoney(0.004204), '¥0.0042')
  assert.equal(fmtRoundMoney(0.2049), '¥0.2049')
  assert.equal(fmtCxMoney(0.004204), '¥0.004204')
  assert.equal(fmtCxMoney(0.000904674), '¥0.000905')
  for (const text of ['currentStepChart(steps)', '只统计当前最近已计费的单步', '累计本轮第 1 至第', 'roundPartSlices(rawParts, total)']) {
    assert.ok(clientSrc.includes(text), 'client missing ' + text)
  }
  assert.ok(!clientSrc.includes('每个已计费步骤一片'), 'the old multi-step top-donut hint must be gone')
  assert.ok(!clientSrc.includes('按「不同调用」汇总本轮费用'), 'old call-type aggregate hint is gone')
})

test('0.10 package rename: unscoped dsh-cost-radar in package/bundle/client/locale with both legacy profile dependencies canonicalized', async () => {
  const fs = await import('node:fs')
  const path = await import('node:path')
  const here = path.dirname(fileURLToPath(import.meta.url))
  const pkg = JSON.parse(fs.readFileSync(path.join(here, '..', 'package.json'), 'utf8'))
  assert.equal(pkg.name, 'dsh-cost-radar')
  assert.equal(pkg.version, '0.13.1')
  assert.ok(pkg.homepage.includes('github.com/Scales-L/dsh-cost-radar'))
  assert.ok(pkg.repository.url.includes('github.com/Scales-L/dsh-cost-radar.git'))
  const patch = fs.readFileSync(path.join(here, '..', 'cordis.patch.yml'), 'utf8')
  assert.ok(patch.includes('- id: dsh-cost-guard'))
  assert.ok(patch.includes("name: 'dsh-cost-radar'"))
  const clientSrc = fs.readFileSync(path.join(here, '..', 'client.js'), 'utf8')
  assert.ok(clientSrc.includes("id: 'dsh-cost-radar'"))
  assert.ok(clientSrc.includes("window.dispatchEvent(new Event('dsh-cost-guard:ready'))"), 'bridge protocol event id stays compatible')
  assert.ok(clientSrc.includes('DSH Cost Radar · 实时费用、费用瀑布与自动优化'))
  assert.ok(!clientSrc.includes('DSH Cost Guard'))
  const zh = fs.readFileSync(path.join(here, '..', 'locale', 'zh.json'), 'utf8')
  const en = fs.readFileSync(path.join(here, '..', 'locale', 'en.json'), 'utf8')
  assert.ok(zh.includes('"title":"DSH Cost Radar"'))
  assert.ok(en.includes('"title":"DSH Cost Radar"'))

  const legacy = await buildReport({ sessionId: 'session-a', nowMs, deps: { ledger, bridgeState, projections, profileDeps: { 'dsh-cost-guard': '1' } } })
  const legacyBy = Object.fromEntries(legacy.pluginAudit.items.map((p) => [p.name, p]))
  assert.ok(legacyBy['dsh-cost-radar'], 'legacy unscoped dependency maps to the new self entry')
  assert.ok(!legacyBy['dsh-cost-guard'], 'legacy self entry is not duplicated')
  assert.equal(legacyBy['dsh-cost-radar'].status, 'quantified')
  assert.equal(legacy.pluginAudit.items.length, 1)

  const scopedLegacy = await buildReport({ sessionId: 'session-a', nowMs, deps: { ledger, bridgeState, projections, profileDeps: { '@scales-l/dsh-cost-guard': '1' } } })
  assert.equal(scopedLegacy.pluginAudit.items.length, 1)
  assert.equal(scopedLegacy.pluginAudit.items[0].name, 'dsh-cost-radar')
  assert.equal(scopedLegacy.pluginAudit.items[0].label, 'DSH Cost Radar')

  const both = await buildReport({ sessionId: 'session-a', nowMs, deps: { ledger, bridgeState, projections, profileDeps: { 'dsh-cost-guard': '1', '@scales-l/dsh-cost-guard': '1', 'dsh-cost-radar': '1' } } })
  assert.equal(both.pluginAudit.items.length, 1, 'new + both legacy dependencies are counted once')
  assert.equal(both.pluginAudit.items[0].name, 'dsh-cost-radar')
})

test('0.10 self cost engine: peak/off-peak pricing, seeded-session filter, bundled price fallback and cache', async () => {
  const fs = await import('node:fs/promises')
  const os = await import('node:os')
  const path = await import('node:path')
  const builtin = defaultPricing()
  assert.equal(builtin.currency, 'CNY')
  assert.ok(builtin.exchangeRate > 1)
  assert.ok(Object.keys(builtin.prices?.models || {}).length > 0, 'bundled price snapshot must contain models')
  const cfg = {
    currency: 'CNY', symbol: '¥', exchangeRate: 7, peakEnabled: true, peakEffectiveAt: '2020-01-01T00:00:00Z',
    peakWindows: [{ start: 1, end: 4 }], peakHolidays: [],
    prices: { models: { m: { cacheHit: 0.1, cacheMiss: 1, output: 2, cacheWrite: 1, offPeak: { cacheHit: 0.1, cacheMiss: 1, output: 2 }, peak: { cacheHit: 0.2, cacheMiss: 2, output: 4 } } } },
  }
  const usage = { inputTokens: 1000000, outputTokens: 1000000, cacheReadTokens: 1000000 }
  const off = quoteUsage(cfg, 'p', 'm', usage, Date.UTC(2026, 8, 3, 5))
  const peak = quoteUsage(cfg, 'p', 'm', usage, Date.UTC(2026, 8, 3, 2))
  assert.ok(Math.abs(off.costUsd - 3.1) < 1e-9, 'off-peak: 0.1 + 1 + 2 USD')
  assert.ok(Math.abs(peak.costUsd - 6.2) < 1e-9, 'peak doubles input/output/cache prices')
  const legacy = quoteUsage(cfg, 'p', 'm', usage, Date.UTC(2026, 0, 1, 2))
  assert.ok(Math.abs(legacy.costUsd - 3.1) < 1e-9, 'before the peak/off-peak era the base rates apply')
  assert.deepEqual(off.rows.map((r) => r.bucket), ['cacheRead', 'input', 'output'])
  assert.ok(off.priced && peak.priced)

  const events = [
    { type: 'session', id: 'abc', createdAt: 2000, time: 2000, isSeeded: true },
    { type: 'assistant/message', time: 1000, data: { turn: 1, step: 1, message: { source: { provider: 'p', model: 'm' } }, usage } },
    { type: 'assistant/message', time: 3000, data: { turn: 2, step: 1, message: { source: { provider: 'p', model: 'm' } }, usage } },
  ].map((e) => JSON.stringify(e)).join('\n')
  const seeded = parseSessionEvents(events, { sessionId: 'folder-alias' })
  assert.equal(seeded.id, 'session-abc', 'session id keeps the session- prefix')
  assert.equal(seeded.steps.length, 1, 'copied history before createdAt is excluded from a seeded session')
  assert.equal(seeded.steps[0].turn, 2)
  const plain = parseSessionEvents(events.replace('"isSeeded":true', '"isSeeded":false'), { sessionId: 'folder-alias' })
  assert.equal(plain.steps.length, 2, 'normal sessions keep every assistant call')

  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'guard-self-price-'))
  const fallback = await loadSelfPricing(tmp, {})
  assert.equal(fallback.exchangeRate, builtin.exchangeRate, 'without cost-meter or custom pricing the bundled snapshot is used')
  assert.deepEqual(fallback.prices.models, builtin.prices.models)
  await fs.mkdir(path.join(tmp, 'storages', 'dsh-cost-guard'), { recursive: true })
  const custom = { currency: 'CNY', symbol: '¥', exchangeRate: 7.25, peakEnabled: false, prices: { models: { x: { cacheHit: 0.01, cacheMiss: 0.02, output: 0.03 } } } }
  await fs.writeFile(path.join(tmp, 'storages', 'dsh-cost-guard', 'pricing.json'), JSON.stringify(custom))
  const cache = {}
  const loaded = await loadSelfPricing(tmp, cache)
  assert.equal(loaded.exchangeRate, 7.25)
  assert.ok(loaded.prices.models.x, 'custom pricing file takes precedence')
  assert.equal(await loadSelfPricing(tmp, cache), loaded, 'unchanged pricing file is cached')
  await fs.rm(tmp, { recursive: true, force: true })
})

test('0.10.2 public copy: formal product wording, bridge integration named, internal mechanism wording absent', async () => {
  const fs = await import('node:fs')
  const path = await import('node:path')
  const here = path.dirname(fileURLToPath(import.meta.url))
  const root = path.join(here, '..')
  const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8')
  const pkg = JSON.parse(read('package.json'))
  const docs = {
    'README.md': read('README.md'),
    'package.json': pkg.description,
    'locale/zh.json': read('locale/zh.json'),
    'locale/en.json': read('locale/en.json'),
    'client.js': read('client.js'),
    'cordis.patch.yml': read('cordis.patch.yml'),
  }
  for (const [name, text] of Object.entries(docs)) {
    for (const term of ['cost-meter', '提示词', '注入', '审查']) {
      assert.ok(!text.includes(term), `${name} must not mention ${term}`)
    }
  }
  assert.ok(docs['README.md'].includes('dsh-codexserver-cost-bridge'))
  assert.ok(pkg.description.includes('dsh-codexserver-cost-bridge'))
  assert.ok(docs['README.md'].includes('0.10.2'))
})

test('self pricing: CNY and USD tables use the local currency basis and exchange rate without double conversion', () => {
  const at = Date.UTC(2027, 0, 1, 12, 0, 0)
  const usage = { inputTokens: 1_000_000, outputTokens: 1_000_000, cacheReadTokens: 1_000_000, cacheWriteTokens: 1_000_000, reasoningTokens: 0 }
  const deepseekOff = { cacheHit: 0.02, cacheMiss: 1, cacheWrite: 1, output: 4 }
  const cnyPrices = { currency: 'CNY', models: { 'DeepSeek V4.1 Flash': { ...deepseekOff, offPeak: { ...deepseekOff }, peak: { cacheHit: 0.04, cacheMiss: 2, cacheWrite: 2, output: 8 } } } }
  const usdPrices = { currency: 'USD', models: { 'deepseek-v4.1-flash': { cacheHit: 0.02, cacheMiss: 1, cacheWrite: 1, output: 4 } } }
  const cnyCfg = { currency: 'CNY', exchangeRate: 6.8, peakEnabled: false, prices: cnyPrices }
  const usdCfg = { currency: 'USD', exchangeRate: 6.8, peakEnabled: false, prices: usdPrices }
  const qCny = quoteUsage(cnyCfg, 'deepseek-account', 'DeepSeek V4.1 Flash', usage, at)
  assert.ok(qCny.priced)
  assert.ok(Math.abs(qCny.costUsd - 6.02 / 6.8) < 1e-9, `CNY table must not be multiplied by FX: ${qCny.costUsd}`)
  const qUsd = quoteUsage(usdCfg, 'deepseek-account', 'DeepSeek V4.1 Flash', usage, at)
  assert.ok(Math.abs(qUsd.costUsd - 6.02) < 1e-9)
  const uCny = unitPrices(cnyCfg, '', 'deepseek-v4.1-flash', at)
  assert.ok(Math.abs(uCny.input - 1) < 1e-9 && Math.abs(uCny.cacheRead - 0.02) < 1e-9 && Math.abs(uCny.output - 4) < 1e-9)
  const uUsd = unitPrices(usdCfg, '', 'deepseek-v4.1-flash', at)
  assert.ok(Math.abs(uUsd.input - 6.8) < 1e-9 && Math.abs(uUsd.output - 27.2) < 1e-9)
  // A CNY table may carry a regional `cny` block; flat USD entries stay USD.
  const regional = unitPrices({ currency: 'CNY', exchangeRate: 7, peakEnabled: false, prices: { currency: 'CNY', models: {
    m: { cacheHit: 9, cacheMiss: 9, output: 9, cny: { cacheHit: 0.1, cacheMiss: 1, output: 2 } },
    flat: { cacheHit: 0.1, cacheMiss: 1, output: 2, billingMode: 'flat' },
  } } }, '', 'm', at)
  assert.ok(Math.abs(regional.input - 1) < 1e-9 && Math.abs(regional.output - 2) < 1e-9)
  const flat = unitPrices({ currency: 'CNY', exchangeRate: 7, peakEnabled: false, prices: { currency: 'CNY', models: { flat: { cacheHit: 0.1, cacheMiss: 1, output: 2, billingMode: 'flat' } } } }, '', 'flat', at)
  assert.ok(Math.abs(flat.input - 7) < 1e-9)
  // The screenshot case: 2529 input + 10624 cache reads + 36 output at ¥1 / ¥0.02 / ¥4 per million.
  const shot = quoteUsage(cnyCfg, 'deepseek-account', 'DeepSeek V4.1 Flash', { inputTokens: 2529, cacheReadTokens: 10624, cacheWriteTokens: 0, outputTokens: 36 }, at)
  const shotCny = shot.costUsd * 6.8
  const shotExpected = (2529 * 1 + 10624 * 0.02 + 36 * 4) / 1_000_000
  assert.ok(Math.abs(shotCny - shotExpected) < 1e-12, `screenshot quote should be ≈¥0.0029, got ${shotCny}`)
})

test('peak phase: weekends, UTC+8 holidays, UTC-weekdays schedule and peak unit prices', () => {
  const cfg = { peakEnabled: true, peakEffectiveAt: '2020-01-01T00:00:00Z', currency: 'CNY', exchangeRate: 7,
    prices: { currency: 'CNY', models: { m: { cacheHit: 0.02, cacheMiss: 1, output: 4, offPeak: { cacheHit: 0.02, cacheMiss: 1, output: 4 }, peak: { cacheHit: 0.04, cacheMiss: 2, output: 8 } } } } }
  assert.equal(isPeakAt(cfg, Date.UTC(2027, 0, 1, 1, 30)), true, 'Friday 09:30 Beijing is peak')
  assert.equal(isPeakAt(cfg, Date.UTC(2027, 0, 2, 1, 30)), false, 'Saturday is off-peak by default')
  assert.equal(isPeakAt({ ...cfg, peakHolidays: ['2027-01-01'] }, Date.UTC(2026, 11, 31, 17, 30)), false, 'DeepSeek schedule uses the Beijing date for holidays')
  assert.equal(isPeakAt({ ...cfg, peakSchedule: 'utc-weekdays', peakHolidays: [] }, Date.UTC(2026, 11, 31, 1, 30)), true)
  assert.equal(isPeakAt({ ...cfg, peakSchedule: 'utc-weekdays', peakHolidays: ['2026-12-31'] }, Date.UTC(2026, 11, 31, 1, 30)), false)
  assert.equal(isPeakAt({ ...cfg, peakEnabled: false }, Date.UTC(2027, 0, 1, 1, 30)), false)
  const peakQuote = quoteUsage(cfg, '', 'm', { inputTokens: 1_000_000, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 0 }, Date.UTC(2027, 0, 1, 1, 30))
  assert.ok(Math.abs(peakQuote.costUsd * 7 - 2) < 1e-9, 'peak cache-miss price is ¥2/M')
  const offQuote = quoteUsage(cfg, '', 'm', { inputTokens: 1_000_000, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 0 }, Date.UTC(2027, 0, 2, 1, 30))
  assert.ok(Math.abs(offQuote.costUsd * 7 - 1) < 1e-9, 'weekend uses the off-peak price')
})

test('price parity: multipliers, long-context tier, base-vs-offPeak and CNY deepseek-peak tables', () => {
  const usage = { inputTokens: 1_000_000, cacheReadTokens: 1_000_000, cacheWriteTokens: 0, outputTokens: 1_000_000 }
  const peakAt = Date.UTC(2026, 8, 3, 2)
  const multiplied = {
    currency: 'USD', exchangeRate: 7, peakEnabled: true, peakEffectiveAt: '2020-01-01T00:00:00Z',
    peakWindows: [{ start: 1, end: 4 }], peakHolidays: [],
    prices: { models: { m: { cacheHit: 1, cacheMiss: 2, output: 4, offPeak: { cacheHit: 1, cacheMiss: 2, output: 4 }, peak: { cacheHit: 2, cacheMiss: 4, output: 8 }, multiplier: 2 } } },
  }
  const qMult = quoteUsage(multiplied, '', 'm', usage, peakAt)
  // Peak tier (2/4/8) × multiplier 2 → cacheRead 4 + input 8 + output 16.
  assert.ok(Math.abs(qMult.costUsd - 28) < 1e-9, `multiplier must scale each billed bucket, got ${qMult.costUsd}`)
  const sep = structuredClone(multiplied)
  sep.prices.models.m = { ...sep.prices.models.m, separateMultipliers: true, multipliers: { 'peak.output': 3, 'peak.cacheMiss': 1, 'peak.cacheHit': 1 } }
  const qSep = quoteUsage(sep, '', 'm', usage, peakAt)
  assert.ok(Math.abs(qSep.costUsd - (2 + 4 + 24)) < 1e-9, 'separate multipliers apply per tier field')
  // Long-context threshold uses input + cacheRead + cacheWrite, like the host.
  const longCtx = {
    currency: 'USD', exchangeRate: 7, peakEnabled: false,
    prices: { models: { m: { cacheHit: 1, cacheMiss: 10, output: 20, longContext: { aboveInputTokens: 1000, cacheHit: 0.5, cacheMiss: 5, output: 10 } } } },
  }
  const qLong = quoteUsage(longCtx, '', 'm', { inputTokens: 600, cacheReadTokens: 600, cacheWriteTokens: 0, outputTokens: 1000 }, Date.now())
  assert.ok(Math.abs(qLong.costUsd - (600 * 0.5 + 600 * 5 + 1000 * 10) / 1_000_000) < 1e-12)
  // With peak pricing disabled or not yet effective the base tier applies; offPeak is not selected.
  const gated = {
    currency: 'USD', exchangeRate: 7, peakEffectiveAt: '2030-01-01T00:00:00Z',
    peakWindows: [{ start: 1, end: 4 }], peakHolidays: [],
    prices: { models: { m: { cacheHit: 0.1, cacheMiss: 1, output: 2, offPeak: { cacheHit: 0.2, cacheMiss: 2, output: 4 } } } },
  }
  assert.ok(Math.abs(quoteUsage({ ...gated, peakEnabled: false }, '', 'm', usage, peakAt).costUsd - 3.1) < 1e-9)
  assert.ok(Math.abs(quoteUsage({ ...gated, peakEnabled: true }, '', 'm', usage, peakAt).costUsd - 3.1) < 1e-9)
  // A CNY table entry using deepseek-peak billing is denominated in CNY even without a cny block.
  const cnyDeep = { currency: 'CNY', exchangeRate: 7, peakEnabled: false, prices: { currency: 'CNY', models: { m: { cacheHit: 0.1, cacheMiss: 1, output: 2, billingMode: 'deepseek-peak' } } } }
  assert.ok(Math.abs(quoteUsage(cnyDeep, '', 'm', usage, Date.now()).costUsd - 3.1 / 7) < 1e-9)
})

test('machine-local plugin accounting: absent compression/batch plugins yield no savings; unit prices follow the local price table', async () => {
  const at = new Date(2027, 0, 1, 12, 0, 0).getTime()
  const day = localDayKey(at)
  const localLedger = {
    config: { currency: 'CNY', symbol: '¥', exchangeRate: 7, peakEnabled: false, prices: { currency: 'CNY', models: { 'DeepSeek V4.1 Flash': {
      cacheHit: 0.02, cacheMiss: 1, cacheWrite: 1, output: 8,
      offPeak: { cacheHit: 0.02, cacheMiss: 1, cacheWrite: 1, output: 8 },
      peak: { cacheHit: 0.02, cacheMiss: 1, cacheWrite: 1, output: 8 },
    } } } },
    days: { [day]: { date: day, costCny: 10, calls: 10, attempts: {}, sessions: [
      { id: 'session-local', title: '本机算费测试', costCny: 10, calls: 10, input: 1_000_000, output: 1_000_000, cacheRead: 5_000_000, cacheWrite: 0, reasoning: 0, byProviderModel: { 'deepseek-account:DeepSeek V4.1 Flash': { costCny: 10 } } },
    ] } },
  }
  const proj = new Map([['session-local', { sessionId: 'session-local', contextUsed: 1_000_000, contextRaw: 2_000_000, contextWindow: 4_000_000, turns: 1, turnSteps: [10], steps: 10, multiToolSteps: 0, avoidedSteps: 2 }]])
  const base = { ledger: localLedger, bridgeState: { version: 2, sessions: {} }, projections: proj }
  const bare = await buildReport({ sessionId: 'session-local', nowMs: at, deps: { ...base, profileDeps: {} } })
  assert.equal(bare.sessionItems.length, 0, 'no installed compression/batch plugins → no plugin savings')
  assert.equal(bare.dayItems.filter((i) => i.key !== 'self').length, 0, 'only the always-zero self-cost row may remain')
  assert.ok(!bare.pluginAudit.items.some((i) => i.name === 'billion-context' || i.name === 'dsh-batch-tool-calls'), 'absent plugins must not appear as installed')
  assert.ok(!bare.plugins.some((p) => /billion-context|dsh-batch-tool-calls|dsh-codexserver-cost-bridge/.test(p.owner || '')), 'absent plugins are not listed as saving plugins')
  const opts = Object.fromEntries(bare.opportunities.map((i) => [i.key, i]))
  assert.ok(Math.abs(opts.output.savedCny - 2) < 1e-9, 'output price ¥8/M from this machine, not a fixed reference price')
  assert.ok(Math.abs(opts.context.savedCny - 1.5) < 1e-9, 'context opportunity uses this machine cache-read price and call count')
  const full = await buildReport({ sessionId: 'session-local', nowMs: at, deps: { ...base, profileDeps: { 'billion-context': '1', 'dsh-batch-tool-calls': '1', 'dsh-codexserver-cost-bridge': '1' } } })
  const si = Object.fromEntries(full.sessionItems.map((i) => [i.key, i]))
  assert.ok(si.compress && Math.abs(si.compress.savedCny - 0.2) < 1e-9, 'compression saving uses installed flag, local cache price and call count')
  assert.ok(si.batch && Math.abs(si.batch.savedCny - 2) < 1e-9, 'batch saving only when dsh-batch-tool-calls is installed')
  assert.ok(full.plugins.some((p) => String(p.owner).includes('dsh-codexserver-cost-bridge')))
})

test('machine-local CNY price file drives the whole report without cost-meter or optional compression plugins', async () => {
  const { mkdtemp, mkdir, writeFile, rm } = await import('node:fs/promises')
  const os = await import('node:os')
  const path = await import('node:path')
  const dir = await mkdtemp(path.join(os.tmpdir(), 'radar-cny-'))
  try {
    const at = Date.UTC(2027, 0, 1, 5, 0, 0) // 13:00 Asia/Shanghai, DeepSeek off-peak window
    const home = path.join(dir, '.dsh')
    const sessionId = 'session-cnyhome'
    const ws = path.join(home, 'sessions', 'ws', sessionId)
    await mkdir(ws, { recursive: true })
    await mkdir(path.join(home, 'storages', 'dsh-cost-guard'), { recursive: true })
    await writeFile(path.join(home, 'storages', 'dsh-cost-guard', 'pricing.json'), JSON.stringify({
      currency: 'CNY', symbol: '¥', exchangeRate: 6.9, peakEnabled: true, peakEffectiveAt: '2020-01-01T00:00:00Z',
      peakWindows: [{ start: 1, end: 4 }, { start: 6, end: 10 }], peakHolidays: [],
      prices: { currency: 'CNY', models: { 'deepseek-v4.1-flash': {
        billingMode: 'deepseek-peak', cacheHit: 0.02, cacheMiss: 1, cacheWrite: 1, output: 4,
        offPeak: { cacheHit: 0.02, cacheMiss: 1, cacheWrite: 1, output: 4 },
        peak: { cacheHit: 0.04, cacheMiss: 2, cacheWrite: 2, output: 8 },
      } } },
    }))
    await writeFile(path.join(ws, 'session.v4.jsonl'), [
      JSON.stringify({ type: 'session', id: sessionId, time: at - 1000, createdAt: at - 1000 }),
      JSON.stringify({ type: 'assistant/message', time: at, data: { turn: 1, step: 1,
        message: { source: { provider: 'deepseek-account', model: 'deepseek-v4.1-flash' } },
        usage: { inputTokens: 1_000_000, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 1_000_000 } } }),
    ].join('\n') + '\n')
    const deps = { profileDeps: {}, bridgeState: { version: 2, sessions: {} }, projections: new Map() }
    const r = await buildReport({ sessionId, dshHome: home, nowMs: at + 2000, deps })
    assert.ok(r.live && r.live.available && r.live.turn.hasData, 'report uses the self-calculated trajectory')
    assert.ok(Math.abs(r.live.session.costCny - 5) < 1e-9, `CNY table is not multiplied by the exchange rate twice, got ${r.live.session.costCny}`)
    assert.ok(Math.abs(r.live.turn.costCny - 5) < 1e-9, 'current round total is also CNY once')
    assert.ok(Math.abs(r.today.totalCny - 5) < 1e-9, `today total is CNY once, got ${JSON.stringify(r.today)}`)
    const opts = Object.fromEntries(r.opportunities.map((i) => [i.key, i]))
    assert.ok(Math.abs(opts.output.savedCny - 1) < 1e-9, 'output opportunity follows local ¥4/M output price')
    assert.ok(!r.opportunities.some((i) => i.key === 'compression' || i.key === 'batch'), 'uninstalled compression/batch plugins produce no opportunity rows')
    assert.ok(!r.sessionItems.some((i) => i.key === 'compress' || i.key === 'batch'), 'no fabricated session savings')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('balance: account wallets first, cost-meter fallback, currency conversion and graceful degradation', async () => {
  const at = Date.UTC(2027, 0, 1, 5, 0, 0)
  const acct = parseAccountBalance({ status: 'ready', value: [{ currency: 'CNY', balance: 3.5 }], bonusWallets: [{ currency: 'CNY', balance: 1.2 }, { currency: 'USD', balance: 9 }] }, at)
  assert.equal(acct.available, true)
  assert.equal(acct.currency, 'CNY')
  assert.ok(Math.abs(acct.amount - 4.7) < 1e-9)
  assert.equal(acct.source, 'deepseek-account')
  const usd = convertBalanceToCny({ ...acct, currency: 'USD', amount: 2 }, 7)
  assert.equal(usd.amountCny, 14)
  assert.equal(usd.converted, true)
  assert.equal(parseMeterBalance({ status: 'ok', totalBalance: 8.8, currency: 'CNY' }).amount, 8.8)

  const t = { now: at }
  let accountCalls = 0
  const reader = createBalanceReader({
    now: () => t.now,
    getAccount: () => ({ getBalance: async () => { accountCalls += 1; return { status: 'ready', value: [{ currency: 'CNY', balance: 5 }] } } }),
    getCostMeter: () => ({ getState: async () => ({ balance: { status: 'ok', totalBalance: 1 } }) }),
  })
  assert.equal((await reader.get()).amount, 5)
  t.now += 30000
  assert.equal((await reader.get()).amount, 5, 'successful lookup is cached')
  assert.equal(accountCalls, 1)

  const fallback = createBalanceReader({
    now: () => at,
    getAccount: () => ({ getBalance: async () => ({ status: 'error', message: 'no login' }) }),
    getCostMeter: () => ({ getState: async () => ({ balance: { status: 'ok', totalBalance: 2.5, currency: 'CNY' } }) }),
  })
  assert.equal((await fallback.get()).amount, 2.5)
  const none = createBalanceReader({
    now: () => at,
    getAccount: () => { throw new Error('no service') },
    getCostMeter: () => null,
  })
  const missing = await none.get()
  assert.equal(missing.available, false)
  assert.equal(convertBalanceToCny(missing, 7).amountCny, null)
})

test('burn rate: current turn is running-only, session/day active averages stay visible while idle', () => {
  const now = 10_000_000
  const m = 60000
  const live = {
    turnOpen: true, lastTurn: 2,
    turn: { number: 2, costCny: 1.2, startedAtMs: now - 10 * m, stepList: [] },
    session: { costCny: 3, firstAtMs: now - 30 * m },
  }
  const active = [
    { sessionId: 'session-x', turn: 1, startMs: now - 30 * m, endMs: now - 20 * m, open: false },
    { sessionId: 'session-x', turn: 2, startMs: now - 10 * m, endMs: null, open: true, lastAtMs: now - 5 * m },
    // An older session that crashed while a turn was still marked open must
    // stop at its last logged event instead of counting up to "now".
    { sessionId: 'session-old', turn: 1, startMs: now - 100 * m, endMs: null, open: true, lastAtMs: now - 90 * m },
    // Overlapping interval from another session is counted once in today's union.
    { sessionId: 'session-y', turn: 1, startMs: now - 12 * m, endMs: now - 5 * m, open: false },
  ]
  const burn = buildBurnRates({
    nowMs: now, sessionId: 'session-x', live, active,
    turnTotalCny: 1.2, sessionTotalCny: 3, todayTotalCny: 4.4, dayStartMs: now - 2 * 60 * m,
  })
  assert.equal(burn.running, true)
  assert.equal(burn.turnActiveMs, 10 * m)
  assert.equal(burn.turnHasActivity, true)
  assert.equal(burn.turnCostCny, 1.2)
  assert.ok(Math.abs(burn.turnCnyPerMin - 0.12) < 1e-9)
  assert.equal(burn.sessionActiveMs, 20 * m, 'two 10-minute turns; stale open intervals are not live')
  assert.ok(Math.abs(burn.sessionCnyPerMin - 0.15) < 1e-9)
  assert.equal(burn.todayActiveMs, 32 * m, '10 + 10 + 10 + union overlap 2 = 32 minutes')
  assert.ok(Math.abs(burn.todayCnyPerMin - 4.4 / 32) < 1e-9)
  // Same-session overlapping intervals are merged as a union too.
  assert.equal(mergeActiveMs([
    { sessionId: 'session-x', turn: 1, startMs: now - 10 * m, endMs: now - 4 * m },
    { sessionId: 'session-x', turn: 2, startMs: now - 6 * m, endMs: now - 2 * m },
  ], { nowMs: now, sessionId: 'session-x', onlySession: true }), 8 * m)
  const idle = buildBurnRates({ nowMs: now, sessionId: 'session-x', live: { ...live, turnOpen: false }, active, turnTotalCny: 1.2, sessionTotalCny: 3, todayTotalCny: 4.4, dayStartMs: now - 2 * 60 * m })
  assert.equal(idle.running, false)
  assert.equal(idle.turnCnyPerMin, 0, 'the idle current turn has no live rate')
  assert.equal(idle.turnActiveMs, 5 * m, 'the idle turn keeps its recorded active span for the duration column')
  assert.equal(idle.turnHasActivity, true)
  assert.equal(idle.turnCostCny, 1.2, 'the idle turn keeps its spend for the spend column')
  assert.equal(idle.sessionHasActivity, true, 'session active average remains visible while the current turn is idle')
  assert.equal(idle.sessionActiveMs, 15 * m, 'finished turn 10m + unclosed turn stops at its last logged event 5m')
  assert.ok(Math.abs(idle.sessionCnyPerMin - 3 / 15) < 1e-9)
  assert.equal(idle.todayHasActivity, true, 'today active average remains visible while the current turn is idle')
  assert.equal(idle.todayActiveMs, 27 * m, 'old 10m + finished 10m + union of overlapping recent 7m; no idle gap in the denominator')
  assert.ok(Math.abs(idle.todayCnyPerMin - 4.4 / 27) < 1e-9)

  // A truly unused session has no active average for either column.
  const blank = buildBurnRates({
    nowMs: now, sessionId: 'session-none', live: { turnOpen: false, lastTurn: 1, turn: { number: 1 }, session: {} },
    active: [], sessionTotalCny: 0, todayTotalCny: 0, dayStartMs: now - 2 * 60 * m,
  })
  assert.equal(blank.running, false)
  assert.equal(blank.turnHasActivity, false)
  assert.equal(blank.sessionHasActivity, false)
  assert.equal(blank.todayHasActivity, false)
  assert.deepEqual([blank.turnCnyPerMin, blank.sessionCnyPerMin, blank.todayCnyPerMin], [0, 0, 0])

  // Without interval logs, the idle fallback uses the recorded first..last activity span, not "now".
  const spanOnly = buildBurnRates({
    nowMs: now, sessionId: 'session-z',
    live: { turnOpen: false, lastTurn: 1, turn: {}, session: { firstAtMs: now - 12 * m, lastAtMs: now - 7 * m, costCny: 0.5 } },
    active: [], sessionTotalCny: 0.5, todayTotalCny: 1.5, dayStartMs: now - 2 * 60 * m,
  })
  assert.equal(spanOnly.sessionActiveMs, 5 * m)
  assert.equal(spanOnly.turnHasActivity, false)
  assert.equal(spanOnly.turnActiveMs, 0)
  assert.ok(Math.abs(spanOnly.sessionCnyPerMin - 0.1) < 1e-9)
  assert.equal(spanOnly.todayActiveMs, 5 * m)
  assert.ok(Math.abs(spanOnly.todayCnyPerMin - 0.3) < 1e-9)

  // A session that only ran yesterday has no active minutes today.
  const yesterday = buildBurnRates({
    nowMs: now, sessionId: 'session-old', live: { turnOpen: false, lastTurn: 1, turn: {}, session: { firstAtMs: now - 100 * m, lastAtMs: now - 90 * m, costCny: 1 } },
    active: [{ sessionId: 'session-old', turn: 1, startMs: now - 100 * m, endMs: now - 90 * m }],
    sessionTotalCny: 1, todayTotalCny: 0, dayStartMs: now - 60 * m,
  })
  assert.equal(yesterday.sessionHasActivity, true)
  assert.equal(yesterday.sessionActiveMs, 10 * m)
  assert.equal(yesterday.todayActiveMs, 0)
  assert.equal(yesterday.todayHasActivity, false)
  assert.equal(yesterday.todayCnyPerMin, 0)
})

test('burn rate: an unclosed turn/start event makes the live report running without cost-meter', async () => {
  const { mkdtemp, mkdir, writeFile, rm } = await import('node:fs/promises')
  const os = await import('node:os')
  const path = await import('node:path')
  const dir = await mkdtemp(path.join(os.tmpdir(), 'radar-burn-'))
  try {
    const at = Date.UTC(2027, 0, 1, 5, 0, 0)
    const home = path.join(dir, '.dsh')
    const sessionId = 'session-burnhome'
    const ws = path.join(home, 'sessions', 'ws', sessionId)
    await mkdir(ws, { recursive: true })
    await mkdir(path.join(home, 'storages', 'dsh-cost-guard'), { recursive: true })
    await writeFile(path.join(home, 'storages', 'dsh-cost-guard', 'pricing.json'), JSON.stringify({
      currency: 'CNY', symbol: '¥', exchangeRate: 6.9, peakEnabled: false,
      prices: { currency: 'CNY', models: { 'deepseek-v4.1-flash': { currency: 'CNY', cacheHit: 0.02, cacheMiss: 1, cacheWrite: 1, output: 4 } } },
    }))
    await writeFile(path.join(ws, 'session.v4.jsonl'), [
      JSON.stringify({ type: 'session', id: sessionId, time: at - 2000, createdAt: at - 2000 }),
      JSON.stringify({ type: 'turn/start', time: at, data: { turn: 1 } }),
      JSON.stringify({ type: 'user/message', time: at + 1000, data: { turn: 1, text: 'test' } }),
      JSON.stringify({ type: 'assistant/message', time: at + 2000, data: { turn: 1, step: 1,
        message: { source: { provider: 'deepseek-account', model: 'deepseek-v4.1-flash' } },
        usage: { inputTokens: 1_000_000, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 1_000_000 } } }),
    ].join('\n') + '\n')
    const deps = { profileDeps: {}, bridgeState: { version: 2, sessions: {} }, projections: new Map() }
    const r = await buildReport({ sessionId, dshHome: home, nowMs: at + 60000, deps })
    assert.equal(r.live.turnOpen, true, 'open turn/start is enough to mark the turn running')
    assert.equal(r.live.lastTurn, 1)
    assert.equal(r.live.turn.startedAtMs, at)
    assert.equal(r.burn.running, true)
    assert.ok(Math.abs(r.burn.turnActiveMs - 60000) < 1e-9)
    assert.ok(Math.abs(r.live.turn.costCny - 5) < 1e-9)
    assert.ok(Math.abs(r.burn.turnCnyPerMin - 5) < 1e-9, '¥5 over one running minute')
    assert.ok(Math.abs(r.burn.sessionCnyPerMin - 5) < 1e-9)
  assert.ok(Math.abs(r.burn.todayCnyPerMin - 5) < 1e-9)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('0.13.1 balance card shows active minutes and spend under each rate column', async () => {
  const fs = await import('node:fs')
  const path = await import('node:path')
  const here = path.dirname(fileURLToPath(import.meta.url))
  const src = fs.readFileSync(path.join(here, '..', 'client.js'), 'utf8')
  for (const needle of [
    'burn.turnActiveMs', 'burn.sessionActiveMs', 'burn.todayActiveMs',
    'burn.turnCostCny', 'burn.sessionCostCny', 'burn.todayCostCny',
    "['本轮', burn.turnCnyPerMin, running,", '本轮空闲时仅隐藏实时速率',
    '`运行 ${hasActivity ? fmtMinutes(ms) : \'—\'}`',
    '`花费 ${hasActivity || Number(costVal) > 0 ? fmtSpend(costVal) : \'—\'}`',
  ]) assert.ok(src.includes(needle), `balance card source keeps: ${needle}`)
})

for (const [name, fn] of tests) {
  await fn()
  passed += 1
  console.log('ok - ' + name)
}
console.log(`\n${passed} tests passed`)
