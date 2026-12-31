/**
 * dsh-cost-guard — auto optimizer record book.
 *
 * The host side (index.js) runs safe, deterministic optimizations while the
 * plugin is loaded:
 *   - prune oversized tool results in the live session via DSH's own
 *     toolResultPruner.pruneSession (reversible shadow replacements), and
 *   - when context pressure crosses the configured threshold after a turn,
 *     ask DSH's compaction service to compact the session (best effort; the
 *     active preset may refuse, which is recorded, never thrown).
 *
 * This module only keeps an in-memory ring of what happened so the report and
 * the UI can show it. No files are written here.
 */

export function estimateTokens(chars) {
  const n = Number(chars) || 0
  return Math.max(0, Math.round(n / 4))
}

export function createAutoBook() {
  return {
    startedAt: Date.now(),
    actions: [],
    bySession: {},
    totals: {
      pruneRuns: 0,
      charsRemoved: 0,
      tokensSaved: 0,
      prunedBlocks: 0,
      compactAttempts: 0,
      compactOk: 0,
      guardBlocks: 0,
      guardSavedCny: 0,
    },
    diag: null,
    lastError: '',
  }
}

function emptySession() {
  return { pruneRuns: 0, charsRemoved: 0, tokensSaved: 0, prunedBlocks: 0, compactAttempts: 0, compactOk: 0, guardBlocks: 0, guardSavedCny: 0, lastAt: 0 }
}

export function recordAuto(book, entry = {}) {
  if (!book || typeof book !== 'object') return null
  if (!book.actions) book.actions = []
  const kind = String(entry.kind || 'other')
  const ok = entry.ok !== false
  const charsRemoved = Math.max(0, Number(entry.charsRemoved) || 0)
  // Rough estimate when the caller only reports characters (4 chars ≈ 1 token).
  const tokensSaved = Math.max(0, Number(entry.tokensSaved) || (charsRemoved > 0 ? Math.round(charsRemoved / 4) : 0))
  const prunedBlocks = Math.max(0, Number(entry.prunedBlocks) || 0)
  const avoidedCny = Math.max(0, Number(entry.avoidedCny) || 0)
  const a = {
    at: Number(entry.at) || Date.now(),
    sessionId: String(entry.sessionId || ''),
    kind,
    ok,
    label: String(entry.label || ''),
    detail: String(entry.detail || ''),
    charsRemoved,
    tokensSaved,
    prunedBlocks,
    avoidedCny,
  }
  book.actions.push(a)
  if (book.actions.length > 80) book.actions.splice(0, book.actions.length - 80)
  const sid = a.sessionId
  if (sid) {
    const s = book.bySession[sid] || (book.bySession[sid] = emptySession())
    s.lastAt = a.at
    if (kind === 'prune' && ok && charsRemoved > 0) {
      s.pruneRuns += 1
      s.charsRemoved += charsRemoved
      s.tokensSaved += tokensSaved
      s.prunedBlocks += prunedBlocks
      if (book.totals) {
        book.totals.pruneRuns += 1
        book.totals.charsRemoved += charsRemoved
        book.totals.tokensSaved += tokensSaved
        book.totals.prunedBlocks += prunedBlocks
      }
    }
    if (kind === 'compact') {
      s.compactAttempts += 1
      if (ok) s.compactOk += 1
      if (book.totals) {
        book.totals.compactAttempts += 1
        if (ok) book.totals.compactOk += 1
      }
    }
    if (kind === 'guard' && ok) {
      s.guardBlocks += 1
      s.guardSavedCny += avoidedCny
      if (book.totals) {
        book.totals.guardBlocks += 1
        book.totals.guardSavedCny += avoidedCny
      }
    }
  }
  return a
}

export function summarizeAuto(book, { sessionId = '', enabled = true, thresholds = {}, diag = null } = {}) {
  const b = book || createAutoBook()
  const session = (b.bySession && sessionId && b.bySession[sessionId]) || emptySession()
  const actions = (b.actions || []).slice(-14).reverse().map((a) => ({ ...a }))
  const relevant = sessionId ? (b.actions || []).filter((a) => a.sessionId === sessionId) : []
  return {
    enabled: !!enabled,
    startedAt: b.startedAt || Date.now(),
    thresholds: {
      compactPct: Number(thresholds.compactPct) || 0.85,
      pruneEveryMs: Number(thresholds.pruneEveryMs) || 30000,
      compactCooldownMs: Number(thresholds.compactCooldownMs) || 600000,
    },
    totals: { ...(b.totals || {}) },
    session: { ...session },
    actions,
    sessionActions: relevant.slice(-6).reverse().map((a) => ({ ...a })),
    diag: b.diag || diag || null,
    lastError: b.lastError || '',
  }
}
