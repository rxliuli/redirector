import { DEDUPE_WINDOW_MS } from '$lib/misc'
import { getRedirectUrl, store } from '$lib/redirect'
import { reviewPrompt } from '$lib/review'
import {
  migrateRulesStorage,
  normalizeRules,
  readRulesFromMode,
  readRulesStorageMode,
  RULES_KEY,
  RULES_STORAGE_MODE_KEY,
  type RulesStorageMode,
  type StoredMatchRule,
} from '$lib/storage'

export default defineBackground(() => {
  let activeStorageMode: RulesStorageMode = 'sync'
  let rulesLoaded = false
  let rulesLoadingPromise: Promise<boolean> | undefined

  async function reloadRulesFromActiveMode() {
    store.rules = await readRulesFromMode(activeStorageMode)
  }

  // MV3 wakes the service worker on navigation events and dispatches them
  // right after the script evaluates — before this async load resolves,
  // store.rules is still empty. Rule evaluation must await this promise or
  // cold-start navigations are checked against zero rules. See issue #39.
  // Re-tries on subsequent events if a transient storage error occurs, rather
  // than sticking on a permanently rejected promise for the worker's lifetime.
  function ensureRulesReady(): Promise<boolean> {
    if (rulesLoaded) {
      return Promise.resolve(true)
    }
    if (!rulesLoadingPromise) {
      rulesLoadingPromise = readRulesStorageMode()
        .then(async (mode) => {
          activeStorageMode = mode
          await reloadRulesFromActiveMode()
          rulesLoaded = true
          return true
        })
        .catch((error) => {
          console.error('Failed to load rules from storage', error)
          return false
        })
        .finally(() => {
          rulesLoadingPromise = undefined
        })
    }
    return rulesLoadingPromise
  }

  void ensureRulesReady().then((ready) => {
    if (ready) {
      return migrateRulesStorage()
    }
  })

  // A URL passed on the command line (open -a / xdg-open with the browser
  // not yet running) can finish loading before this script even evaluates —
  // those navigation events are lost entirely — so once rules are loaded,
  // sweep the already-open tabs and redirect any that match.
  const sweepOpenTabs = () => {
    void ensureRulesReady().then(async (ready) => {
      if (!ready) return
      const tabs = await browser.tabs.query({})
      for (const tab of tabs) {
        if (tab.id === undefined || !tab.url) continue
        handleRedirect(
          { tabId: tab.id, url: tab.url, frameId: 0 },
          'startupSweep',
        )
      }
    })
  }
  // Registering onStartup also makes Chrome/Firefox wake the service worker
  // as soon as the browser process launches, instead of waiting for the
  // first navigation to do it. That gives rulesReady a head start on cold
  // start, shrinking the "real page loads before the redirect kicks in"
  // race (issue #40).
  browser.runtime.onStartup.addListener(sweepOpenTabs)
  // Command-line-loaded unpacked extensions (dev / e2e) never get onStartup:
  // every browser launch re-installs them and fires onInstalled with
  // reason 'install' instead, so treat that as the cold-start signal too.
  // Deliberately not on 'update' — a mid-session extension update must not
  // suddenly redirect tabs the user is sitting on.
  browser.runtime.onInstalled.addListener((details) => {
    void reviewPrompt.ensureInstalled()
    if (details.reason === 'install') sweepOpenTabs()
  })

  browser.storage.onChanged.addListener(async (changes, areaName) => {
    await ensureRulesReady()
    if (areaName === 'local' && changes[RULES_STORAGE_MODE_KEY]) {
      const nextMode = changes[RULES_STORAGE_MODE_KEY].newValue as
        | RulesStorageMode
        | undefined
      activeStorageMode = nextMode === 'local' ? 'local' : 'sync'
      await reloadRulesFromActiveMode()
      rulesLoaded = true
      return
    }
    if (areaName === activeStorageMode && changes[RULES_KEY]) {
      // Sync can deliver rules written by an older extension version, so
      // this path needs the same legacy-field normalization as reads.
      store.rules = normalizeRules(
        (changes[RULES_KEY].newValue as StoredMatchRule[] | undefined) ?? [],
      )
    }
  })

  // Track original URLs per tab for "navigate to original" feature
  const tabOriginalUrls = new Map<number, string>()
  // Track which tab+URL combos should skip redirection
  const tabSkippedUrls = new Map<number, string>()

  function stripHash(url: string): string {
    const hashIndex = url.indexOf('#')
    return hashIndex === -1 ? url : url.slice(0, hashIndex)
  }

  // Only events that prove the main frame actually committed a different
  // document URL may clear `tabSkippedUrls`. Pre-commit events
  // (onBeforeNavigate / onBeforeRequest) fire for downloads
  // (Content-Disposition: attachment) and aborted navigations that never leave
  // the current page; passive polls (onCompletedCheck / startupSweep) can read
  // the stale pre-commit URL while navigateToOriginal is in flight.
  const COMMITTED_NAV_SOURCES = new Set([
    'onCommitted',
    'onHistoryStateUpdated',
    'onTabUpdated',
  ])

  // Detect cross-call redirect loops where the extension redirects A→B but the
  // server 302s B back to A, causing handleRedirect to fire on A again.
  // checkRuleChain only catches loops within a single getRedirectUrl call, so
  // this counter is needed for server-bounce cases. See issue #29.
  const LOOP_WINDOW_MS = 3000
  const LOOP_THRESHOLD = 3
  const redirectCounters = new Map<
    string,
    { count: number; timestamp: number }
  >()

  function recordLoopHit(
    tabId: number,
    url: string,
    now: number,
  ): { looping: boolean; key: string; prevCount: number } {
    const key = `${tabId}|${url}`
    const entry = redirectCounters.get(key)
    if (!entry || now - entry.timestamp > LOOP_WINDOW_MS) {
      redirectCounters.set(key, { count: 1, timestamp: now })
      return { looping: false, key, prevCount: 0 }
    }
    // Once suppressed, do not refresh `timestamp` — otherwise repeated user
    // reloads within LOOP_WINDOW_MS extend the suppression window indefinitely.
    if (entry.count >= LOOP_THRESHOLD) {
      return { looping: true, key, prevCount: entry.count }
    }
    const prevCount = entry.count
    entry.count++
    entry.timestamp = now
    return { looping: entry.count >= LOOP_THRESHOLD, key, prevCount }
  }

  // Detect duplicate redirects caused by handling multiple event types for the
  // same URL. This prevents an external app from being opened multiple times
  // and keeps duplicate events from the same navigation from inflating the
  // redirect-loop counter.
  const recentRedirects = new Map<string, number>()
  // Track redirects whose tabs.update (or retry backoff) is currently in
  // flight, so overlapping events don't spawn parallel retries or double-count.
  const inFlightRedirects = new Set<string>()
  const TABS_UPDATE_RETRY_DELAYS_MS = [40, 80, 120, 160]

  function sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms))
  }

  function isDuplicateRedirect(
    tabId: number,
    url: string,
    redirectUrl: string,
    now: number,
  ): { duplicate: boolean; key: string } {
    recentRedirects.forEach((entry, oldKey) => {
      if (now - entry > DEDUPE_WINDOW_MS) {
        recentRedirects.delete(oldKey)
      }
    })
    const key = `${tabId}|${url}|${redirectUrl}`
    if (inFlightRedirects.has(key) || recentRedirects.has(key)) {
      return { duplicate: true, key }
    }
    recentRedirects.set(key, now)
    return { duplicate: false, key }
  }

  function clearRecentRedirectsFor(tabId: number, url: string) {
    const prefix = `${tabId}|${url}|`
    for (const key of recentRedirects.keys()) {
      if (key.startsWith(prefix)) {
        recentRedirects.delete(key)
      }
    }
  }

  function rollbackRedirectTracking(
    dedupeKey: string,
    loopKey: string,
    prevCount: number,
    timestamp: number,
  ) {
    if (recentRedirects.get(dedupeKey) === timestamp) {
      recentRedirects.delete(dedupeKey)
    }
    const entry = redirectCounters.get(loopKey)
    if (entry && entry.timestamp === timestamp) {
      if (prevCount === 0) {
        redirectCounters.delete(loopKey)
      } else {
        entry.count = prevCount
      }
    }
  }

  async function applyRedirectWithRetry(params: {
    tabId: number
    url: string
    redirectUrl: string
    isMainFrame: boolean
    source?: string
    dedupeKey: string
    loopKey: string
    prevCount: number
    timestamp: number
  }) {
    const {
      tabId,
      url,
      redirectUrl,
      isMainFrame,
      source,
      dedupeKey,
      loopKey,
      prevCount,
      timestamp,
    } = params

    const recordSuccess = () => {
      recentRedirects.set(dedupeKey, Date.now())
      tabOriginalUrls.set(tabId, url)
      if (isMainFrame) {
        const skippedUrl = tabSkippedUrls.get(tabId)
        if (skippedUrl && stripHash(skippedUrl) !== stripHash(url)) {
          tabSkippedUrls.delete(tabId)
        }
      }
      void reviewPrompt.recordAction()
    }

    inFlightRedirects.add(dedupeKey)
    try {
      // First attempt runs synchronously before any await so callers/tests that
      // observe tabs.update immediately (or stub it returning undefined) see it
      // on the triggering tick.
      try {
        await browser.tabs.update(tabId, { url: redirectUrl })
        recordSuccess()
        return
      } catch (error) {
        console.warn(
          `[handleRedirect] tabs.update failed (tab=${tabId}, from=${url}, to=${redirectUrl}, source=${source}):`,
          error,
        )
      }

      // Bounded short-backoff retries for transient Chrome tab-edit failures
      // such as "Tabs cannot be edited right now (user may be dragging a tab)"
      // that persist across an ~80-300ms async drag window.
      for (const delayMs of TABS_UPDATE_RETRY_DELAYS_MS) {
        await sleep(delayMs)
        const tab = await browser.tabs.get(tabId).catch(() => undefined)
        if (!tab) {
          rollbackRedirectTracking(dedupeKey, loopKey, prevCount, timestamp)
          return
        }
        if (isMainFrame) {
          const skippedUrl = tabSkippedUrls.get(tabId)
          if (skippedUrl && stripHash(skippedUrl) === stripHash(url)) {
            rollbackRedirectTracking(dedupeKey, loopKey, prevCount, timestamp)
            return
          }
        }
        // Abort if the user already started navigating (or finished navigating)
        // somewhere else, or if the tab already landed on the target.
        if (tab.pendingUrl && tab.pendingUrl !== url) {
          rollbackRedirectTracking(dedupeKey, loopKey, prevCount, timestamp)
          return
        }
        if (tab.url !== url && tab.pendingUrl !== url) {
          if (tab.status === 'complete') {
            rollbackRedirectTracking(dedupeKey, loopKey, prevCount, timestamp)
            return
          }
          continue
        }
        try {
          await browser.tabs.update(tabId, { url: redirectUrl })
          recordSuccess()
          return
        } catch (error) {
          console.warn(
            `[handleRedirect] tabs.update retry failed (tab=${tabId}, from=${url}, to=${redirectUrl}, source=${source}):`,
            error,
          )
        }
      }

      rollbackRedirectTracking(dedupeKey, loopKey, prevCount, timestamp)
    } finally {
      inFlightRedirects.delete(dedupeKey)
    }
  }

  function handleRedirect(
    details: { tabId: number; url?: string; frameId?: number },
    source?: string,
  ): {
    redirectUrl?: string
  } {
    if (details.tabId === -1 || !details.url) {
      return {}
    }
    // Only check/clear skip for main frame navigations (frameId === 0).
    // Sub-frame navigations (iframes) share the same tabId but should not
    // affect the skip state. frameId is undefined for Safari's onTabUpdated,
    // which is already main-frame only.
    const isMainFrame = details.frameId === undefined || details.frameId === 0
    if (isMainFrame) {
      const skippedUrl = tabSkippedUrls.get(details.tabId)
      if (skippedUrl && stripHash(skippedUrl) === stripHash(details.url)) {
        console.log(
          `[handleRedirect] skip (tab=${details.tabId}, url=${details.url}, source=${source})`,
        )
        return {}
      }
      // Only clear the skip record when a committed navigation actually moved
      // the tab to a different document URL.
      if (skippedUrl && source && COMMITTED_NAV_SOURCES.has(source)) {
        console.log(
          `[handleRedirect] clear skip (tab=${details.tabId}, skipped=${skippedUrl}, newUrl=${details.url}, source=${source})`,
        )
        tabSkippedUrls.delete(details.tabId)
      }
    }
    const { redirectUrl } = getRedirectUrl(details.url)
    if (!redirectUrl) {
      return {}
    }
    const now = Date.now()
    // Deduplicate same-navigation events before counting toward loop detection,
    // otherwise onBeforeNavigate + onBeforeRequest + onCommitted on a single
    // navigation inflate the loop counter and falsely suppress subsequent hits.
    const dedupe = isDuplicateRedirect(details.tabId, details.url, redirectUrl, now)
    if (dedupe.duplicate) {
      console.log(
        `[handleRedirect] duplicate redirect detected (tab=${details.tabId}, url=${details.url}, source=${source}) — suppressing redirect to ${redirectUrl}`,
      )
      return {}
    }
    const loop = recordLoopHit(details.tabId, details.url, now)
    if (loop.looping) {
      recentRedirects.delete(dedupe.key)
      console.warn(
        `[handleRedirect] redirect-loop detected (tab=${details.tabId}, url=${details.url}, source=${source}) — suppressing redirect to ${redirectUrl}`,
      )
      return {}
    }
    console.log(
      `[handleRedirect] redirect (tab=${details.tabId}, from=${details.url}, to=${redirectUrl}, source=${source})`,
    )
    void applyRedirectWithRetry({
      tabId: details.tabId,
      url: details.url,
      redirectUrl,
      isMainFrame,
      source,
      dedupeKey: dedupe.key,
      loopKey: loop.key,
      prevCount: loop.prevCount,
      timestamp: now,
    })
    return { redirectUrl }
  }

  const confirmedNavigations = new Set<string>()

  browser.webNavigation.onBeforeNavigate.addListener(async (details) => {
    if (details.frameId !== 0) return
    const key = `${details.tabId}|${details.url}`
    // Confirmation bookkeeping must stay synchronous with the event —
    // onBeforeRequest checks it right after this listener fires.
    confirmedNavigations.add(key)
    if (!rulesLoaded && !(await ensureRulesReady())) return
    handleRedirect(details, 'onBeforeNavigate')
  })
  if (!import.meta.env.SAFARI) {
    // Track requestIds of confirmed navigations so that server-side redirects
    // (302) only propagate confirmation for real navigations, not prefetches.
    const confirmedRequestIds = new Set<string>()

    // fixed: https://discord.com/channels/1376360845344374784/1380033039681196102/1445806872790696067
    browser.webRequest.onBeforeRedirect.addListener(
      (details) => {
        if (!confirmedRequestIds.has(details.requestId)) {
          return
        }
        const key = `${details.tabId}|${details.redirectUrl}`
        confirmedNavigations.add(key)
        // A server-side 302 back to a previously redirected URL is a new hop
        // (not a duplicate event from the same navigation); clear the short
        // dedupe entry so the redirect-loop detector can count it accurately.
        clearRecentRedirectsFor(details.tabId, details.redirectUrl)
      },
      { urls: ['<all_urls>'], types: ['main_frame'] },
    )
    // TODO: https://developer.apple.com/forums/thread/735111
    browser.webRequest.onBeforeRequest.addListener(
      (details) => {
        const key = `${details.tabId}|${details.url}`
        // fixed: https://github.com/rxliuli/redirector/issues/19
        if (!confirmedNavigations.has(key)) {
          return {}
        }
        confirmedNavigations.delete(key)
        // Register the requestId before any await: if the server redirect
        // arrives while rules are still loading, onBeforeRedirect must
        // already see this request as confirmed or the chain breaks.
        confirmedRequestIds.add(details.requestId)
        void (async () => {
          if (!rulesLoaded && !(await ensureRulesReady())) return
          const result = handleRedirect(details, 'onBeforeRequest')
          if (result.redirectUrl) {
            confirmedRequestIds.delete(details.requestId)
          }
        })()
        // Not a blocking listener — the return value is ignored; the actual
        // redirect happens via tabs.update inside handleRedirect.
        return {}
      },
      { urls: ['<all_urls>'], types: ['main_frame'] },
    )
    // For externally-initiated navigations (command-line URL, another app)
    // Chrome can idle-freeze this worker right after the network events:
    // timers stop and the queued webNavigation/tabs events are not delivered
    // until something else wakes the worker — the commit is never seen and
    // the redirect silently skips (the user's "refresh makes it work" case).
    // After a main-frame request finishes, poll the tab's REAL url through
    // sequential API roundtrips: each call doubles as a keep-alive that lets
    // the queued events flush (setTimeout would never fire while frozen).
    // Checking tabs.get rather than details.url keeps prefetches that never
    // became tab content untouched (issue #19).
    const COMPLETED_CHECK_ROUNDTRIPS = 300
    const STALE_COMPLETE_POLL_LIMIT = 20
    browser.webRequest.onCompleted.addListener(
      (details) => {
        confirmedRequestIds.delete(details.requestId)
        if (details.tabId === -1) return
        void (async () => {
          if (!rulesLoaded && !(await ensureRulesReady())) return
          let lastUrl: string | undefined
          let staleCompletePolls = 0
          for (let i = 0; i < COMPLETED_CHECK_ROUNDTRIPS; i++) {
            const tab = await browser.tabs
              .get(details.tabId)
              .catch(() => undefined)
            if (!tab) return
            const isStalePreCommit =
              !!tab.pendingUrl && tab.pendingUrl !== tab.url
            if (!isStalePreCommit && tab.url && tab.url !== lastUrl) {
              lastUrl = tab.url
              const { redirectUrl } = handleRedirect(
                { tabId: details.tabId, url: tab.url, frameId: 0 },
                'onCompletedCheck',
              )
              if (redirectUrl) return
            }
            if (tab.url && tab.status === 'complete' && !tab.pendingUrl) {
              if (tab.url === details.url) return
              staleCompletePolls++
              if (staleCompletePolls >= STALE_COMPLETE_POLL_LIMIT) return
            } else {
              staleCompletePolls = 0
            }
          }
        })()
      },
      { urls: ['<all_urls>'], types: ['main_frame'] },
    )
    browser.webRequest.onErrorOccurred.addListener(
      (details) => confirmedRequestIds.delete(details.requestId),
      { urls: ['<all_urls>'], types: ['main_frame'] },
    )
    // TODO: https://developer.apple.com/documentation/safariservices/assessing-your-safari-web-extension-s-browser-compatibility#:~:text=onHistoryStateUpdated
    browser.webNavigation.onHistoryStateUpdated.addListener(async (details) => {
      if (details.frameId !== 0) return
      if (!rulesLoaded && !(await ensureRulesReady())) return
      handleRedirect(details, 'onHistoryStateUpdated')
    })
    // URLs opened from outside the browser (command line, another app) get
    // their webNavigation events dispatched only AFTER the whole webRequest
    // chain has already run, so the confirmation chain above never sees them
    // and a server 302's target commits without being checked. onCommitted
    // reliably carries the committed (post-redirect) URL — re-check it here
    // as a catch-all. Normal navigations that already redirected never commit
    // the matching URL, so this stays a no-op for them.
    browser.webNavigation.onCommitted.addListener(async (details) => {
      if (details.frameId !== 0) return
      if (!rulesLoaded && !(await ensureRulesReady())) return
      handleRedirect(details, 'onCommitted')
    })
    // Independent fallback via the Tabs event router (separate from
    // webNavigation/webRequest). Filtering on changeInfo.url scopes this
    // strictly to real main-frame URL changes (ignoring prefetches, iframes,
    // and title/status churn) and also covers hash-fragment navigations (#...).
    browser.tabs.onUpdated.addListener(async (tabId, changeInfo) => {
      if (!changeInfo.url) return
      if (!rulesLoaded && !(await ensureRulesReady())) return
      handleRedirect(
        {
          tabId,
          url: changeInfo.url,
          frameId: 0,
        },
        'onTabUpdated',
      )
    })
  } else {
    browser.tabs.onUpdated.addListener(async (tabId, changeInfo, tab) => {
      if (!rulesLoaded && !(await ensureRulesReady())) return
      handleRedirect(
        {
          tabId,
          url: tab.url,
        },
        changeInfo.url ? 'onTabUpdated' : 'onTabUpdatedStatus',
      )
    })
  }

  // Navigate to original page (before redirect) for the active tab
  async function navigateToOriginal() {
    const [tab] = await browser.tabs.query({
      active: true,
      currentWindow: true,
    })
    if (!tab?.id) {
      console.log('[navigateToOriginal] no active tab')
      return
    }
    const originalUrl = tabOriginalUrls.get(tab.id)
    if (!originalUrl) {
      console.log(
        `[navigateToOriginal] no original URL for tab=${tab.id}, current=${tab.url}`,
      )
      return
    }
    console.log(
      `[navigateToOriginal] tab=${tab.id}, original=${originalUrl}, current=${tab.url}`,
    )
    tabSkippedUrls.set(tab.id, originalUrl)
    tabOriginalUrls.delete(tab.id)
    await browser.tabs.update(tab.id, { url: originalUrl })
  }

  // Keyboard shortcut
  browser.commands.onCommand.addListener(async (command) => {
    if (command === 'navigate-to-original') {
      await navigateToOriginal()
    }
  })

  // Expose for e2e testing
  Object.assign(self, { navigateToOriginal })

  // Clean up state when tabs are closed
  browser.tabs.onRemoved.addListener((tabId) => {
    tabOriginalUrls.delete(tabId)
    tabSkippedUrls.delete(tabId)
    const prefix = `${tabId}|`
    for (const key of redirectCounters.keys()) {
      if (key.startsWith(prefix)) {
        redirectCounters.delete(key)
      }
    }
    for (const key of recentRedirects.keys()) {
      if (key.startsWith(prefix)) {
        recentRedirects.delete(key)
      }
    }
    for (const key of inFlightRedirects) {
      if (key.startsWith(prefix)) {
        inFlightRedirects.delete(key)
      }
    }
  })

  browser.action.onClicked.addListener(async () => {
    await browser.tabs.create({
      url: browser.runtime.getURL('/options.html'),
    })
  })
})
