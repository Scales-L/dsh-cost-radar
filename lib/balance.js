/**
 * Optional balance reader for the sidebar header.
 *
 * The host account service is preferred; when it is absent (older DSH or a
 * profile without an account login) an installed cost-meter service is used
 * as a fallback. Both services are optional and every failure degrades to an
 * "unavailable" value so a report never fails because of a balance lookup.
 */

const num = (value) => {
  const n = Number(value)
  return Number.isFinite(n) ? n : null
}

const upper = (value) => String(value || 'CNY').toUpperCase()

function pickCurrency(wallets) {
  const usable = wallets.filter((w) => w && num(w.balance) !== null)
  const positive = usable.filter((w) => Number(w.balance) > 0)
  const chosen = positive.find((w) => upper(w.currency) === 'CNY') || positive[0]
    || usable.find((w) => upper(w.currency) === 'CNY') || usable[0]
  return chosen ? upper(chosen.currency) : ''
}

/** Parse the DSH account service response (recharge + bonus wallets). */
export function parseAccountBalance(result, nowMs = Date.now()) {
  if (!result || typeof result !== 'object' || result.status !== 'ready') return null
  const normal = Array.isArray(result.value) ? result.value : []
  const bonus = Array.isArray(result.bonusWallets) ? result.bonusWallets : []
  const wallets = [...normal, ...bonus].filter((w) => w && num(w.balance) !== null)
  if (!wallets.length) return null
  const currency = pickCurrency(wallets)
  if (!currency) return null
  const amount = wallets
    .filter((w) => upper(w.currency) === currency)
    .reduce((sum, w) => sum + Number(w.balance), 0)
  return { available: true, currency, amount: Number(amount.toFixed(6)), source: 'deepseek-account', atMs: nowMs }
}

/** Parse cost-meter's state.balance snapshot. */
export function parseMeterBalance(balance, nowMs = Date.now()) {
  if (!balance || typeof balance !== 'object' || balance.status !== 'ok') return null
  const amount = num(balance.totalBalance ?? balance.total_balance)
  if (amount === null) return null
  return {
    available: true, currency: upper(balance.currency || 'CNY'), amount: Number(amount.toFixed(6)),
    source: 'cost-meter', atMs: num(balance.fetchedAt) || nowMs,
  }
}

/** Convert a balance to the display currency (CNY) used by the sidebar. */
export function convertBalanceToCny(balance, rate = 1) {
  if (!balance || !balance.available) return { available: false, amountCny: null, reason: balance?.reason || 'unavailable', atMs: balance?.atMs || 0 }
  const fx = num(rate) > 0 ? num(rate) : 1
  const amount = num(balance.amount)
  let amountCny = null
  if (amount !== null && balance.currency === 'CNY') amountCny = amount
  else if (amount !== null && balance.currency === 'USD') amountCny = Number((amount * fx).toFixed(6))
  return {
    available: true, currency: balance.currency || 'CNY', amount,
    amountCny, nativeCurrency: balance.currency || 'CNY',
    converted: balance.currency !== 'CNY' && amountCny !== null,
    source: balance.source || '', atMs: balance.atMs || 0,
  }
}

function withTimeout(factory, ms) {
  if (typeof factory !== 'function') return Promise.resolve({ __error: true })
  let timer
  const timeout = new Promise((resolve) => {
    timer = setTimeout(() => resolve({ __timeout: true }), ms)
    timer.unref?.()
  })
  const call = Promise.resolve().then(factory).catch((error) => ({ __error: true, error }))
  return Promise.race([call, timeout]).finally(() => clearTimeout(timer))
}

/**
 * Cached balance reader. Successful lookups stay for `ttlMs`, failures for
 * `failTtlMs`; concurrent callers share the same in-flight lookup.
 */
export function createBalanceReader({
  getAccount, getCostMeter, ttlMs = 60000, failTtlMs = 15000, timeoutMs = 6000,
  now = () => Date.now(), logger,
} = {}) {
  let cache = null
  let inflight = null

  async function query() {
    const at = now()
    const account = (() => { try { return getAccount?.() || null } catch { return null } })()
    if (account && typeof account.getBalance === 'function') {
      const result = await withTimeout(() => account.getBalance({
        version: String(process.env.DSH_CLIENT_VERSION || process.env.DSH_VERSION || '') || 'unknown',
        locale: String(process.env.DSH_LOCALE || '') || 'zh_CN',
        timezoneOffsetSeconds: -new Date().getTimezoneOffset() * 60,
      }), timeoutMs)
      if (!result?.__timeout && !result?.__error) {
        const balance = parseAccountBalance(result, at)
        if (balance) return balance
      }
    }
    const meter = (() => { try { return getCostMeter?.() || null } catch { return null } })()
    if (meter && typeof meter.getState === 'function') {
      const state = await withTimeout(() => meter.getState(), timeoutMs)
      if (!state?.__timeout && !state?.__error) {
        const balance = parseMeterBalance(state?.balance, at)
        if (balance) return balance
      }
    }
    return { available: false, reason: 'unavailable', atMs: at }
  }

  async function get({ force = false } = {}) {
    const at = now()
    if (!force && cache) {
      const ttl = cache.value?.available ? ttlMs : failTtlMs
      if (at - cache.at <= ttl) return cache.value
    }
    if (!inflight) {
      inflight = query().then((value) => {
        cache = { at: now(), value }
        return value
      }).catch((error) => {
        logger?.warn?.(`[dsh-cost-radar] balance query failed: ${error?.message || error}`)
        return { available: false, reason: 'unavailable', atMs: now() }
      }).finally(() => { inflight = null })
    }
    return inflight
  }

  return { get, invalidate: () => { cache = null }, _query: query }
}
