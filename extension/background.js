/* global MegaErrors, chrome, MegaProxy, MegaPlatform, MEGA_TARGET, MegaSubscriptions, MegaDiagnosticLog, importScripts */
if (typeof importScripts === 'function') {
  importScripts(
    'target.js',
    'errors.js',
    'platform.js',
    'config-validator.js',
    'core.js',
    'subscription-catalog.js',
    'subscriptions.js',
    'diagnostic-log.js'
  )
}

const api = globalThis.browser || chrome
const platform = MegaPlatform.create(MEGA_TARGET, api)
const M = MegaProxy
const diagnosticLog = typeof indexedDB === 'undefined' ? null : new MegaDiagnosticLog()
let state = { ...M.defaults(), theme: platform.defaultTheme }
const attempts = new Set()
const authDialogs = new Map()
const tabUrls = new Map()
const tabOverrides = new Map()
const forcedTabs = new Set()
const serviceHistoryUrls = new Set()
function rememberServiceURL(url) {
  if (!/^https?:/.test(url)) {
    return
  }
  // ponytail: keep at most 256 pending history entries; persist them if worker restarts prove relevant.
  if (serviceHistoryUrls.size >= 256) {
    serviceHistoryUrls.delete(serviceHistoryUrls.values().next().value)
  }
  serviceHistoryUrls.add(url)
}
async function clearServiceHistory(item) {
  if (!serviceHistoryUrls.delete(item.url)) {
    return
  }
  try {
    if (await api.permissions.contains({ permissions: ['history'] })) {
      await api.history.deleteUrl({ url: item.url })
    }
  } catch (error) {
    diagnosticLog?.write('history_cleanup_failed', MegaErrors.details(error, 'history'))
  }
}
function registerServiceHistory() {
  if (api.history?.onVisited) {
    api.history.onVisited.removeListener(clearServiceHistory)
    api.history.onVisited.addListener(clearServiceHistory)
  }
}
registerServiceHistory()
api.permissions?.onAdded?.addListener(registerServiceHistory)
let connectionCheck = null
let statistics
let statisticsGeneration = 0
const networkLog = new Map()
const NETWORK_TABS = 50
const NETWORK_ROWS = 200
let knockTabs = []
let lastKnockProfile
let routingMigration = false
let knockRefresh = { pending: null, profileId: null, tabs: [] }
const EARLY_KNOCK_REQUEST_LIMIT = 256
const earlyKnockRequests = new Map()
let collectEarlyKnockRequests = platform.id === 'chromium'
const ready = Promise.all([
  api.storage.local.get(['state', 'syncOptions']).then(data => {
    routingMigration =
      Boolean(data.state?.browserRouting?.assignments?.length) ||
      ['profiles', 'failover'].includes(data.state?.browserRouting?.strategy) ||
      data.state?.connectionMode === 'failover' ||
      Object.hasOwn(data.state || {}, 'failoverMode')
    syncOptions = { ...syncOptions, ...data.syncOptions }
    state = {
      ...M.defaults(),
      ...data.state,
      theme: platform.themePreference(data.state?.theme),
      ...(data.state?.connectionMode === 'failover' ? { connectionMode: 'proxy' } : {}),
      browserRouting: M.routing(data.state?.browserRouting),
      profiles: (data.state?.profiles || []).map(p => M.profile(p))
    }
    if (state.masqueEnabled !== true && M.active(state)?.type === 'masque') {
      state.activeId = null
      state.connectionMode = 'system'
    }
    delete state.failoverMode
    delete state.failoverProfileIds
  }),
  api.storage.session
    ?.get([
      'connectionCheck',
      'knockRefresh',
      'knockTabs',
      'assignedKnockLease',
      'transientProxyLease',
      'tabOverrides'
    ])
    .then(data => {
      knockTabs = data.knockTabs || []
      connectionCheck = data.connectionCheck || null
      recoverTransientProxy = data.assignedKnockLease === true || data.transientProxyLease === true
      knockRefresh = platform.restoreKnockRefresh(data, knockRefresh)
      if (data.knockRefresh) {
        collectEarlyKnockRequests = false
      }
      return data
    })
]).then(async ([, session]) => {
  const saved = session?.tabOverrides
  if (platform.supportsTabRouting && saved?.routing === JSON.stringify(state.browserRouting)) {
    const open = new Set((await api.tabs.query({})).map(tab => tab.id))
    for (const [tabId, enabled] of saved.entries) {
      if (open.has(tabId) && typeof enabled === 'boolean') {
        tabOverrides.set(tabId, enabled)
      }
    }
  }
})
let queue = Promise.resolve()
let networkController = new AbortController()
let pendingConnectionChanges = 0
let recoverTransientProxy = false
let startupError
let startupErrorDetails
function recordStartupError(error, operation = 'startup') {
  startupError = error.message
  startupErrorDetails = MegaErrors.details(error, operation)
  diagnosticLog?.write('startup_failed', startupErrorDetails)
}
function operationFailure(error, operation) {
  const errorDetails = MegaErrors.details(error, operation)
  diagnosticLog?.write('operation_failed', errorDetails)
  return { ok: false, error: error.message, errorDetails }
}
let downloadRouting
let syncOptions = { enabled: true, includePasswords: true }
let syncError
let syncErrorDetails
let syncRevision
const menuCatalogs = new Map()

async function apply(next) {
  next.theme = platform.themePreference(next.theme)
  await platform.apply(next)
}

function connectionSettings(value) {
  const profile = M.active(value)
  if (!profile) {
    return null
  }
  const routing = value.browserRouting
  return JSON.stringify({
    profile: Object.fromEntries(
      [
        'id',
        'type',
        'host',
        'port',
        'username',
        'password',
        'knockHost',
        'bypass',
        'masqueTemplate'
      ].map(key => [key, profile[key]])
    ),
    bypassLocalNetworks: value.bypassLocalNetworks,
    routing: routing.enabled
      ? {
          mode: routing.mode,
          patterns: M.routingPatterns(value, routing.mode === 'tabs' ? 'sites' : 'domains')
        }
      : null
  })
}

function markConnectionUpdate(next, previous) {
  if (M.active(previous) && connectionSettings(previous) !== connectionSettings(next)) {
    next.connectionUpdate = {
      message:
        platform.id === 'chromium' ? 'connectionUpdatedChromium' : 'connectionUpdatedFirefox',
      updatedAt: Math.max(Date.now(), (previous.connectionUpdate?.updatedAt || 0) + 1)
    }
  }
}

async function notifyConnectionUpdate(previous) {
  if (
    !state.connectionUpdate ||
    state.connectionUpdate.updatedAt === previous.connectionUpdate?.updatedAt
  ) {
    return
  }
  try {
    connectionCheck = null
    await storeConnectionCheck()
    await refreshBadges()
    if (api.notifications && (await api.permissions.contains({ permissions: ['notifications'] }))) {
      await api.notifications.create('connection-update', {
        type: 'basic',
        iconUrl: api.runtime.getURL('icons/icon.png'),
        title: api.i18n.getMessage('connectionUpdateTitle'),
        message: api.i18n.getMessage(state.connectionUpdate.message)
      })
    }
  } catch (error) {
    diagnosticLog?.write(
      'connection_notification_failed',
      MegaErrors.details(error, 'notification')
    )
  }
}

async function knock() {
  const p = M.active(state)
  if (!p?.knockHost) {
    throw new Error('errorKnockMissing')
  }

  if (!platform.needsKnock(p, true)) {
    throw new Error('errorKnockDisabled')
  }

  if (M.bypassed(p.knockHost, p, state)) {
    throw new Error('errorKnockBypass')
  }

  const active = !M.hasCredentials(p)
  const existing = knockTabs.find(tab => tab.profileId === p.id && tab.host === p.knockHost)
  const existingTab = existing && (await api.tabs.get(existing.tabId).catch(() => null))
  const existingURL = existingTab?.pendingUrl || existingTab?.url || ''
  if (
    existingTab &&
    (existingURL === 'about:blank' ||
      (/^https?:/.test(existingURL) && M.host(new URL(existingURL).hostname) === p.knockHost))
  ) {
    if (active) {
      await api.tabs.update(existingTab.id, { active: true })
    }
    lastKnockProfile = JSON.stringify(p)
    return { ok: true, message: 'knockOpened' }
  }
  if (existing) {
    knockTabs = knockTabs.filter(tab => tab !== existing)
  }

  await platform.prepareKnock(p, knockRefresh, refreshEligible, storeKnockRefresh)
  // Completion events are queued behind this operation, so the tab ID is stored before success is handled.
  // A browser tab allows interactive proxy authentication; extension fetch does not.
  const tab = await api.tabs.create({
    url: 'about:blank',
    active
  })
  await platform.openedKnock(tab, knockRefresh, storeKnockRefresh)
  knockTabs.push({
    tabId: tab.id,
    profileId: p.id,
    host: p.knockHost,
    received: false,
    loaded: false
  })
  lastKnockProfile = JSON.stringify(p)
  await api.storage.session?.set({ knockTabs })
  try {
    const url = `https://${p.knockHost.includes(':') ? `[${p.knockHost}]` : p.knockHost}/?r=${Math.random()}`
    rememberServiceURL(url)
    await api.tabs.update(tab.id, { url })
  } catch (error) {
    await updateKnockTab(tab.id, { failed: true })
    throw error
  }

  return { ok: true, message: 'knockOpened' }
}

async function updateKnockTab(
  tabId,
  { failed = false, closed = false, statusCode, url, loaded = false, loading = false } = {}
) {
  await ready
  const pending = knockTabs.find(tab => tab.tabId === tabId)
  if (!pending) {
    return
  }
  if (failed) {
    const tab = await api.tabs.get(tabId).catch(() => null)
    closed = !tab
    url = tab?.pendingUrl || tab?.url || url
  }
  if (closed || (url && /^https?:/.test(url) && M.host(new URL(url).hostname) !== pending.host)) {
    knockTabs = knockTabs.filter(tab => tab !== pending)
    await api.storage.session?.set({ knockTabs })
    return
  }
  if (loading || failed || (statusCode !== undefined && (statusCode < 200 || statusCode >= 400))) {
    // Keep failed knock tabs tracked so a successful retry can still close them.
    pending.received = false
    pending.loaded = false
    await api.storage.session?.set({ knockTabs })
    return
  }
  if (statusCode !== undefined) {
    pending.received = true
  }
  if (loaded && url && /^https?:/.test(url) && M.host(new URL(url).hostname) === pending.host) {
    pending.loaded = true
  }
  await api.storage.session?.set({ knockTabs })
  if (pending.received && pending.loaded) {
    const tab = await api.tabs.get(tabId).catch(() => null)
    knockTabs = knockTabs.filter(tab => tab !== pending)
    await api.storage.session?.set({ knockTabs })
    if (
      tab &&
      /^https?:/.test(tab.url || '') &&
      M.host(new URL(tab.url).hostname) === pending.host
    ) {
      await api.tabs.remove(tabId).catch(() => {})
    }
  }
}

async function retryKnock(details) {
  const pending = knockTabs.find(tab => tab.tabId === details.tabId)
  if (
    details.error !== 'net::ERR_NETWORK_CHANGED' ||
    !pending ||
    pending.retried ||
    M.active(state)?.id !== pending.profileId
  ) {
    return false
  }
  const tab = await api.tabs.get(details.tabId).catch(() => null)
  const url = tab?.pendingUrl || tab?.url
  if (
    !tab ||
    !/^https?:/.test(details.url || '') ||
    M.host(new URL(details.url).hostname) !== pending.host ||
    (url !== 'about:blank' &&
      url !== 'chrome-error://chromewebdata/' &&
      (!/^https?:/.test(url || '') || M.host(new URL(url).hostname) !== pending.host))
  ) {
    return false
  }
  // Proxy settings can interrupt the first navigation while Chromium applies them.
  pending.retried = true
  pending.received = false
  pending.loaded = false
  await api.storage.session?.set({ knockTabs })
  try {
    if (url === 'about:blank') {
      await api.tabs.update(details.tabId, { url: details.url })
    } else {
      await api.tabs.reload(details.tabId, { bypassCache: true })
    }
    diagnosticLog?.write('knock_retried', MegaErrors.details(new Error(details.error), 'knock'))
    return true
  } catch (error) {
    diagnosticLog?.write('knock_retry_failed', MegaErrors.details(error, 'knock'))
    return false
  }
}

function refreshEligible(tab, p = M.active(state)) {
  const url = tab.pendingUrl || tab.url
  return Boolean(
    state.knockRefreshEnabled !== false &&
    p &&
    !tab.discarded &&
    /^https?:\/\//.test(url || '') &&
    M.host(new URL(url).hostname) !== p.knockHost &&
    M.routed(url, state) &&
    M.routeProfile(url, state)?.id === p.id
  )
}

async function storeKnockRefresh() {
  await api.storage.session?.set({ knockRefresh })
}

async function markKnockRefresh(details, proxyError = false) {
  await ready
  if (platform.id !== 'chromium' || state.knockRefreshEnabled === false || details.tabId < 0) {
    return
  }
  const p = M.active(state)
  if (!p?.knockHost || (!proxyError && !knockRefresh.startupTabs?.includes(details.tabId))) {
    return
  }
  if ((await requestProfile(details))?.id !== p.id) {
    return
  }
  const tab = await api.tabs.get(details.tabId).catch(() => null)
  if (!tab || !refreshEligible(tab, p)) {
    return
  }
  const marked = { id: tab.id, url: tab.pendingUrl || tab.url, profileId: p.id }
  knockRefresh.candidates ||= []
  if (
    knockRefresh.candidates.some(
      item => item.id === marked.id && item.url === marked.url && item.profileId === p.id
    )
  ) {
    return
  }
  knockRefresh.candidates = knockRefresh.candidates.filter(item => item.id !== tab.id)
  knockRefresh.candidates.push(marked)
  if (knockRefresh.pending?.profileId === p.id) {
    knockRefresh.pending.tabs = knockRefresh.pending.tabs.filter(item => item.id !== tab.id)
    knockRefresh.pending.tabs.push(marked)
  }
  await storeKnockRefresh()
}

async function finishKnockRefresh(details, failed = false) {
  await ready
  const pending = knockRefresh.pending
  if (!pending || details.tabId !== pending.tabId || details.type !== 'main_frame') {
    return
  }
  if (failed || details.statusCode < 200 || details.statusCode >= 400) {
    return
  }

  const p = M.active(state)
  knockRefresh.pending = null
  if (
    details.statusCode >= 200 &&
    details.statusCode < 400 &&
    p?.id === pending.profileId &&
    M.host(new URL(details.url).hostname) === pending.host
  ) {
    knockRefresh.profileId = p.id
    knockRefresh.tabs = pending.tabs.filter(tab => refreshEligible(tab, p))
    knockRefresh.candidates = (knockRefresh.candidates || []).filter(tab => tab.profileId !== p.id)
    delete knockRefresh.startupTabs
    earlyKnockRequests.clear()
    collectEarlyKnockRequests = false
  }

  await storeKnockRefresh()
}

async function refreshActivatedTab(tabId) {
  await ready
  const marked = knockRefresh.tabs.find(tab => tab.id === tabId)
  if (!marked) {
    return
  }

  knockRefresh.tabs = knockRefresh.tabs.filter(tab => tab.id !== tabId)
  await storeKnockRefresh() // Consume before reload to avoid loops or duplicate activation events.
  const tab = await api.tabs.get(tabId).catch(() => null)
  if (
    tab &&
    M.active(state) &&
    M.routeProfile(tab.url, state)?.id === (marked.profileId || knockRefresh.profileId) &&
    tab.url === marked.url &&
    !tab.pendingUrl &&
    tab.status !== 'loading' &&
    refreshEligible(
      tab,
      state.profiles.find(p => p.id === (marked.profileId || knockRefresh.profileId))
    )
  ) {
    await api.tabs.reload(tabId)
  }
}

async function forgetKnockTab(tabId, changedURL) {
  await ready
  let changed = false
  for (const [owner, key] of [
    [knockRefresh, 'tabs'],
    [knockRefresh, 'candidates'],
    [knockRefresh.pending, 'tabs']
  ].filter(([owner]) => owner)) {
    const tabs = (owner[key] || []).filter(
      tab => tab.id !== tabId || (changedURL && tab.url === changedURL)
    )
    if (tabs.length !== (owner[key] || []).length) {
      owner[key] = tabs
      changed = true
    }
  }

  if (!changedURL && knockRefresh.pending?.tabId === tabId) {
    knockRefresh.pending = null
    changed = true
  }

  if (changed) {
    await storeKnockRefresh()
  }
}

function knockProfileChanged(previous, next) {
  return ['id', 'host', 'port', 'type', 'username', 'password', 'knockHost'].some(
    key => M.active(previous)?.[key] !== M.active(next)?.[key]
  )
}

async function startKnock(once = false) {
  const p = M.active(state)
  if (
    !p?.knockHost ||
    !platform.needsKnock(p) ||
    (once && lastKnockProfile === JSON.stringify(p))
  ) {
    return
  }

  await knock()
}

async function storeConnectionCheck() {
  await api.storage.session?.set({ connectionCheck })
}

function testPage(tabId, url, signal) {
  return new Promise((resolve, reject) => {
    let loaded = false
    let received = false
    let httpFailure
    let navigationFailure
    const updated = (id, change, tab) => {
      if (
        id === tabId &&
        change.status === 'complete' &&
        tab.url &&
        new URL(tab.url).hostname === new URL(url).hostname
      ) {
        loaded = true
        if (received) {
          finish(httpFailure)
        }
      }
    }

    const abort = () =>
      finish(
        signal.reason?.message === 'errorOperationCancelled'
          ? signal.reason
          : httpFailure || navigationFailure || new Error('errorCheckTimeout')
      )

    const completed = details => {
      if (details.tabId === tabId && details.type === 'main_frame') {
        navigationFailure = undefined
        if (
          new URL(details.url).hostname !== new URL(url).hostname ||
          details.statusCode < 200 ||
          details.statusCode >= 400
        ) {
          const code =
            new URL(details.url).hostname !== new URL(url).hostname
              ? 'errorCheckRedirect'
              : 'errorCheckHTTP'
          const error = Object.assign(new Error(code), { status: details.statusCode })
          if (code === 'errorCheckHTTP' && details.statusCode >= 500 && details.statusCode <= 599) {
            httpFailure = error
            received = true
            if (loaded) {
              finish(error)
            }
          } else {
            finish(error)
          }
        } else {
          received = true
          if (loaded) {
            finish()
          }
        }
      }
    }

    const failed = details => {
      if (details.tabId === tabId && details.type === 'main_frame') {
        const error = new Error('errorCheckNetwork', { cause: new Error(details.error) })
        if (MegaErrors.isNavigationCancellation(details.error, platform.id)) {
          // Firefox Android can cancel a provisional channel while the replacement document still loads.
          navigationFailure = error
          return
        }
        finish(error)
      }
    }

    function finish(error) {
      api.tabs.onUpdated.removeListener(updated)
      api.webRequest.onCompleted.removeListener(completed)
      api.webRequest.onErrorOccurred.removeListener(failed)
      signal.removeEventListener('abort', abort)
      if (error?.status >= 500 && error.status <= 599 && !loaded) {
        error.responseBody = '[response body unavailable]'
        reject(error)
      } else if (error?.status >= 500 && error.status <= 599) {
        api.scripting
          .executeScript({
            target: { tabId },
            func: () => document.body?.innerText.slice(0, 16384) || ''
          })
          .then(results => {
            error.responseBody =
              MegaErrors.responseText(
                results[0]?.result,
                state.profiles.flatMap(p => [p.username, p.password, p.host, p.knockHost])
              ) || '[empty response body]'
          })
          .catch(() => {
            error.responseBody = '[response body unavailable]'
          })
          .finally(() => reject(error))
      } else if (error) {
        reject(error)
      } else {
        resolve()
      }
    }

    api.tabs.onUpdated.addListener(updated)
    api.webRequest.onCompleted.addListener(completed, { urls: ['<all_urls>'], tabId })
    api.webRequest.onErrorOccurred.addListener(failed, { urls: ['<all_urls>'], tabId })
    signal.addEventListener('abort', abort, { once: true })
    if (signal.aborted) {
      abort()
      return
    }

    rememberServiceURL(url)
    api.tabs.update(tabId, { url }).catch(finish)
  })
}

async function checkConnection() {
  try {
    const result = await runConnectionCheck()
    await storeConnectionCheck()
    return result
  } catch (error) {
    const failure = MegaErrors.proxyFailure(error, M.active(state), 'check')
    connectionCheck = {
      stage: 'failed',
      mode: connectionCheck.mode,
      profileId: connectionCheck.profileId,
      error: MegaErrors.details(failure, 'check').code,
      errorDetails: MegaErrors.details(failure, 'check')
    }
    await storeConnectionCheck()
    throw failure
  }
}

async function runConnectionCheck() {
  const p = M.active(state)
  const mode = p ? 'proxy' : state.connectionMode === 'direct' ? 'direct' : 'system'

  const urls = [
    'https://example.com/',
    'https://ifconfig.me/ip',
    'https://api.ipify.org/',
    'https://icanhazip.com/',
    'https://ifconfig.co/country-iso',
    'https://ipapi.co/country_code/',
    'https://api.country.is/',
    'https://h3.speed.cloudflare.com/cdn-cgi/trace'
  ]
  let tab
  let transient = false
  connectionCheck = { stage: 'https', mode, profileId: p?.id || null }
  try {
    if (p && urls.some(url => M.bypassed(new URL(url).hostname, p, state))) {
      throw new Error('errorCheckBypass')
    }

    const started = Date.now()
    const deadline = AbortSignal.any([networkController.signal, AbortSignal.timeout(45000)])
    deadline.throwIfAborted()
    if (p) {
      downloadRouting = { hosts: urls.map(url => new URL(url).hostname), throughProxy: true }
      transient = true
      await platform.applyTransient({ ...state, downloadRouting })
    }
    await storeConnectionCheck()
    tab = await api.tabs.create({ url: 'about:blank', active: false })
    connectionCheck.tabId = tab.id
    await storeConnectionCheck()
    if (p) {
      forcedTabs.add(tab.id)
    }
    await testPage(tab.id, urls[0], AbortSignal.any([deadline, AbortSignal.timeout(10000)]))
    const latencyMs = Date.now() - started

    async function lookup(endpoints, parse) {
      for (const url of endpoints) {
        try {
          const text = await MegaSubscriptions.download(url, 4096, (url, options) =>
            fetch(url, {
              ...options,
              signal: AbortSignal.any([deadline, AbortSignal.timeout(10000)])
            })
          )
          const value = parse(text.trim())
          if (value) {
            return value
          }
        } catch (error) {
          const details = MegaErrors.details(error, 'check')
          if (details.status >= 500 && details.status <= 599) {
            details.responseBody = MegaErrors.responseText(
              details.responseBody,
              state.profiles.flatMap(p => [p.username, p.password, p.host, p.knockHost])
            )
            diagnosticLog?.write('diagnostic_http_failed', details)
          }
        }

        deadline.throwIfAborted()
      }

      return ''
    }

    connectionCheck.stage = 'ip'
    await storeConnectionCheck()
    function parseIp(text) {
      try {
        const normalized = M.host(text)
        return /^(?:\d{1,3}\.){3}\d{1,3}$/.test(text) || text.includes(':') ? normalized : ''
      } catch {
        return ''
      }
    }
    const trace = await lookup(urls.slice(7), text => {
      const fields = Object.fromEntries(
        text.split(/\r?\n/).map(line => {
          const index = line.indexOf('=')
          return [line.slice(0, index), line.slice(index + 1).trim()]
        })
      )
      return parseIp(fields.ip || '') ? fields : ''
    })
    const exitIp = (trace && parseIp(trace.ip)) || (await lookup(urls.slice(1, 4), parseIp))
    if (!exitIp) {
      throw new Error('errorCheckIP')
    }

    connectionCheck.stage = 'country'
    await storeConnectionCheck()
    function parseCountry(text) {
      if (text.startsWith('{')) {
        text = JSON.parse(text).country
      }

      return /^[a-z]{2}$/i.test(text) ? text.toUpperCase() : ''
    }
    const countryCode =
      parseCountry(trace.loc || '') || (await lookup(urls.slice(4, 7), parseCountry))
    connectionCheck = {
      stage: 'complete',
      mode,
      profileId: p?.id || null,
      exitIp,
      countryCode,
      httpProtocol: /^http\/(?:1\.[01]|2|3)$/.test(trace.http || '') ? trace.http : '',
      tlsVersion: /^TLSv1(?:\.[0-3])?$/.test(trace.tls || '') ? trace.tls : '',
      latencyMs,
      checkedAt: Date.now()
    }
    return { ok: true, connectionCheck }
  } finally {
    if (tab) {
      forcedTabs.delete(tab.id)
      await api.tabs.remove(tab.id).catch(() => {})
    }

    downloadRouting = undefined
    if (transient) {
      await platform.applyTransient(state)
    }
  }
}

async function storeTabOverrides(overrides = tabOverrides) {
  await api.storage.session?.set({
    tabOverrides: { routing: JSON.stringify(state.browserRouting), entries: [...overrides] }
  })
}

async function currentSite(tab) {
  if (!tab) {
    ;[tab] = await api.tabs.query({ active: true, currentWindow: true })
  }

  try {
    const url = new URL(tab?.url)
    if (!['http:', 'https:'].includes(url.protocol)) {
      return null
    }

    return {
      profileId: M.routed(tab.url, state, tab.url, tabOverrides.get(tab.id))
        ? M.routeProfile(tab.url, state, tab.url, tabOverrides.get(tab.id))?.id
        : null,
      tabId: tab.id,
      hostname: M.host(url.hostname),
      proxied: M.routed(tab.url, state, tab.url, tabOverrides.get(tab.id))
    }
  } catch {
    return null
  }
}

function isSubscriptionDownload(details) {
  return platform.isSubscriptionDownload(details, downloadRouting)
}

async function requestProfile(details, navigation = false) {
  const tabUrl = await platform.tabUrl(details, state, tabUrls, navigation)
  const routedState = isSubscriptionDownload(details)
    ? { ...state, downloadRouting }
    : forcedTabs.has(details.tabId) ||
        knockTabs.some(
          tab =>
            tab.tabId === details.tabId &&
            tab.profileId === M.active(state)?.id &&
            tab.host === M.host(new URL(details.url).hostname)
        )
      ? { ...state, browserRouting: { ...state.browserRouting, enabled: false } }
      : state

  return M.routed(details.url, routedState, tabUrl, tabOverrides.get(details.tabId))
    ? M.routeProfile(details.url, routedState, tabUrl, tabOverrides.get(details.tabId))
    : undefined
}

function neededSubscriptions() {
  const config = state.browserRouting
  if (!M.active(state) || !config.enabled || (config.strategy && config.strategy !== 'lists')) {
    return false
  }
  return Boolean(
    config.subscriptions[config.mode === 'tabs' ? 'siteSources' : 'domainSources'].length
  )
}

async function updateSubscriptions(forceCatalog = false, catalogOnly = false) {
  const signal = networkController.signal
  signal.throwIfAborted()
  const fetcher = (url, options) => {
    signal.throwIfAborted()
    return fetch(url, { ...options, signal: AbortSignal.any([signal, options.signal]) })
  }
  const previous = state
  const original = state.browserRouting
  const config = {
    ...original,
    subscriptions: {
      ...original.subscriptions,
      domainSources:
        !catalogOnly && original.mode === 'domains' ? original.subscriptions.domainSources : [],
      siteSources:
        !catalogOnly && original.mode === 'tabs' ? original.subscriptions.siteSources : []
    }
  }
  const settings = config.subscriptions

  if (settings.throughProxy && !M.active(state)) {
    state = {
      ...state,
      subscriptionCache: {
        ...state.subscriptionCache,
        attemptedAt: Date.now(),
        error: 'errorListProxyInactive'
      }
    }
    await api.storage.local.set({ state })
    throw new Error('errorListProxyInactive')
  }

  downloadRouting = {
    hosts: ['api.github.com', 'raw.githubusercontent.com', 'tranco-list.eu'],
    throughProxy: settings.throughProxy
  }
  try {
    await platform.applyTransient({ ...state, downloadRouting })
    const subscriptionCatalog = await MegaSubscriptions.refreshCatalog(
      state.subscriptionCatalog,
      fetcher,
      forceCatalog
    )
    signal.throwIfAborted()
    state = { ...state, subscriptionCatalog }
    if (catalogOnly) {
      await api.storage.local.set({ state })
      return { ok: true, state }
    }
    const cache = await MegaSubscriptions.update(
      config,
      state.subscriptionCache,
      fetcher,
      MegaSubscriptions.catalog(subscriptionCatalog)
    )
    signal.throwIfAborted()
    const next = {
      ...state,
      subscriptionCache: {
        ...cache,
        sourceKey: MegaSubscriptions.sourceKey(original.subscriptions),
        mode: original.mode
      }
    }
    markConnectionUpdate(next, previous)
    await platform.applyTransient(next)
    await api.storage.local.set({ state: next })
    state = next
  } catch (error) {
    signal.throwIfAborted()
    const code = /^errorList/.test(error.message) ? error.message : 'errorListDownload'
    state = {
      ...state,
      subscriptionCache: {
        ...state.subscriptionCache,
        attemptedAt: Date.now(),
        error: code,
        errorDetails: MegaErrors.details(new Error(code, { cause: error }), 'updateSubscriptions')
      }
    }
    await api.storage.local.set({ state })
    throw new Error(code, { cause: error })
  } finally {
    downloadRouting = undefined
    await platform.applyTransient(state)
  }

  await notifyConnectionUpdate(previous)
  return { ok: true, state }
}

async function scheduleSubscriptions() {
  const settings = state.browserRouting.subscriptions
  if (!api.alarms) {
    return
  }

  if (settings.autoUpdate && neededSubscriptions()) {
    // Check hourly; failed updates retry after an hour, successful snapshots last a day.
    if (!api.alarms.get || !(await api.alarms.get('subscriptions'))) {
      await api.alarms.create('subscriptions', { delayInMinutes: 60, periodInMinutes: 60 })
    }
  } else {
    await api.alarms.clear('subscriptions')
  }
}

async function refreshSubscriptions(force = false, panel = false) {
  const settings = state.browserRouting.subscriptions
  const needed = neededSubscriptions()
  if (!panel && (!needed || !settings.autoUpdate)) {
    return
  }
  const cache = state.subscriptionCache
  const changed =
    cache?.sourceKey !== MegaSubscriptions.sourceKey(settings) ||
    cache?.mode !== state.browserRouting.mode
  const due = Date.now() - (cache?.updatedAt || 0) >= 24 * 60 * 60 * 1000
  const retry = Date.now() - (cache?.attemptedAt || 0) >= 60 * 60 * 1000
  const catalog = state.subscriptionCatalog
  const catalogDue =
    Date.now() - (catalog?.updatedAt || 0) >= 24 * 60 * 60 * 1000 &&
    (panel || Date.now() - (catalog?.attemptedAt || 0) >= 60 * 60 * 1000)
  const contentDue = needed && (force || changed || (due && (panel || retry)))
  if (contentDue || catalogDue) {
    await updateSubscriptions(false, !contentDue)
  }
}

async function handle(message) {
  await ready
  if (['authGet', 'authSubmit', 'authCancel'].includes(message.command)) {
    return authCommand(message)
  }
  if (message.command === 'telemetry') {
    return { ok: true, ...(state.statisticsEnabled ? { statistics: { ...statistics } } : {}) }
  }

  if (message.command === 'get') {
    return {
      ok: true,
      ...(state.statisticsEnabled === true ? { statistics: { ...statistics } } : {}),
      state,
      connectionCheck,
      target: platform.id,
      syncOptions,
      syncError,
      syncErrorDetails,
      warning: startupError,
      warningDetails: startupErrorDetails
    }
  }

  if (message.command === 'network') {
    const site = await currentSite()
    const tabId = Number.isInteger(message.tabId) ? message.tabId : site?.tabId
    return {
      ok: true,
      tabId,
      entries: state.statisticsEnabled
        ? (networkLog.get(tabId) || []).map(entry => ({ ...entry }))
        : []
    }
  }

  if (message.command === 'clearNetwork') {
    networkLog.clear()
    return { ok: true }
  }

  if (message.command === 'addFailedDomains') {
    const strategy = M.routingStrategy(state.browserRouting)
    if (!['manual', 'tabs'].includes(strategy)) {
      throw new Error('errorProfileFields', { cause: new Error('errorFailedDomainMode') })
    }
    const rows = networkLog.get(message.tabId) || []
    if (
      !state.statisticsEnabled ||
      !Array.isArray(message.domains) ||
      !message.domains.length ||
      message.domains.length > NETWORK_ROWS ||
      message.domains.some(domain => !rows.some(row => row.failed && row.domain === domain))
    ) {
      throw new Error('errorProfileFields', { cause: new Error('errorFailedDomainSelection') })
    }

    const domains = [...new Set(message.domains.map(M.host))]
    const key = strategy === 'tabs' ? 'sites' : 'domains'
    return handle({
      command: 'routing',
      routing: {
        ...state.browserRouting,
        [key]: [
          ...new Set([
            ...state.browserRouting[key],
            ...domains.map(domain => (domain.includes(':') ? domain : `**.${domain}`))
          ])
        ]
      }
    })
  }

  if (message.command === 'sync') {
    if (
      !api.storage.sync ||
      typeof message.enabled !== 'boolean' ||
      typeof message.includePasswords !== 'boolean'
    ) {
      throw new Error('errorSync')
    }

    const wasEnabled = syncOptions.enabled
    const previous = syncOptions
    syncOptions = { enabled: message.enabled, includePasswords: message.includePasswords }
    try {
      await api.storage.local.set({ syncOptions })
    } catch (error) {
      syncOptions = previous
      throw error
    }

    if (syncOptions.enabled) {
      if (!wasEnabled) {
        await receiveSync()
      }

      await publishSync()
    }

    return { ok: true, state, syncOptions, syncError }
  }

  if (message.command === 'fetchConfig') {
    return {
      ok: true,
      data: await fetchConfig(message.url, message.auth, message.withoutProxy === true)
    }
  }

  if (message.command === 'testRule') {
    let url, tabUrl
    try {
      url = new URL(message.url)
      tabUrl = new URL(message.tabUrl || message.url)
    } catch {
      throw new Error('errorRuleURL')
    }

    if (![url, tabUrl].every(u => ['http:', 'https:'].includes(u.protocol))) {
      throw new Error('errorRuleURL')
    }

    const proxied = M.routed(url.href, state, tabUrl.href)
    const p = proxied && M.routeProfile(url.href, state, tabUrl.href)
    return { ok: true, proxied, profile: p ? { name: p.name || p.host, id: p.id } : null }
  }

  if (message.command === 'updateSubscriptions') {
    return updateSubscriptions(true, !neededSubscriptions())
  }

  if (message.command === 'routingOpened') {
    await refreshSubscriptions(false, true)
    return { ok: true, state }
  }

  if (message.command === 'currentSite') {
    return { ok: true, currentSite: await currentSite() }
  }

  if (message.command === 'toggleTab') {
    if (
      !platform.supportsTabRouting ||
      !state.browserRouting.enabled ||
      state.browserRouting.mode !== 'tabs'
    ) {
      throw new Error('errorSplitUnsupported')
    }

    const site = await currentSite(message.tab)
    if (!site || !M.active(state)) {
      throw new Error('errorCurrentSite')
    }

    await storeTabOverrides(new Map(tabOverrides).set(site.tabId, !site.proxied))
    tabOverrides.set(site.tabId, !site.proxied)
    await api.tabs.reload(site.tabId)
    return { ok: true, currentSite: await currentSite() }
  }

  if (message.command === 'knock') {
    diagnosticLog?.write('knock_started')
    return knock()
  }

  if (message.command === 'check') {
    diagnosticLog?.write('connection_check_started')
    const result = await checkConnection()
    diagnosticLog?.write('connection_check_finished', { code: result.connectionCheck?.error })
    return result
  }

  if (message.command === 'updateConfigSubscription') {
    await refreshConfigSubscription()
    return { ok: true, state, warning: startupError, warningDetails: startupErrorDetails }
  }

  if (message.command === 'export') {
    return { ok: true, config: M.exportConfig(state, message.includePasswords === true) }
  }

  if (message.command === 'previewImport') {
    const result = M.importProfiles(message.data, MEGA_TARGET, state.masqueEnabled === true)
    return {
      ok: true,
      added: result.profiles.filter(p => !state.profiles.some(old => old.id === p.id)).length,
      updated: result.profiles.filter(p => state.profiles.some(old => old.id === p.id)).length,
      skipped: result.skipped,
      skippedMasque: result.skippedMasque,
      unknownFields: result.unknownFields || false,
      unsupportedSplitProxy: result.unsupportedSplitProxy || false,
      unsupportedWebRTC: result.unsupportedWebRTC || false,
      absent:
        result.config && result.profiles.length
          ? state.profiles
              .filter(p => !result.profiles.some(next => next.id === p.id))
              .map(p => ({ id: p.id, name: p.name || p.host }))
          : []
    }
  }

  let next = structuredClone(state)
  if (message.command === 'save') {
    const old = next.profiles.find(p => p.id === message.profile.id)
    const p = M.profile({ ...old, ...message.profile })
    if (p.type === 'masque' && next.masqueEnabled !== true) {
      throw new Error('errorMasqueDisabled')
    }
    const index = next.profiles.findIndex(item => item.id === p.id)
    if (index < 0) {
      if (next.profiles.length >= 1000) {
        throw new Error('errorImport')
      }

      next.profiles.push(p)
    } else {
      next.profiles[index] = p
    }
  } else if (message.command === 'clone') {
    const p = next.profiles.find(p => p.id === message.id)
    if (!p || next.profiles.length >= 1000) {
      throw new Error('errorProfileMissing')
    }

    next.profiles.push({
      ...structuredClone(p),
      id: crypto.randomUUID(),
      name: String(message.name || p.name).slice(0, 256)
    })
  } else if (message.command === 'move') {
    const index = next.profiles.findIndex(p => p.id === message.id)
    const to = message.position ?? index + message.direction
    if (
      index < 0 ||
      !Number.isInteger(to) ||
      (message.position === undefined && ![-1, 1].includes(message.direction)) ||
      to < 0 ||
      to >= next.profiles.length
    ) {
      throw new Error('errorProfileMissing')
    }

    next.profiles.splice(to, 0, next.profiles.splice(index, 1)[0])
  } else if (message.command === 'activate') {
    if (message.id !== null && !next.profiles.some(p => p.id === message.id)) {
      throw new Error('errorProfileMissing')
    }

    next.activeId = message.id
    next.connectionMode = message.id === null ? 'system' : 'proxy'
    const p = M.active(next)
    if (p?.knockHost && platform.needsKnock(p)) {
      if (M.bypassed(p.knockHost, p, next)) {
        throw new Error('errorKnockBypass')
      }
    }
  } else if (message.command === 'connectionMode') {
    if (!['proxy', 'direct', 'system'].includes(message.mode)) {
      throw new Error('errorProfileFields', { cause: new Error('errorConnectionMode') })
    }

    next.connectionMode = message.mode
    if (message.mode === 'proxy') {
      next.activeId ||= next.profiles[0]?.id || null
    }
  } else if (message.command === 'delete') {
    next.profiles = next.profiles.filter(p => p.id !== message.id)
    if (next.activeId === message.id) {
      next.activeId = null
    }
  } else if (message.command === 'configSubscription') {
    if (!next.subscription) {
      throw new Error('errorConfigURL')
    }
    next.subscription =
      message.subscription === null
        ? null
        : M.subscription({
            ...next.subscription,
            ...(message.subscription || {}),
            ...(Object.hasOwn(message, 'enabled') ? { enabled: message.enabled } : {}),
            ...(Object.hasOwn(message, 'intervalMinutes')
              ? { intervalMinutes: message.intervalMinutes }
              : {})
          })
    if (!next.subscription) {
      delete next.configSubscriptionState
    }
  } else if (message.command === 'dismissConnectionUpdate') {
    delete next.connectionUpdate
  } else if (message.command === 'import') {
    const result = M.importProfiles(message.data, MEGA_TARGET, state.masqueEnabled === true)
    if (!result.profiles.length && result.skipped.length && !message.subscriptionUpdate) {
      return {
        ...(await handle({ command: 'get' })),
        skipped: result.skipped,
        warning: result.skippedMasque ? 'masqueImportDisabled' : undefined
      }
    }
    const subscriptionSources = result.config?.subscription
      ? {
          url: result.config.subscription.url,
          fallbackUrls: result.config.subscription.fallbackUrls || []
        }
      : {}
    const subscriptionUpdate = message.subscriptionUpdate
    if (subscriptionUpdate) {
      if (!result.profiles.length) {
        throw new Error('errorImportCompatible')
      }
      const owned = new Set(state.configSubscriptionState?.profileIds || [])
      if (
        result.profiles.some(p => state.profiles.some(old => old.id === p.id) && !owned.has(p.id))
      ) {
        throw new Error('errorConfigOwnership')
      }
      if (
        (result.config?.version || 0) < 7 &&
        !result.profiles.every(p => p.id.startsWith('zero:'))
      ) {
        const explicitIds = new Set(result.profiles.filter(p => p.portable?.id).map(p => p.id))
        const remaining = state.profiles.filter(
          p => state.configSubscriptionState?.profileIds?.includes(p.id) && !explicitIds.has(p.id)
        )
        for (const p of result.profiles) {
          if (p.portable?.id) {
            continue
          }
          const previousId = p.id
          const named = p.name ? remaining.filter(old => old.name === p.name) : []
          const matches =
            named.length === 1
              ? named
              : remaining.filter(
                  old => old.type === p.type && old.host === p.host && old.port === p.port
                )
          if (matches.length === 1) {
            p.id = matches[0].id
            remaining.splice(remaining.indexOf(matches[0]), 1)
          } else if (p.portable) {
            p.id = crypto.randomUUID()
          }
          const passwordIndex = result.missingPasswords.indexOf(previousId)
          if (passwordIndex >= 0) {
            result.missingPasswords[passwordIndex] = p.id
          }
        }
      }
    }
    const removeIds = subscriptionUpdate
      ? (state.configSubscriptionState?.profileIds || []).filter(
          id => state.profiles.some(p => p.id === id) && !result.profiles.some(p => p.id === id)
        )
      : message.removeIds || []
    if (subscriptionUpdate && result.config) {
      result.config.subscription = { ...state.subscription, ...subscriptionSources }
    }
    next = M.mergeImport(next, result, removeIds)
    if (subscriptionUpdate && state.activeId && !next.activeId) {
      next.activeId =
        result.profiles.find(p => p.id === result.config?.activeProfileId)?.id ||
        result.profiles[0]?.id ||
        next.profiles[0]?.id ||
        null
    }
    if (Object.hasOwn(message, 'subscription')) {
      next.subscription =
        message.subscription === null
          ? null
          : M.subscription({ ...message.subscription, ...subscriptionSources })
    }
    if (
      subscriptionUpdate ||
      Object.hasOwn(message, 'subscription') ||
      (result.config && Object.hasOwn(result.config, 'subscription'))
    ) {
      next.configSubscriptionState = {
        profileIds: result.profiles.map(p => p.id),
        lastAttempt: subscriptionUpdate ? Date.now() : 0,
        lastUpdated: Date.now(),
        sourceIndex: message.subscriptionSource,
        skipped: result.skipped,
        skippedMasque: result.skippedMasque,
        unknownFields: result.unknownFields,
        unsupportedSplitProxy: result.unsupportedSplitProxy,
        unsupportedWebRTC: result.unsupportedWebRTC
      }
    }
    message.skippedMasque = result.skippedMasque
    if (!next.subscription) {
      delete next.configSubscriptionState
    }
    message.skipped = result.skipped
    message.unsupportedSplitProxy = result.unsupportedSplitProxy
    message.unsupportedWebRTC = result.unsupportedWebRTC
  } else if (message.command === 'routing') {
    next.browserRouting = M.routing(message.routing)

    platform.validateRouting(next.browserRouting)
  } else if (message.command === 'addCurrentSite') {
    const site = await currentSite(message.tab)
    if (!site) {
      throw new Error('errorCurrentSite')
    }

    const key = next.browserRouting.mode === 'tabs' ? 'sites' : 'domains'
    next.browserRouting = M.routing({
      ...next.browserRouting,
      enabled: true,
      strategy: key === 'sites' ? 'tabs' : 'manual',
      [key]: [
        ...next.browserRouting[key],
        site.hostname.includes(':') ? site.hostname : `**.${site.hostname}`
      ]
    })
    message.reloadTabId = site.tabId
  } else if (message.command === 'excludeCurrentSite') {
    const site = await currentSite(message.tab)
    const p = site && M.active(next)
    if (!p) {
      throw new Error('errorCurrentSite')
    }

    p.bypass = M.profile({ ...p, bypass: [...p.bypass, site.hostname] }).bypass
    message.reloadTabId = site.tabId
  } else if (message.command === 'bypassLocalNetworks') {
    if (typeof message.enabled !== 'boolean') {
      throw new Error('errorProfileFields', { cause: new Error('errorBooleanSetting') })
    }

    next.bypassLocalNetworks = message.enabled
  } else if (message.command === 'masqueEnabled') {
    if (platform.id !== 'firefox' || typeof message.enabled !== 'boolean') {
      throw new Error('errorProfileFields', { cause: new Error('errorBooleanSetting') })
    }
    next.masqueEnabled = message.enabled
    if (!message.enabled && M.active(next)?.type === 'masque') {
      next.activeId = null
      next.connectionMode = 'system'
    }
  } else if (message.command === 'statistics') {
    if (typeof message.enabled !== 'boolean') {
      throw new Error('errorProfileFields', { cause: new Error('errorBooleanSetting') })
    }

    next.statisticsEnabled = message.enabled
  } else if (message.command === 'knockRefresh') {
    if (platform.id !== 'chromium' || typeof message.enabled !== 'boolean') {
      throw new Error('errorProfileFields', { cause: new Error('errorBooleanSetting') })
    }
    next.knockRefreshEnabled = message.enabled
  } else if (message.command === 'webRTC') {
    next.webRTC = M.webRTC(message.value)
  } else if (message.command === 'theme') {
    if (!['system', 'light', 'dark'].includes(message.theme)) {
      throw new Error('errorTheme')
    }

    next.theme = message.theme
  } else if (message.command === 'language') {
    if (!['auto', 'ru', 'en'].includes(message.language)) {
      throw new Error('errorLanguage')
    }

    next.language = message.language
  } else {
    throw new Error('errorCommand')
  }

  // Apply native settings and persist the same state; failures restore the previous state.
  const old = state
  next.theme = platform.themePreference(next.theme)
  state = next // Publish credentials before the first 407 can arrive.
  try {
    if (
      message.command === 'activate' ||
      old.connectionMode !== next.connectionMode ||
      (M.active(next) && JSON.stringify(old.profiles) !== JSON.stringify(next.profiles)) ||
      old.bypassLocalNetworks !== next.bypassLocalNetworks ||
      JSON.stringify(old.browserRouting) !== JSON.stringify(next.browserRouting) ||
      JSON.stringify(M.active(old)) !== JSON.stringify(M.active(next))
    ) {
      await apply(next)
    }

    if (old.webRTC !== next.webRTC) {
      await applyWebRTC(next.webRTC)
    }

    if (['save', 'import', 'routing', 'bypassLocalNetworks'].includes(message.command)) {
      markConnectionUpdate(next, old)
    }
    await api.storage.local.set({ state: next })
    startupError = undefined
    startupErrorDetails = undefined
  } catch (error) {
    state = old
    diagnosticLog?.write('settings_failed', MegaErrors.details(error, message.command))
    await apply(old).catch(() => {})
    if (old.webRTC !== next.webRTC) {
      await applyWebRTC(old.webRTC).catch(() => {})
    }

    throw error
  }

  // A committed change must not be retried if a follow-up browser API fails.
  try {
    if (['save', 'activate', 'delete', 'import', 'connectionMode'].includes(message.command)) {
      reconcileAuthDialogs()
    }
    if (old.statisticsEnabled !== next.statisticsEnabled) {
      configureStatistics()
    }
    if (next.knockRefreshEnabled === false && old.knockRefreshEnabled !== false) {
      knockRefresh = { pending: null, profileId: null, tabs: [], candidates: [] }
      earlyKnockRequests.clear()
      collectEarlyKnockRequests = false
      await storeKnockRefresh()
    }

    if (JSON.stringify(old.browserRouting) !== JSON.stringify(next.browserRouting)) {
      tabOverrides.clear()
      await storeTabOverrides()
    }

    if (message.reloadTabId !== undefined) {
      if (tabOverrides.delete(message.reloadTabId)) {
        await storeTabOverrides()
      }
      await api.tabs.reload(message.reloadTabId).catch(() => {})
    }

    if (
      JSON.stringify(old.browserRouting) !== JSON.stringify(next.browserRouting) ||
      old.connectionMode !== next.connectionMode ||
      old.activeId !== next.activeId
    ) {
      await scheduleSubscriptions().catch(error => recordStartupError(error, message.command))
      const settingsChanged =
        JSON.stringify(old.browserRouting.subscriptions) !==
        JSON.stringify(next.browserRouting.subscriptions)
      queue = queue.then(() => refreshSubscriptions(settingsChanged)).catch(() => {})
    }

    // Authentication must restart when the active proxy or its credentials change.
    const restarted = knockProfileChanged(old, next)
    if (message.command === 'activate' || message.command === 'connectionMode' || restarted) {
      connectionCheck = null
      await storeConnectionCheck().catch(error => recordStartupError(error, message.command))
      await startKnock().catch(error => {
        recordStartupError(error)
      })
    }

    if (
      (message.command === 'import' && !message.subscriptionUpdate) ||
      message.command === 'configSubscription'
    ) {
      await scheduleConfigSubscription().catch(error => recordStartupError(error, message.command))
    }
    await publishSync()
    diagnosticLog?.write('settings_changed', {
      mode: state.connectionMode,
      profile: state.profiles.findIndex(p => p.id === state.activeId)
    })

    await rebuildMenus().catch(error => recordStartupError(error, message.command))
    await refreshBadges().catch(error => recordStartupError(error, message.command))
    await notifyConnectionUpdate(old)
    if (message.command === 'dismissConnectionUpdate') {
      await api.notifications?.clear('connection-update').catch(() => {})
    }
  } catch (error) {
    recordStartupError(error, message.command)
  }

  return {
    ok: true,
    state,
    syncOptions,
    syncError,
    syncErrorDetails,
    connectionCheck,
    target: platform.id,
    skipped: message.skipped,
    unsupportedSplitProxy: message.unsupportedSplitProxy,
    warningDetails:
      message.skippedMasque || message.unsupportedSplitProxy || message.unsupportedWebRTC
        ? undefined
        : startupErrorDetails,
    warning: message.skippedMasque
      ? 'masqueImportDisabled'
      : message.unsupportedSplitProxy
        ? 'splitUnsupportedWarning'
        : message.unsupportedWebRTC
          ? 'errorWebRTCUnsupported'
          : startupError
  }
}

function onMessage(message, sender, respond) {
  if (
    sender.id !== api.runtime.id ||
    (sender.tab && !sender.url?.startsWith(api.runtime.getURL('')))
  ) {
    return false
  }

  if (
    ['authGet', 'authSubmit', 'authCancel'].includes(message.command) &&
    sender.url !== api.runtime.getURL('auth.html') + '?id=' + message.token
  ) {
    return false
  }
  if (
    ['get', 'currentSite', 'network', 'telemetry', 'authGet', 'authSubmit', 'authCancel'].includes(
      message.command
    )
  ) {
    handle(message)
      .then(respond)
      .catch(error => respond(operationFailure(error, message.command)))
  } else {
    const networkChange = ['activate', 'connectionMode', 'configSubscription'].includes(
      message.command
    )
    if (networkChange) {
      pendingConnectionChanges++
      networkController.abort(new Error('errorOperationCancelled'))
    }
    queue = queue
      .then(async () => {
        try {
          return await handle(message)
        } finally {
          if (networkChange && --pendingConnectionChanges === 0) {
            networkController = new AbortController()
          }
        }
      })
      .catch(error => {
        return operationFailure(error, message.command)
      })
    queue.then(respond)
  }

  return true
}
api.runtime.onMessage.addListener(onMessage)

platform.registerRouting({
  ready,
  state: () => state,
  requestProfile,
  directRequest: details => isSubscriptionDownload(details) && !downloadRouting.throughProxy
})

api.tabs.onRemoved?.addListener(tabId => {
  queue = queue
    .then(async () => {
      await updateKnockTab(tabId, { closed: true })
      if (tabOverrides.delete(tabId)) {
        await storeTabOverrides()
      }
    })
    .catch(() => {})
  for (const [key, details] of earlyKnockRequests) {
    if (details.tabId === tabId) {
      earlyKnockRequests.delete(key)
    }
  }
  for (const dialog of authDialogs.values()) {
    if (dialog.dialogTabId === tabId) {
      cancelAuth(dialog)
      dialog.windowId = undefined
      dialog.dialogTabId = undefined
    } else if (
      dialog.tabId === tabId &&
      ['waiting', 'rejected', 'checking'].includes(dialog.phase)
    ) {
      cancelAuth(dialog)
    }
  }
  badgeVersions.delete(tabId)
  networkLog.delete(tabId)
  tabUrls.delete(tabId)
  forcedTabs.delete(tabId)
})
api.tabs.onUpdated?.addListener((tabId, change, tab) => {
  if (change.status === 'complete') {
    queue = queue.then(() => updateKnockTab(tabId, { loaded: true, url: tab?.url })).catch(() => {})
    updateBadge(tabId).catch(() => {})
  }

  if (change.url) {
    networkLog.delete(tabId)
    tabUrls.set(tabId, change.url)
    updateBadge(tabId, change.url).catch(() => {})
  }
})

api.tabs.onActivated?.addListener(({ tabId }) => {
  updateBadge(tabId).catch(() => {})
})

platform.registerKnockRefresh({
  enqueue: operation => {
    queue = queue.then(operation).catch(() => {})
  },
  forget: forgetKnockTab,
  activate: refreshActivatedTab,
  finish: finishKnockRefresh
})

function sameAuthProfile(profile, original) {
  return (
    profile &&
    ['host', 'port', 'type', 'username', 'password'].every(key => profile[key] === original[key])
  )
}

function reconcileAuthDialogs() {
  const profile = M.active(state)
  for (const [id, dialog] of authDialogs) {
    if (
      dialog.phase === 'cancelled' ||
      profile?.id !== id ||
      !sameAuthProfile(profile, dialog.profile)
    ) {
      cancelAuth(dialog)
      authDialogs.delete(id)
    }
  }
}

function authView(dialog) {
  return {
    ok: true,
    auth: {
      phase: dialog.phase,
      name: dialog.profile.name || dialog.profile.host,
      host: dialog.profile.host,
      port: dialog.profile.port,
      username: dialog.profile.username,
      errorDetails: dialog.errorDetails,
      theme: state.theme,
      language: state.language
    }
  }
}

function cancelAuth(dialog) {
  const pending = !['saved', 'cancelled'].includes(dialog.phase)
  dialog.phase = 'cancelled'
  dialog.credentials = undefined
  const respond = dialog.respond
  dialog.respond = undefined
  respond?.({ cancel: true })
  if (pending) {
    diagnosticLog?.write('proxy_auth_cancelled', { operation: 'authentication' })
  }
}

async function showAuth(details, respond, profile) {
  let dialog = authDialogs.get(profile.id)
  if (dialog?.phase === 'cancelled') {
    if (details.type !== 'main_frame') {
      respond({ cancel: true })
      return
    }
    authDialogs.delete(profile.id)
    dialog = undefined
  }
  if (
    dialog?.respond ||
    (dialog?.phase === 'checking' && dialog.requestId !== details.requestId) ||
    dialog?.phase === 'saving'
  ) {
    respond({ cancel: true })
    return
  }
  if (!dialog) {
    dialog = { token: crypto.randomUUID(), profile: { ...profile } }
    authDialogs.set(profile.id, dialog)
  }
  dialog.phase = dialog.phase === 'checking' ? 'rejected' : 'waiting'
  dialog.errorDetails =
    dialog.phase === 'rejected'
      ? MegaErrors.details(new Error('errorAuthRejected'), 'authentication')
      : undefined
  dialog.credentials = undefined
  dialog.requestId = details.requestId
  dialog.tabId = details.tabId
  dialog.respond = respond
  if (dialog.windowId !== undefined || dialog.dialogTabId !== undefined) {
    await api.tabs.update(dialog.dialogTabId, { active: true })
    if (dialog.windowId !== undefined) {
      await api.windows.update(dialog.windowId, { focused: true })
    }
    return
  }
  const url = api.runtime.getURL('auth.html') + '?id=' + dialog.token
  const mobile = (await api.runtime.getPlatformInfo?.())?.os === 'android'
  if (!mobile && api.windows?.create) {
    const window = await api.windows.create({
      url,
      type: 'popup',
      focused: true,
      width: 440,
      height: 460
    })
    dialog.windowId = window.id
    dialog.dialogTabId = window.tabs?.[0]?.id
  } else {
    const tab = await api.tabs.create({ url, active: true })
    dialog.dialogTabId = tab.id
  }
  diagnosticLog?.write('proxy_auth_dialog_opened', { operation: 'authentication' })
}

async function authCommand(message) {
  const dialog = [...authDialogs.values()].find(dialog => dialog.token === message.token)
  if (!dialog) {
    throw new Error('errorAuthExpired')
  }
  if (message.command === 'authGet') {
    return authView(dialog)
  }
  if (message.command === 'authCancel') {
    cancelAuth(dialog)
    return { ok: true }
  }
  if (!dialog.respond || !['waiting', 'rejected'].includes(dialog.phase)) {
    throw new Error('errorAuthExpired')
  }
  if (
    !sameAuthProfile(
      state.profiles.find(profile => profile.id === dialog.profile.id),
      dialog.profile
    )
  ) {
    throw new Error('errorAuthProfileChanged')
  }
  if (typeof message.username !== 'string' || typeof message.password !== 'string') {
    throw new Error('errorAuthCredentials')
  }
  const profile = M.profile({
    ...dialog.profile,
    username: message.username,
    password: message.password
  })
  if (!M.hasCredentials(profile)) {
    throw new Error('errorAuthCredentials')
  }
  dialog.credentials = { username: profile.username, password: profile.password }
  dialog.phase = 'checking'
  dialog.errorDetails = undefined
  const respond = dialog.respond
  dialog.respond = undefined
  respond({ authCredentials: dialog.credentials })
  diagnosticLog?.write('proxy_auth_submitted', { operation: 'authentication' })
  return authView(dialog)
}

function finishAuth(details, failed = false) {
  const dialog = [...authDialogs.values()].find(dialog => dialog.requestId === details.requestId)
  if (!dialog || !['checking', 'waiting', 'rejected'].includes(dialog.phase)) {
    return
  }
  if (
    failed ||
    !Number.isInteger(details.statusCode) ||
    details.statusCode < 200 ||
    details.statusCode > 599 ||
    details.statusCode === 407 ||
    !dialog.credentials
  ) {
    dialog.respond = undefined
    dialog.credentials = undefined
    dialog.phase = 'failed'
    dialog.errorDetails = MegaErrors.details(
      new Error('errorAuthUnconfirmed', {
        cause: details.error
          ? new Error(details.error)
          : details.statusCode === 407
            ? new Error('errorAuthRejected')
            : undefined
      }),
      'authentication'
    )
    diagnosticLog?.write('proxy_auth_unconfirmed', dialog.errorDetails)
    return
  }
  dialog.phase = 'saving'
  const credentials = dialog.credentials
  queue = queue
    .then(async () => {
      if (dialog.phase !== 'saving') {
        return
      }
      // Save only after the challenged request reaches an HTTP response; no speculative credential writes.
      const current = state.profiles.find(profile => profile.id === dialog.profile.id)
      if (!sameAuthProfile(current, dialog.profile)) {
        throw new Error('errorAuthProfileChanged')
      }
      const profile = M.profile({ ...current, ...credentials })
      const next = {
        ...state,
        profiles: state.profiles.map(p => (p.id === profile.id ? profile : p))
      }
      await api.storage.local.set({ state: next })
      state = next
      dialog.profile = { ...profile }
      dialog.credentials = undefined
      dialog.phase = 'saved'
      await publishSync()
      diagnosticLog?.write('proxy_auth_saved', { operation: 'authentication' })
    })
    .catch(error => {
      dialog.credentials = undefined
      dialog.phase = 'failed'
      dialog.errorDetails = MegaErrors.details(error, 'save')
      diagnosticLog?.write('proxy_auth_save_failed', dialog.errorDetails)
    })
}

api.windows?.onRemoved?.addListener(windowId => {
  for (const dialog of authDialogs.values()) {
    if (dialog.windowId === windowId) {
      cancelAuth(dialog)
      dialog.windowId = undefined
      dialog.dialogTabId = undefined
    }
  }
})

api.webRequest.onAuthRequired.addListener(
  (details, respond) => {
    if (details.isProxy) {
      diagnosticLog?.write('proxy_auth_required', { type: details.type })
    }
    ready
      .then(async () => {
        const profile = M.authProfile(details, state)
        const response = M.auth(details, state, attempts)
        const dialog = profile && authDialogs.get(profile.id)
        if (
          profile &&
          M.hasCredentials(profile) &&
          (response.cancel || (dialog && dialog.phase !== 'cancelled' && dialog.phase !== 'saved'))
        ) {
          await showAuth(details, respond, profile)
          return
        }
        if (details.isProxy) {
          diagnosticLog?.write(
            response.authCredentials ? 'proxy_auth_supplied' : 'proxy_auth_skipped'
          )
        }
        respond(response)
      })
      .catch(error => {
        const dialog = [...authDialogs.values()].find(
          dialog => dialog.requestId === details.requestId
        )
        if (dialog) {
          cancelAuth(dialog)
        } else {
          respond({ cancel: true })
        }
        diagnosticLog?.write('proxy_auth_failed', MegaErrors.details(error, 'authentication'))
      })
  },
  { urls: ['<all_urls>'] },
  ['asyncBlocking']
)

// Counters stay in memory; no storage writes or UI updates for each request.
async function countRequest(details, failed) {
  const generation = statisticsGeneration
  if (state.statisticsEnabled !== true) {
    return
  }

  let rows
  if (details.tabId >= 0 && /^https?:\/\//.test(details.url)) {
    rows = networkLog.get(details.tabId)
    if (!rows) {
      if (networkLog.size >= NETWORK_TABS) {
        networkLog.delete(networkLog.keys().next().value)
      }

      rows = []
      networkLog.set(details.tabId, rows)
    }
  }

  const p = await requestProfile(details)
  const proxied = Boolean(p) && (!details.proxyInfo || details.proxyInfo.type !== 'direct')
  if (generation !== statisticsGeneration || state.statisticsEnabled !== true) {
    return
  }

  if (proxied) {
    statistics[failed ? 'failed' : 'completed']++
  }

  if (rows && networkLog.get(details.tabId) === rows) {
    if (rows.length >= NETWORK_ROWS) {
      rows.shift()
    }
    // Keep only origin: query strings and paths may contain private tokens. No persistence per request.
    rows.push({
      domain: new URL(details.url).hostname,
      type: details.type,
      failed,
      error: failed ? String(details.error || `HTTP ${details.statusCode}`).slice(0, 128) : '',
      status: details.statusCode,
      proxied,
      profileId: p?.id || null,
      time: Date.now()
    })
  }
}

const countCompleted = details => {
  countRequest(details, details.statusCode >= 400).catch(() => {})
}

const countFailed = details => {
  countRequest(details, true).catch(() => {})
}

function configureStatistics() {
  statisticsGeneration++
  if (statistics) {
    api.webRequest.onCompleted.removeListener(countCompleted)
    api.webRequest.onErrorOccurred.removeListener(countFailed)
  }

  statistics = undefined
  networkLog.clear()
  if (state.statisticsEnabled === true) {
    statistics = { completed: 0, failed: 0, startedAt: Date.now() }
    api.webRequest.onCompleted.addListener(countCompleted, { urls: ['<all_urls>'] })
    api.webRequest.onErrorOccurred.addListener(countFailed, { urls: ['<all_urls>'] })
  }
}

ready.then(configureStatistics)

// tabs.onUpdated can report "loading" after a fast response has already completed.
api.webRequest.onBeforeRequest?.addListener(
  details => {
    if (
      details.type === 'main_frame' &&
      (connectionCheck?.tabId === details.tabId ||
        knockTabs.some(
          tab =>
            tab.tabId === details.tabId &&
            /^https?:/.test(details.url) &&
            M.host(new URL(details.url).hostname) === tab.host
        ))
    ) {
      rememberServiceURL(details.url)
    }
    if (collectEarlyKnockRequests && details.tabId >= 0 && /^https?:/.test(details.url)) {
      const url = new URL(details.url)
      const key = `${details.tabId}:${url.hostname}`
      // ponytail: retain at most 256 early tab/host pairs; oldest startup evidence is expendable.
      if (!earlyKnockRequests.has(key) && earlyKnockRequests.size >= EARLY_KNOCK_REQUEST_LIMIT) {
        earlyKnockRequests.delete(earlyKnockRequests.keys().next().value)
      }
      earlyKnockRequests.set(key, { tabId: details.tabId, type: details.type, url: url.origin })
    }
    queue = queue
      .then(async () => {
        await markKnockRefresh(details)
        if (details.type === 'main_frame') {
          await updateKnockTab(details.tabId, { loading: true, url: details.url })
        }
      })
      .catch(() => {})
  },
  { urls: ['<all_urls>'] }
)
api.webRequest.onCompleted.addListener(
  details => {
    finishAuth(details)
    attempts.delete(details.requestId)
    if (details.type === 'main_frame') {
      queue = queue
        .then(async () => {
          if (details.statusCode === 407) {
            await markKnockRefresh(details, true)
          }
          if (
            platform.id === 'chromium' &&
            !knockRefresh.startupTabs &&
            details.statusCode >= 200 &&
            details.statusCode < 400 &&
            !knockTabs.some(tab => tab.tabId === details.tabId)
          ) {
            await forgetKnockTab(details.tabId)
          }
          await updateKnockTab(details.tabId, details)
        })
        .catch(() => {})
    }
  },
  { urls: ['<all_urls>'] }
)
api.webRequest.onErrorOccurred.addListener(
  details => {
    finishAuth(details, true)
    attempts.delete(details.requestId)
    if (details.tabId >= 0 && ['main_frame', 'xmlhttprequest'].includes(details.type)) {
      diagnosticLog?.write('request_failed', {
        type: details.type,
        ...MegaErrors.details(new Error(details.error), 'request')
      })
    }
    if (
      details.type === 'main_frame' &&
      !MegaErrors.isNavigationCancellation(details.error, platform.id)
    ) {
      queue = queue
        .then(async () => {
          if (
            /^net::ERR_(?:PROXY_|TUNNEL_CONNECTION_FAILED|SOCKS_|INVALID_AUTH_CREDENTIALS|NO_SUPPORTED_PROXIES|MANDATORY_PROXY_CONFIGURATION_FAILED)/.test(
              details.error || ''
            )
          ) {
            await markKnockRefresh(details, true)
          }
          if (await retryKnock(details)) {
            return
          }
          await finishKnockRefresh(details, true)
          await updateKnockTab(details.tabId, { failed: true })
          const p = await requestProfile(details)
          const error = MegaErrors.proxyFailure(new Error(details.error), p)
          if (
            error.errorDetails.hint &&
            !forcedTabs.has(details.tabId) &&
            (!details.proxyInfo || details.proxyInfo.type !== 'direct') &&
            (!connectionCheck || ['failed', 'complete'].includes(connectionCheck.stage))
          ) {
            connectionCheck = {
              stage: 'failed',
              mode: 'proxy',
              profileId: p.id,
              error: error.message,
              errorDetails: error.errorDetails
            }
            await storeConnectionCheck()
          }
        })
        .catch(() => {})
    }
  },
  { urls: ['<all_urls>'] }
)

for (const event of ['onInstalled', 'onStartup']) {
  api.runtime[event]?.addListener(() => {
    const startupTabs =
      event === 'onStartup' && platform.id === 'chromium' ? api.tabs.query({}) : null
    queue = queue
      .then(async () => {
        await ready
        if (startupTabs && state.knockRefreshEnabled !== false) {
          knockRefresh.startupTabs = (await startupTabs).map(tab => tab.id)
          for (const details of earlyKnockRequests.values()) {
            await markKnockRefresh(details)
          }
          earlyKnockRequests.clear()
          collectEarlyKnockRequests = false
          await storeKnockRefresh()
        } else if (event === 'onInstalled' || startupTabs) {
          earlyKnockRequests.clear()
          collectEarlyKnockRequests = false
        }
        if (event === 'onStartup' && state.connectionUpdate) {
          delete state.connectionUpdate
          await api.storage.local.set({ state })
        }
        await scheduleSubscriptions()
        await scheduleConfigSubscription()
        await refreshConfigSubscription(true)
        await apply(state)
        await refreshBadges()
        if (M.active(state)) {
          connectionCheck = null
          await storeConnectionCheck()
          await startKnock(true)
        }

        const subscriptions = state.browserRouting.subscriptions
        // Catalog-only refreshes run on the alarm or explicit request, so installation
        // does not block edits or temporarily override System while fetching GitHub.
        if (subscriptions.domainSources.length || subscriptions.siteSources.length) {
          await refreshSubscriptions()
        }
      })
      .catch(error => {
        recordStartupError(error)
      })
  })
}

api.alarms?.onAlarm.addListener(alarm => {
  if (alarm.name === 'configSubscription') {
    queue = queue.then(() => refreshConfigSubscription(true)).catch(() => {})
  }
  if (alarm.name === 'subscriptions') {
    queue = queue
      .then(async () => {
        await ready
        await refreshSubscriptions()
      })
      .catch(() => {})
  }
})

ready.then(scheduleSubscriptions).catch(() => {})

async function scheduleConfigSubscription() {
  if (!api.alarms) {
    return
  }
  if (!state.subscription?.enabled) {
    await api.alarms.clear('configSubscription')
    return
  }
  const settings = M.subscription(state.subscription)
  const when = Math.max(
    Date.now() + 1000,
    (state.configSubscriptionState?.lastAttempt || 0) + settings.intervalMinutes * 60000
  )
  await api.alarms.create('configSubscription', { when, periodInMinutes: settings.intervalMinutes })
}

async function refreshConfigSubscription(onlyDue = false) {
  await ready
  const signal = networkController.signal
  if (!state.subscription || (onlyDue && !state.subscription.enabled)) {
    return
  }
  const settings = M.subscription(state.subscription)
  if (
    onlyDue &&
    Date.now() <
      (state.configSubscriptionState?.lastAttempt || 0) + settings.intervalMinutes * 60000
  ) {
    return
  }
  const urls = [settings.url, ...(settings.fallbackUrls || [])]
  let failure
  for (const [sourceIndex, url] of urls.entries()) {
    try {
      const data = await fetchConfig(url, settings, false, signal)
      signal.throwIfAborted()
      await handle({
        command: 'import',
        data,
        subscriptionUpdate: true,
        subscriptionSource: sourceIndex
      })
      failure = undefined
      break
    } catch (error) {
      signal.throwIfAborted()
      failure = MegaErrors.details(error, 'updateConfigSubscription')
      diagnosticLog?.write('config_subscription_source_failed', failure)
    }
  }
  if (failure) {
    state = {
      ...state,
      configSubscriptionState: {
        ...state.configSubscriptionState,
        lastAttempt: Date.now(),
        error: failure.code,
        errorDetails: failure
      }
    }
    await api.storage.local.set({ state })
  }
  await scheduleConfigSubscription().catch(error =>
    recordStartupError(error, 'updateConfigSubscription')
  )
}

async function applyWebRTC(value) {
  M.webRTC(value)
  if (!platform.supportsWebRTC(value)) {
    throw new Error('errorWebRTCUnsupported')
  }

  if (
    api.permissions?.contains &&
    !(await api.permissions.contains({ permissions: ['privacy'] }))
  ) {
    if (value === 'browser') {
      return
    }

    throw new Error('errorPrivacyPermission')
  }

  const network = api.privacy?.network
  if (!network) {
    if (value === 'browser') {
      return
    }

    throw new Error('errorPrivacyPermission')
  }

  const settings = [
    [network.webRTCIPHandlingPolicy, value === 'disabled' ? 'disable_non_proxied_udp' : value],
    [network.peerConnectionEnabled, value !== 'disabled']
  ]
  const snapshots = []
  for (const [setting] of settings) {
    if (!setting) {
      continue
    }

    const current = await setting.get({})
    snapshots.push([setting, current])
    if (
      value !== 'browser' &&
      !['controlled_by_this_extension', 'controllable_by_this_extension'].includes(
        current.levelOfControl
      )
    ) {
      throw new Error('errorPrivacyControl')
    }
  }

  try {
    for (const [setting, selected] of settings) {
      if (!setting) {
        continue
      }

      if (value === 'browser') {
        await setting.clear({})
      } else {
        await setting.set({ value: selected })
      }
    }
  } catch (error) {
    for (const [setting, previous] of snapshots) {
      if (previous.levelOfControl === 'controlled_by_this_extension') {
        await setting.set({ value: previous.value }).catch(() => {})
      } else {
        await setting.clear({}).catch(() => {})
      }
    }

    throw error
  }
}

async function fetchConfig(value, auth, withoutProxy = false, signal = networkController.signal) {
  signal.throwIfAborted()
  let url
  try {
    url = new URL(value)
  } catch {
    throw new Error('errorConfigURL')
  }

  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) {
    throw new Error('errorConfigURL')
  }

  if (auth) {
    M.subscription({ url: url.href, username: auth.username, password: auth.password })
  }
  if (withoutProxy) {
    downloadRouting = { hosts: [M.host(url.hostname)], throughProxy: false }
    try {
      await platform.applyTransient({ ...state, downloadRouting })
      return await fetchConfig(value, auth, false, signal)
    } finally {
      downloadRouting = undefined
      await platform.applyTransient(state)
    }
  }
  const authorization =
    auth && (auth.username !== undefined || auth.password !== undefined)
      ? M.basic({ username: auth.username || '', password: auth.password || '' })
      : undefined
  let response
  const secrets = [
    auth?.username,
    auth?.password,
    authorization,
    ...url.searchParams.values(),
    ...state.profiles.flatMap(p => [p.username, p.password, p.host, p.knockHost])
  ]
  try {
    for (let attempt = 0; attempt < 3; attempt++) {
      response = await fetch(url.href, {
        signal: AbortSignal.any([signal, AbortSignal.timeout(30000)]),
        credentials: 'omit',
        cache: 'no-store',
        referrerPolicy: 'no-referrer',
        ...(auth ? { redirect: 'error' } : {}),
        headers: {
          'X-MegaProxy-Client': `browser_${platform.id}`,
          'X-MegaProxy-Version': api.runtime.getManifest().version,
          ...(authorization ? { Authorization: authorization } : {})
        }
      })
      if (!(response.status >= 500 && response.status <= 599) || attempt === 2) {
        break
      }
      const error = await MegaErrors.httpError(response, 'errorHTTP', secrets)
      diagnosticLog?.write('config_download_retried', MegaErrors.details(error, 'fetchConfig'))
      await new Promise((resolve, reject) => {
        const abort = () => {
          clearTimeout(timer)
          reject(signal.reason)
        }
        const timer = setTimeout(
          () => {
            signal.removeEventListener('abort', abort)
            resolve()
          },
          1000 * 2 ** attempt
        )
        signal.addEventListener('abort', abort, { once: true })
        if (signal.aborted) {
          abort()
        }
      })
    }
  } catch (error) {
    throw MegaErrors.proxyFailure(
      new Error('errorConfigDownload', { cause: error }),
      downloadRouting?.throughProxy === false || !M.routed(url.href, state)
        ? null
        : M.routeProfile(url.href, state),
      'fetchConfig'
    )
  }

  if (response.status !== 200) {
    throw new Error('errorConfigDownload', {
      cause: await MegaErrors.httpError(response, 'errorHTTP', secrets)
    })
  }
  if (Number(response.headers.get('content-length')) > 1024 * 1024) {
    throw new Error('errorFileSize')
  }

  const reader = response.body.getReader()
  const chunks = []
  let size = 0
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) {
        break
      }

      size += value.byteLength
      if (size > 1024 * 1024) {
        throw new Error('errorFileSize')
      }

      chunks.push(value)
    }
  } catch (error) {
    throw new Error(error.message === 'errorFileSize' ? 'errorFileSize' : 'errorConfigDownload', {
      cause: error
    })
  } finally {
    await reader.cancel().catch(() => {})
  }

  const bytes = new Uint8Array(size)
  let offset = 0
  for (const chunk of chunks) {
    bytes.set(chunk, offset)
    offset += chunk.length
  }

  let data
  try {
    data = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  } catch (error) {
    throw new Error('errorConfigDownload', { cause: error })
  }
  M.importProfiles(data, MEGA_TARGET, state.masqueEnabled === true)
  return data
}

async function publishSync() {
  if (!syncOptions.enabled || !api.storage.sync) {
    return
  }

  let writtenKeys = []
  let published = false
  try {
    const config = {
      profiles: state.profiles.map(p => {
        const copy = M.profile({ ...p, portable: undefined })
        if (!syncOptions.includePasswords) {
          delete copy.password
        }

        return copy
      })
    }
    // Activation, statistics, cached lists, permissions and sync consent stay on this device.
    delete config.activeProfileId
    const text = JSON.stringify({
      config,
      preferences: {
        theme: state.theme,
        language: state.language,
        webRTC: state.webRTC,
        bypassLocalNetworks: state.bypassLocalNetworks,
        routing: M.routing(state.browserRouting)
      }
    })
    if (new TextEncoder().encode(text).length > 45000) {
      throw new Error('errorSyncSize')
    }

    const revision = crypto.randomUUID()
    const parts = text.match(/[\s\S]{1,1500}/gu) || ['']
    const previous = await api.storage.sync.get(null)
    const chunks = Object.fromEntries(
      parts.map((part, index) => [`mega:${revision}:${index}`, part])
    )
    // Publish a pointer only after every chunk has been stored successfully.
    writtenKeys = Object.keys(chunks)
    await api.storage.sync.set(chunks)
    await api.storage.sync.set({
      megaConfig: { revision, count: parts.length },
      [`megaPublished:${revision}`]: true
    })
    published = true
    syncRevision = revision
    // Only completed publications are collectible; another device may still be writing chunks.
    const obsolete = new Set(
      Object.keys(previous)
        .filter(key => key.startsWith('megaPublished:'))
        .map(key => key.slice('megaPublished:'.length))
    )
    if (typeof previous.megaConfig?.revision === 'string') {
      obsolete.add(previous.megaConfig.revision)
    }
    obsolete.delete(revision)
    await api.storage.sync.remove(
      Object.keys(previous).filter(
        key => obsolete.has(key.split(':')[1]) && /^(mega|megaPublished):/.test(key)
      )
    )
    syncError = undefined
  } catch (error) {
    if (!published && writtenKeys.length) {
      await api.storage.sync.remove(writtenKeys).catch(() => {})
    }

    syncError = /^errorSync/.test(error.message) ? error.message : 'errorSync'
    syncErrorDetails = MegaErrors.details(new Error(syncError, { cause: error }), 'sync')
    diagnosticLog?.write('sync_failed', syncErrorDetails)
  }
}

async function receiveSync() {
  if (!syncOptions.enabled || !api.storage.sync) {
    return
  }

  try {
    const data = await api.storage.sync.get(null)
    const pointer = data.megaConfig
    if (!pointer || pointer.revision === syncRevision) {
      return
    }

    if (
      typeof pointer.revision !== 'string' ||
      !Number.isInteger(pointer.count) ||
      pointer.count < 1 ||
      pointer.count > 60
    ) {
      throw new Error('errorSync')
    }

    const parts = Array.from(
      { length: pointer.count },
      (_, i) => data[`mega:${pointer.revision}:${i}`]
    )
    if (
      parts.some(p => typeof p !== 'string') ||
      new TextEncoder().encode(parts.join('')).length > 45000
    ) {
      throw new Error('errorSync')
    }

    const payload = JSON.parse(parts.join(''))
    const config = structuredClone(payload.config)
    if (!syncOptions.includePasswords && Array.isArray(config?.profiles)) {
      for (const p of config.profiles) {
        delete p.password
        if (p.proxy) {
          delete p.proxy.password
        }
      }
    }

    if (
      !config ||
      !Array.isArray(config.profiles) ||
      config.profiles.length > 1000 ||
      config.profiles.some(p => typeof p.id !== 'string' || !p.id.trim())
    ) {
      throw new Error('errorSync')
    }

    const imported = config.profiles.length
      ? { profiles: config.profiles.map(p => M.profile(p)), skipped: [], missingPasswords: [] }
      : undefined
    if (imported) {
      if (
        imported.skipped.length ||
        new Set(imported.profiles.map(p => p.id)).size !== imported.profiles.length
      ) {
        throw new Error('errorSync')
      }

      imported.missingPasswords = config.profiles
        .filter(p => !Object.hasOwn(p, 'password'))
        .map(p => p.id)
    }

    let next = config.profiles.length
      ? M.mergeImport(
          state,
          imported,
          state.profiles
            .filter(p => !config.profiles.some(incoming => incoming.id === p.id))
            .map(p => p.id)
        )
      : { ...state, profiles: [], activeId: null }
    if (imported) {
      const merged = new Map(next.profiles.map(p => [p.id, p]))
      next.profiles = imported.profiles.map(p => merged.get(p.id))
    }

    const preferences = payload.preferences || {}
    const routing = M.routing(preferences.routing)

    const unsupportedRouting = platform.downgradeRouting(routing)

    if (
      !['auto', 'ru', 'en'].includes(preferences.language) ||
      !['system', 'light', 'dark'].includes(preferences.theme) ||
      typeof preferences.bypassLocalNetworks !== 'boolean'
    ) {
      throw new Error('errorSync')
    }

    next = {
      ...next,
      browserRouting: routing,
      theme: preferences.theme,
      language: preferences.language,
      bypassLocalNetworks: preferences.bypassLocalNetworks,
      webRTC: M.webRTC(preferences.webRTC || 'browser')
    }
    // Unsupported privacy options remain local; imports never grant privacy permission.
    if (
      !platform.supportsWebRTC(next.webRTC) ||
      (next.webRTC !== 'browser' &&
        api.permissions?.contains &&
        !(await api.permissions.contains({ permissions: ['privacy'] })))
    ) {
      next.webRTC = state.webRTC
    }

    const old = state
    markConnectionUpdate(next, old)
    state = next
    try {
      await apply(next)
      if (old.webRTC !== next.webRTC) {
        await applyWebRTC(next.webRTC)
      }

      await api.storage.local.set({ state: next })
    } catch (error) {
      state = old
      await apply(old).catch(() => {})
      await applyWebRTC(old.webRTC).catch(() => {})
      throw error
    }

    startupError = unsupportedRouting ? 'splitUnsupportedWarning' : undefined
    startupErrorDetails = undefined
    reconcileAuthDialogs()
    if (JSON.stringify(old.browserRouting) !== JSON.stringify(next.browserRouting)) {
      tabOverrides.clear()
      await storeTabOverrides()
    }
    connectionCheck = null
    await storeConnectionCheck()
    if (knockProfileChanged(old, next)) {
      await startKnock().catch(error => {
        recordStartupError(error)
      })
    }

    syncRevision = pointer.revision
    syncError = undefined
    await rebuildMenus()
    await refreshBadges()
    await notifyConnectionUpdate(old)
    await scheduleSubscriptions()
    const settingsChanged =
      JSON.stringify(old.browserRouting.subscriptions) !==
      JSON.stringify(next.browserRouting.subscriptions)
    queue = queue.then(() => refreshSubscriptions(settingsChanged)).catch(() => {})
  } catch (error) {
    syncError = 'errorSync'
    syncErrorDetails = MegaErrors.details(new Error(syncError, { cause: error }), 'sync')
    diagnosticLog?.write('sync_failed', syncErrorDetails)
  }
}

async function rebuildMenus() {
  if (!api.contextMenus) {
    return
  }

  await api.contextMenus.removeAll()
  let catalog
  if (['ru', 'en'].includes(state.language)) {
    if (!menuCatalogs.has(state.language)) {
      const messages = await fetch(api.runtime.getURL(`_locales/${state.language}/messages.json`))
        .then(async response => {
          if (!response.ok) {
            throw await MegaErrors.httpError(response)
          }
          return response.json()
        })
        .catch(error => {
          diagnosticLog?.write('locale_load_failed', MegaErrors.details(error, 'locale'))
          return {}
        })
      menuCatalogs.set(state.language, messages)
    }

    catalog = menuCatalogs.get(state.language)
  }

  const title = key => catalog?.[key]?.message || api.i18n.getMessage(key) || key

  api.contextMenus.create({ id: 'megaproxy', title: 'MegaProxy', contexts: ['page', 'action'] })
  for (const [id, key] of [
    ['addCurrentSite', 'addCurrentSite'],
    ['excludeCurrentSite', 'excludeCurrentSite'],
    ['disconnect', 'disconnect'],
    ['direct', 'modeDirect'],
    ['system', 'modeSystem'],
    ['settings', 'openSettings']
  ]) {
    api.contextMenus.create({
      id,
      parentId: 'megaproxy',
      title: title(key),
      contexts: ['page', 'action']
    })
  }

  for (const [id, key] of platform.tabMenus) {
    api.contextMenus.create({
      id,
      parentId: 'megaproxy',
      title: title(key),
      contexts: ['page', 'action']
    })
  }

  for (const p of state.profiles) {
    api.contextMenus.create({
      id: `profile:${p.id}`,
      parentId: 'megaproxy',
      title: `${title('connect')}: ${p.name || p.host}`,
      contexts: ['page', 'action']
    })
  }
}

api.contextMenus?.onClicked.addListener((info, tab) => {
  if (info.menuItemId === 'settings') {
    api.runtime.openOptionsPage().catch(error => recordStartupError(error))
    return
  }
  const command = info.menuItemId
  const message = ['direct', 'system'].includes(command)
    ? { command: 'connectionMode', mode: command }
    : command.startsWith('profile:')
      ? { command: 'activate', id: command.slice(8) }
      : command === 'disconnect'
        ? { command: 'activate', id: null }
        : { command, tab }
  onMessage(message, { id: api.runtime.id }, result => {
    if (!result.ok) {
      recordStartupError(
        Object.assign(new Error(result.error), { errorDetails: result.errorDetails })
      )
    }
  })
})

api.storage.onChanged?.addListener((changes, area) => {
  if (
    area === 'sync' &&
    (changes.megaConfig || Object.keys(changes).some(key => key.startsWith('mega:')))
  ) {
    queue = queue
      .then(async () => {
        await ready
        await receiveSync()
      })
      .catch(() => {})
  }
})

queue = queue
  .then(async () => {
    await ready
    diagnosticLog?.write('background_started', { mode: state.connectionMode })
    if (platform.id === 'chromium') {
      await storeKnockRefresh()
    }
    if (recoverTransientProxy || routingMigration) {
      await apply(state)
      await api.storage.session?.set({ assignedKnockLease: false, transientProxyLease: false })
      if (routingMigration) {
        await api.storage.local.set({ state })
      }
    }

    if (connectionCheck && !['complete', 'failed'].includes(connectionCheck.stage)) {
      if (Number.isInteger(connectionCheck.tabId)) {
        await api.tabs.remove(connectionCheck.tabId).catch(() => {})
      }
      connectionCheck = {
        stage: 'failed',
        mode: connectionCheck.mode,
        profileId: connectionCheck.profileId,
        error: 'errorCheckNetwork',
        errorDetails: MegaErrors.details(
          new Error('errorCheckNetwork', { cause: AbortSignal.abort().reason }),
          'check'
        )
      }
      await storeConnectionCheck()
    }

    for (const pending of [...knockTabs]) {
      const tab = await api.tabs.get(pending.tabId).catch(() => null)
      if (!tab) {
        await updateKnockTab(pending.tabId, { closed: true })
      } else if (tab.status === 'complete') {
        await updateKnockTab(tab.id, { loaded: true, url: tab.url })
      }
    }

    await receiveSync()
    if (
      syncOptions.enabled &&
      api.storage.sync &&
      !syncRevision &&
      !syncError &&
      state.profiles.length
    ) {
      await publishSync()
    }

    await applyWebRTC(state.webRTC).catch(error => {
      recordStartupError(error, 'webRTC')
    })
    await rebuildMenus()
  })
  .catch(error => {
    recordStartupError(error)
  })

queue = queue
  .then(async () => {
    await ready
    await scheduleConfigSubscription()
    await refreshConfigSubscription(true)
  })
  .catch(error => recordStartupError(error, 'updateConfigSubscription'))

const toolbarPaths = Object.fromEntries(
  [16, 24, 32, 48, 64].map(size => [size, `icons/toolbar${size}.png`])
)
const toolbarIcons = new Map()
const badgeVersions = new Map()
let toolbarBitmaps

function toolbarIcon(color) {
  if (!toolbarIcons.has(color)) {
    toolbarBitmaps ||= Promise.all(
      Object.entries(toolbarPaths).map(async ([size, path]) => {
        try {
          const response = await fetch(api.runtime.getURL(path))
          if (!response.ok) {
            throw await MegaErrors.httpError(response)
          }
          return [Number(size), await createImageBitmap(await response.blob())]
        } catch (error) {
          const failure = MegaErrors.context(
            Object.assign(new Error('errorIcon', { cause: error }), {
              resource: path.split('/').at(-1)
            }),
            'toolbarIcon'
          )
          diagnosticLog?.write('icon_load_failed', failure.errorDetails)
          throw failure
        }
      })
    ).catch(error => {
      toolbarBitmaps = undefined
      toolbarIcons.clear()
      throw error
    })
    toolbarIcons.set(
      color,
      toolbarBitmaps.then(bitmaps => {
        return Object.fromEntries(
          bitmaps.map(([size, bitmap]) => {
            const canvas = new OffscreenCanvas(size, size)
            const ctx = canvas.getContext('2d')
            ctx.drawImage(bitmap, 0, 0, size, size)
            ctx.scale(size / 16, size / 16)
            ctx.beginPath()
            ctx.arc(12.5, 12.5, 3, 0, Math.PI * 2)
            ctx.globalCompositeOperation = 'destination-out'
            ctx.lineWidth = 3
            ctx.stroke()
            ctx.globalCompositeOperation = 'source-over'
            ctx.fillStyle = color
            ctx.fill()
            ctx.strokeStyle = '#ffffff'
            ctx.lineWidth = 1
            ctx.stroke()
            return [size, ctx.getImageData(0, 0, size, size)]
          })
        )
      })
    )
  }
  return toolbarIcons.get(color)
}

async function updateBadge(tabId, url) {
  if (!api.action?.setBadgeText) {
    return
  }

  const version = (badgeVersions.get(tabId) || 0) + 1
  badgeVersions.set(tabId, version)
  await ready
  if (!url) {
    url = (await api.tabs.get(tabId).catch(() => null))?.url
  }

  let p
  try {
    if (!/^https?:\/\//i.test(url || '')) {
      p = M.active(state)
    } else if (M.routed(url, state, url, tabOverrides.get(tabId))) {
      p = M.routeProfile(url, state, url, tabOverrides.get(tabId))
    }
  } catch {}

  const label = p
    ? p.name || p.host
    : state.connectionMode === 'system' || (!M.active(state) && state.connectionMode !== 'direct')
      ? 'SYSTEM'
      : 'DIRECT'
  const color = p ? M.colors[p.color % M.colors.length] : label === 'SYSTEM' ? '#616161' : '#bdbdbd'
  const icon = { tabId, imageData: await toolbarIcon(color) }
  if (badgeVersions.get(tabId) !== version) {
    return
  }
  await Promise.all([
    api.action.setBadgeText({ tabId, text: state.connectionUpdate ? '!' : '' }),
    api.action.setIcon(icon),
    api.action.setTitle({
      tabId,
      title: `MegaProxy · ${label}${p ? `\n${p.type.toUpperCase()} · ${p.host}:${p.port}` : ''}${state.connectionUpdate ? `\n${api.i18n.getMessage(state.connectionUpdate.message)}` : ''}`
    })
  ])
}

async function refreshBadges() {
  if (!api.action?.setBadgeText) {
    return
  }

  const tabs = await api.tabs.query({})
  await Promise.all(tabs.map(tab => updateBadge(tab.id, tab.url)))
}
