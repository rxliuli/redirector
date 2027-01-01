/// <reference types="chrome" />
import { serve } from '@hono/node-server'
import { Hono } from 'hono'
import type { StoredMatchRule } from '$lib/storage'
import type { MatchRule } from '$lib/url'
import { test, expect, type BrowserTestContext } from './fixtures'
import { DEDUPE_WINDOW_MS } from '$lib/misc'

// Test regex capture group redirect with query params (local server, no external dependency)
test('redirect with regex capture groups on query params', async ({
  serviceWorker,
  context,
  testServer,
}) => {
  await serviceWorker.evaluate(async (testServerUrl) => {
    await chrome.storage.sync.set({
      rules: [
        {
          from: `${testServerUrl}/search\\?q=(.+?)(&.*)?$`,
          mode: 'regex',
          to: `${testServerUrl}/result?q=$1`,
        },
      ] satisfies MatchRule[],
    })
  }, testServer.url)

  await context.pages()[0]!.waitForTimeout(500)

  const page = await context.newPage()
  await page
    .goto(`${testServer.url}/search?q=playwright&oq=playwright`, {
      timeout: 5000,
    })
    .catch(() => {})
  await page.waitForTimeout(1000)
  expect(page.url()).toBe(`${testServer.url}/result?q=playwright`)

  await page.close()
})
// Regex anchor redirect: homepage (with/without trailing slash) → feed,
// but deeper paths must not match. Mirrors the YouTube homepage-redirect use case.
for (const { suffix, shouldRedirect } of [
  { suffix: '', shouldRedirect: true },
  { suffix: '/', shouldRedirect: true },
  { suffix: '/page', shouldRedirect: false },
]) {
  test(`regex anchor redirect: /site${suffix} → ${shouldRedirect ? '/site/feed' : 'no redirect'}`, async ({
    serviceWorker,
    context,
    testServer,
  }) => {
    await serviceWorker.evaluate(async (testServerUrl) => {
      await chrome.storage.sync.set({
        rules: [
          {
            from: `${testServerUrl}/site/?$`,
            mode: 'regex',
            to: `${testServerUrl}/site/feed`,
          },
        ] satisfies MatchRule[],
      })
    }, testServer.url)

    await context.pages()[0]!.waitForTimeout(500)

    const page = await context.newPage()
    await page
      .goto(`${testServer.url}/site${suffix}`, { timeout: 5000 })
      .catch(() => {})
    await page.waitForTimeout(1000)

    const expected = shouldRedirect
      ? `${testServer.url}/site/feed`
      : `${testServer.url}/site${suffix}`
    expect(page.url()).toBe(expected)

    await page.close()
  })
}

// Exclude pattern: the rule applies unless the URL also matches the exclude pattern.
// Feature: https://github.com/rxliuli/redirector/issues/36
for (const { path, shouldRedirect } of [
  { path: '/excl/posts/123', shouldRedirect: true },
  { path: '/excl/home', shouldRedirect: false },
]) {
  test(`exclude pattern: ${path} → ${shouldRedirect ? 'redirected' : 'no redirect'}`, async ({
    serviceWorker,
    context,
    testServer,
  }) => {
    await serviceWorker.evaluate(async (testServerUrl) => {
      await chrome.storage.sync.set({
        rules: [
          {
            from: `${testServerUrl}/excl/(.*)`,
            exclude: `${testServerUrl}/excl/home`,
            mode: 'regex',
            to: `${testServerUrl}/excl-target/$1`,
          },
        ] satisfies MatchRule[],
      })
    }, testServer.url)

    await context.pages()[0]!.waitForTimeout(500)

    const page = await context.newPage()
    await page
      .goto(`${testServer.url}${path}`, { timeout: 5000 })
      .catch(() => {})
    await page.waitForTimeout(1000)

    const expected = shouldRedirect
      ? `${testServer.url}${path.replace('/excl/', '/excl-target/')}`
      : `${testServer.url}${path}`
    expect(page.url()).toBe(expected)

    await page.close()
  })
}

// Regression tests for MV3 service worker cold start (issue #39).
// The SW loads rules asynchronously on wake; navigation events dispatched
// before the load completed used to be evaluated against zero rules, so the
// first navigation after idle never redirected (refresh then worked).
// ServiceWorker.stopAllWorkers simulates the idle-stopped worker.
test('cold service worker: direct navigation still redirects', async ({
  serviceWorker,
  context,
  testServer,
}) => {
  await serviceWorker.evaluate(async (testServerUrl) => {
    await chrome.storage.sync.set({
      rules: [
        {
          from: `${testServerUrl}/product-pol-:product(.*)`,
          mode: 'url-pattern',
          to: `${testServerUrl}/product-eng-{{pathname.groups.product}}`,
        },
      ] satisfies MatchRule[],
    })
  }, testServer.url)

  await context.pages()[0]!.waitForTimeout(500)

  const page = await context.newPage()

  // Stop the extension service worker to simulate idle cold start
  const client = await context.newCDPSession(page)
  await client.send('ServiceWorker.enable')
  await client.send('ServiceWorker.stopAllWorkers')
  await page.waitForTimeout(500)

  await page
    .goto(`${testServer.url}/product-pol-123-abc.html`, { timeout: 5000 })
    .catch(() => {})
  await page.waitForTimeout(1500)

  expect(page.url()).toBe(`${testServer.url}/product-eng-123-abc.html`)

  await page.close()
})

// Cold start combined with a cross-origin 302 — mirrors the reported case:
// an email-tracker link (different origin) 302s to a rule-matching URL
// while the service worker is asleep.
test('cold service worker: cross-origin 302 target still redirects', async ({
  serviceWorker,
  context,
  testServer,
}) => {
  const tracker = new Hono()
  tracker.get('/smrd.htm', (c) => {
    const url = c.req.query('url')
    return c.redirect(`${url}?smclient=x&utm_source=y`, 302)
  })
  const trackerServer = serve({ fetch: tracker.fetch, port: 3457 })

  try {
    await serviceWorker.evaluate(async (testServerUrl) => {
      await chrome.storage.sync.set({
        rules: [
          {
            from: `${testServerUrl}/product-pol-:product(.*)`,
            mode: 'url-pattern',
            to: `${testServerUrl}/product-eng-{{pathname.groups.product}}`,
          },
        ] satisfies MatchRule[],
      })
    }, testServer.url)

    await context.pages()[0]!.waitForTimeout(500)

    const page = await context.newPage()

    const client = await context.newCDPSession(page)
    await client.send('ServiceWorker.enable')
    await client.send('ServiceWorker.stopAllWorkers')
    await page.waitForTimeout(500)

    const target = `${testServer.url}/product-pol-123-abc.html`
    await page
      .goto(
        `http://localhost:3457/smrd.htm?url=${encodeURIComponent(target)}`,
        { timeout: 5000 },
      )
      .catch(() => {})
    await page.waitForTimeout(1500)

    expect(page.url()).toBe(`${testServer.url}/product-eng-123-abc.html`)

    await page.close()
  } finally {
    trackerServer.close()
  }
})

// Test with local test server to avoid Google's bot detection
// This test validates the fix for handling extension redirects after website 302 redirections
// Fix: https://discord.com/channels/1376360845344374784/1380033039681196102/1445806872790696067
// Context: When a website returns a 302 redirect, the extension needs to listen to
// webRequest.onBeforeRedirect to add the redirected URL to confirmedNavigations,
// so that the extension can properly intercept and redirect the subsequent request
test('handle 302 redirect chain with url-pattern', async ({
  serviceWorker,
  context,
  testServer,
}) => {
  // Setup rule to extract URL from query parameter
  // Use decodeURIComponent pipe to decode the URL-encoded query parameter
  await serviceWorker.evaluate(async (testServerUrl) => {
    await chrome.storage.sync.set({
      rules: [
        {
          from: `${testServerUrl}/url?q=:url`,
          mode: 'url-pattern',
          to: '{{search.groups.url | decodeURIComponent}}',
        },
      ] satisfies MatchRule[],
    })
  }, testServer.url)

  await context.pages()[0]!.waitForTimeout(500)

  const page = await context.newPage()

  // Navigate to search with btnI (I'm Feeling Lucky)
  // This triggers a 302 redirect chain:
  // 1. /search?q=uw&btnI -> 302 to /url?q=http://localhost:3456/destination
  // 2. /url?q=... -> Extension intercepts and redirects to /destination
  await page
    .goto(`${testServer.url}/search?q=uw&btnI`, {
      timeout: 5000,
    })
    .catch(() => {
      // Expected ERR_ABORTED when extension redirects
    })

  await page.waitForTimeout(1000)

  const finalUrl = page.url()

  // Verify we ended up at the destination, not at the /url intermediate page
  expect(finalUrl).toBe(`${testServer.url}/destination`)

  await page.close()
})

// Test circular redirect detection
test('prevent circular redirects', async ({
  serviceWorker,
  context,
  testServer,
}) => {
  // Setup rules that would cause a circular redirect:
  // /loop-a -> /loop-b
  // /loop-b -> /loop-a
  await serviceWorker.evaluate(async (testServerUrl) => {
    await chrome.storage.sync.set({
      rules: [
        {
          from: `${testServerUrl}/loop-a`,
          mode: 'regex',
          to: `${testServerUrl}/loop-b`,
        },
        {
          from: `${testServerUrl}/loop-b`,
          mode: 'regex',
          to: `${testServerUrl}/loop-a`,
        },
      ] satisfies MatchRule[],
    })
  }, testServer.url)

  await context.pages()[0]!.waitForTimeout(500)

  // Enable console logging to verify circular redirect detection
  const consoleMessages: string[] = []
  serviceWorker.on('console', (msg) => {
    consoleMessages.push(msg.text())
  })

  const page = await context.newPage()

  // Navigate to loop-a, which should trigger the circular redirect detection
  await page
    .goto(`${testServer.url}/loop-a`, {
      timeout: 5000,
    })
    .catch(() => {
      // May have ERR_ABORTED
    })

  // Wait a bit for all redirects to attempt
  await page.waitForTimeout(2000)

  const finalUrl = page.url()

  // The extension should detect the circular redirect and stop after 3 attempts
  // So we should end up on one of the loop pages instead of infinitely redirecting
  const isOnLoopPage =
    finalUrl === `${testServer.url}/loop-a` ||
    finalUrl === `${testServer.url}/loop-b`

  expect(isOnLoopPage).toBe(true)

  // Verify that the circular redirect detection was triggered
  const hasCircularRedirectError = consoleMessages.some((msg) =>
    msg.includes('circular-redirect'),
  )

  expect(hasCircularRedirectError).toBe(true)

  await page.close()

  // Wait for the redirect counter to reset (3 seconds)
  await context.pages()[0]!.waitForTimeout(3500)
})

// Test that circular redirect detection resets after timeout
test('circular redirect detection resets after timeout', async ({
  serviceWorker,
  context,
  testServer,
}) => {
  // Setup a rule that redirects to itself
  await serviceWorker.evaluate(async (testServerUrl) => {
    await chrome.storage.sync.set({
      rules: [
        {
          from: `${testServerUrl}/loop-a`,
          mode: 'regex',
          to: `${testServerUrl}/loop-b`,
        },
        {
          from: `${testServerUrl}/loop-b`,
          mode: 'regex',
          to: `${testServerUrl}/loop-a`,
        },
      ] satisfies MatchRule[],
    })
  }, testServer.url)

  await context.pages()[0]!.waitForTimeout(500)

  const consoleMessages: string[] = []
  serviceWorker.on('console', (msg) => {
    consoleMessages.push(msg.text())
  })

  const page = await context.newPage()

  // First attempt - should trigger circular redirect detection
  await page.goto(`${testServer.url}/loop-a`, { timeout: 5000 }).catch(() => {})

  await page.waitForTimeout(1000)

  // Verify circular redirect was detected
  expect(
    consoleMessages.some((msg) => msg.includes('circular-redirect')),
  ).toBe(true)

  // Clear console messages
  consoleMessages.length = 0

  // Wait for the redirect counter to reset (3 seconds + buffer)
  await page.waitForTimeout(3500)

  // Second attempt - after reset, should trigger circular redirect detection again
  // This proves the counter was reset
  await page.goto(`${testServer.url}/loop-a`, { timeout: 5000 }).catch(() => {})

  await page.waitForTimeout(1000)

  // Verify circular redirect was detected again (proving reset worked)
  expect(
    consoleMessages.some((msg) => msg.includes('circular-redirect')),
  ).toBe(true)

  await page.close()
})

// Test detection of server-side bounce-back loops.
// Issue: https://github.com/rxliuli/redirector/issues/29
// Scenario: extension redirects A→B, but the server 302s B back to A.
// Without cross-call loop detection, handleRedirect would fire on A forever.
test('prevent server-side bounce-back redirect loops', async ({
  serviceWorker,
  context,
  testServer,
}) => {
  // Rule: /bounce-source → /bounce-target
  // Server: /bounce-target 302s back to /bounce-source (the loop)
  await serviceWorker.evaluate(async (testServerUrl) => {
    await chrome.storage.sync.set({
      rules: [
        {
          from: `${testServerUrl}/bounce-source`,
          mode: 'regex',
          to: `${testServerUrl}/bounce-target`,
        },
      ] satisfies MatchRule[],
    })
  }, testServer.url)

  await context.pages()[0]!.waitForTimeout(500)

  const consoleMessages: string[] = []
  serviceWorker.on('console', (msg) => {
    consoleMessages.push(msg.text())
  })

  const page = await context.newPage()

  await page
    .goto(`${testServer.url}/bounce-source`, { timeout: 8000 })
    .catch(() => {
      // Expected ERR_ABORTED while the loop is in progress
    })

  // Wait long enough for the loop to be detected and the page to settle.
  await page.waitForTimeout(2500)

  // After detection, the navigation chain stops; the page should rest on one
  // of the two URLs rather than hanging or hitting ERR_TOO_MANY_REDIRECTS.
  expect([
    `${testServer.url}/bounce-source`,
    `${testServer.url}/bounce-target`,
  ]).toContain(page.url())

  // Verify the extension actually triggered loop detection (not just lucky timing)
  expect(
    consoleMessages.some((msg) => msg.includes('redirect-loop detected')),
  ).toBe(true)

  await page.close()

  // Allow the per-(tab,url) counter window to lapse before the next test
  await context.pages()[0]!.waitForTimeout(3500)
})

// Test multiple rules chaining redirects (like Reddit email link cleanup)
// This test validates that intermediate redirects are computed internally by the extension
// and do NOT appear in browser history. Only the initial URL and final destination are recorded.
// Example: Rules define a → b → c → d, but browser history only shows [a, d]
test('chain multiple redirect rules', async ({
  serviceWorker,
  context,
  testServer,
}) => {
  // Setup multiple rules that should apply in sequence:
  // Rule 1: Remove click tracker - extract the target URL
  // Rule 2: Clean up tracking parameters from Reddit URL
  // Rule 3: Normalize the final URL
  // Expected internal chain: /click-tracker → /reddit/comment?ref=... → /reddit/comment → /reddit/clean
  // Browser history should only contain: /click-tracker (initial) and /reddit/clean (final)
  await serviceWorker.evaluate(
    async (testServerUrl) => {
      await chrome.storage.sync.set({
        rules: [
          // First rule: Extract URL from click tracker and decode it
          {
            from: `${testServerUrl}/click-tracker\\?url=(.*)`,
            mode: 'regex',
            to: '{{$1 | decodeURIComponent}}',
          },
          // Second rule: Remove tracking params from Reddit URLs
          {
            from: `(${testServerUrl}/reddit/comment)\\?.*ref=email.*`,
            mode: 'regex',
            to: '$1',
          },
          // Third rule: Normalize the final URL
          {
            from: `${testServerUrl}/reddit/comment`,
            mode: 'regex',
            to: `${testServerUrl}/reddit/clean`,
          },
        ] satisfies MatchRule[],
      })
    },
    testServer.url,
  )

  await context.pages()[0]!.waitForTimeout(500)

  // Track redirects via console logs to verify internal chain processing
  const redirectLogs: string[] = []
  serviceWorker.on('console', (msg) => {
    const text = msg.text()
    redirectLogs.push(text)
  })

  const page = await context.newPage()

  // Record initial history length
  const initialHistoryLength = await page.evaluate(() => window.history.length)

  // Track navigation events to detect intermediate page loads
  const navigationUrls: string[] = []
  page.on('framenavigated', (frame) => {
    if (frame === page.mainFrame()) {
      navigationUrls.push(frame.url())
    }
  })

  // Simulate clicking a Reddit email link with tracking
  // This should trigger multiple redirects internally:
  // 1. /click-tracker?url=...reddit/comment?ref=email... (initial navigation)
  // 2. → /reddit/comment?ref=email... (rule 1: extract from click tracker and decode)
  // 3. → /reddit/comment (rule 2: remove tracking params)
  // 4. → /reddit/clean (rule 3: normalize URL - final destination)

  const trackedRedditUrl = encodeURIComponent(
    `${testServer.url}/reddit/comment?correlation_id=abc123&ref=email_comment_reply&ref_campaign=email`,
  )

  const initialUrl = `${testServer.url}/click-tracker?url=${trackedRedditUrl}`

  await page.goto(initialUrl, { timeout: 5000 }).catch(() => {
    // Expected ERR_ABORTED during redirects
  })

  await page.waitForTimeout(2000)

  const finalUrl = page.url()

  // Verify we ended up at the clean URL after all redirects
  expect(finalUrl).toBe(`${testServer.url}/reddit/clean`)

  // Get final history length
  const finalHistoryLength = await page.evaluate(() => window.history.length)

  // CRITICAL ASSERTION: Browser history should only contain 2 entries:
  // 1. The initial URL (/click-tracker?url=...)
  // 2. The final destination (/reddit/clean)
  // The intermediate redirects (/reddit/comment?ref=..., /reddit/comment) should NOT be in history
  // because they were computed internally by the extension via checkRuleChain()
  const historyEntriesAdded = finalHistoryLength - initialHistoryLength

  // Should only have added 1 entry (the final destination)
  // The initial navigation was attempted but redirected before completing
  expect(historyEntriesAdded).toBeLessThanOrEqual(1)

  // Verify that only the final URL was actually loaded in the browser
  // The intermediate URLs should not have been navigated to
  expect(navigationUrls).toHaveLength(1)
  expect(navigationUrls[0]).toBe(finalUrl)

  // Verify the extension processed the request
  // After the chain is computed, getRedirectUrl returns the final URL directly
  // and logs "No matching rule" for the final destination (since it doesn't match any more rules)
  const hasRedirectProcessing = redirectLogs.some(
    (log) =>
      log.includes('onBeforeNavigate') || log.includes('handleRedirect'),
  )
  expect(hasRedirectProcessing).toBe(true)

  await page.close()

  // Wait for redirect counter to reset
  await context.pages()[0]!.waitForTimeout(3500)
})

// Test that multiple rules with overlapping patterns chain correctly
test('multiple rules with overlapping patterns chain correctly', async ({
  serviceWorker,
  context,
  testServer,
}) => {
  // Setup rules where cascading happens
  // Note: After the first redirect, the URL may match another rule
  await serviceWorker.evaluate(
    async (testServerUrl) => {
      await chrome.storage.sync.set({
        rules: [
          // First rule: Remove tracking params
          {
            from: `${testServerUrl}/reddit/comment\\?.*ref=email.*`,
            mode: 'regex',
            to: `${testServerUrl}/reddit/clean`,
          },
          // Second rule: Catch all reddit URLs and redirect to general
          // This will also match /reddit/clean after the first redirect
          {
            from: `${testServerUrl}/reddit/.*`,
            mode: 'regex',
            to: `${testServerUrl}/reddit/general`,
          },
        ] satisfies MatchRule[],
      })
    },
    testServer.url,
  )

  await context.pages()[0]!.waitForTimeout(500)

  const page = await context.newPage()

  // Test URL with ref=email will trigger chain:
  // 1. /reddit/comment?ref=email -> /reddit/clean (first rule)
  // 2. /reddit/clean -> /reddit/general (second rule catches it)
  await page
    .goto(`${testServer.url}/reddit/comment?ref=email_test`, {
      timeout: 5000,
    })
    .catch(() => {})

  await page.waitForTimeout(1000)

  // Should end up at /general because second rule catches /reddit/clean
  expect(page.url()).toBe(`${testServer.url}/reddit/general`)

  await page.close()
})

// Test that preload requests do NOT trigger redirects
// Fix for: https://github.com/rxliuli/redirector/issues/19
// Context: Browser preload requests trigger webRequest.onBeforeRequest but NOT webNavigation.onBeforeNavigate
// The extension must filter these out to avoid redirecting resources that are only being preloaded
test('preload requests should not trigger redirects', async ({
  serviceWorker,
  context,
  testServer,
}) => {
  // Setup a rule that would redirect /preload-target
  await serviceWorker.evaluate(
    async (testServerUrl) => {
      await chrome.storage.sync.set({
        rules: [
          {
            from: `${testServerUrl}/preload-target`,
            mode: 'regex',
            to: `${testServerUrl}/final-destination`,
          },
        ] satisfies MatchRule[],
      })
    },
    testServer.url,
  )

  await context.pages()[0]!.waitForTimeout(500)

  // Track what the extension tries to redirect
  const consoleMessages: string[] = []
  serviceWorker.on('console', (msg) => {
    consoleMessages.push(msg.text())
  })

  const page = await context.newPage()

  // Navigate to page that has preload link for /preload-target
  await page.goto(`${testServer.url}/page-with-preload`, { timeout: 5000 })

  // Wait for preload to happen
  await page.waitForTimeout(1500)

  // Verify the preload request did NOT trigger a redirect
  // The extension should NOT have logged a redirect for the preload request
  const preloadRedirects = consoleMessages.filter(
    (msg) =>
      msg.includes('handleRedirect') && msg.includes('/preload-target'),
  )

  expect(preloadRedirects.length).toBe(0)

  // Now actually navigate to the preload target - this SHOULD trigger redirect
  await page
    .goto(`${testServer.url}/preload-target`, { timeout: 5000 })
    .catch(() => {})

  await page.waitForTimeout(1000)

  // Should be redirected to final-destination
  expect(page.url()).toBe(`${testServer.url}/final-destination`)

  // Verify the actual navigation DID trigger a redirect
  const actualRedirects = consoleMessages.filter(
    (msg) =>
      msg.includes('handleRedirect') && msg.includes('/preload-target'),
  )

  expect(actualRedirects.length).toBeGreaterThan(0)

  await page.close()
})

// Test navigate-to-original: pressing shortcut navigates back to the original URL
test('navigate to original page via shortcut', async ({
  serviceWorker,
  context,
  testServer,
}) => {
  await serviceWorker.evaluate(async (testServerUrl) => {
    await chrome.storage.sync.set({
      rules: [
        {
          from: `${testServerUrl}/original`,
          mode: 'regex',
          to: `${testServerUrl}/redirected`,
        },
      ] satisfies MatchRule[],
    })
  }, testServer.url)

  await context.pages()[0]!.waitForTimeout(500)

  const page = await context.newPage()

  // Navigate to /original, should be redirected to /redirected
  await page
    .goto(`${testServer.url}/original`, { timeout: 5000 })
    .catch(() => {})
  await page.waitForTimeout(1000)
  expect(page.url()).toBe(`${testServer.url}/redirected`)

  // Trigger navigate-to-original via service worker
  await serviceWorker.evaluate(async () => {
    await (self as any).navigateToOriginal()
  })
  await page.waitForTimeout(1000)

  expect(page.url()).toBe(`${testServer.url}/original`)

  await page.close()
})

// Test that refreshing after navigate-to-original stays on the original page
test('refresh stays on original after navigate-to-original', async ({
  serviceWorker,
  context,
  testServer,
}) => {
  await serviceWorker.evaluate(async (testServerUrl) => {
    await chrome.storage.sync.set({
      rules: [
        {
          from: `${testServerUrl}/original`,
          mode: 'regex',
          to: `${testServerUrl}/redirected`,
        },
      ] satisfies MatchRule[],
    })
  }, testServer.url)

  await context.pages()[0]!.waitForTimeout(500)

  const page = await context.newPage()

  // Navigate and get redirected
  await page
    .goto(`${testServer.url}/original`, { timeout: 5000 })
    .catch(() => {})
  await page.waitForTimeout(1000)
  expect(page.url()).toBe(`${testServer.url}/redirected`)

  // Go back to original
  await serviceWorker.evaluate(async () => {
    await (self as any).navigateToOriginal()
  })
  await page.waitForTimeout(1000)
  expect(page.url()).toBe(`${testServer.url}/original`)

  // Refresh - should stay on original, not be redirected again
  await page.reload({ timeout: 5000 }).catch(() => {})
  await page.waitForTimeout(1000)
  expect(page.url()).toBe(`${testServer.url}/original`)

  await page.close()
})

// Test that navigating to a different URL in the same tab clears the skip
test('different URL in same tab redirects after navigate-to-original', async ({
  serviceWorker,
  context,
  testServer,
}) => {
  await serviceWorker.evaluate(async (testServerUrl) => {
    await chrome.storage.sync.set({
      rules: [
        {
          from: `${testServerUrl}/original`,
          mode: 'regex',
          to: `${testServerUrl}/redirected`,
        },
        {
          from: `${testServerUrl}/source-b`,
          mode: 'regex',
          to: `${testServerUrl}/target-b`,
        },
      ] satisfies MatchRule[],
    })
  }, testServer.url)

  await context.pages()[0]!.waitForTimeout(500)

  const page = await context.newPage()

  // Navigate and get redirected
  await page
    .goto(`${testServer.url}/original`, { timeout: 5000 })
    .catch(() => {})
  await page.waitForTimeout(1000)
  expect(page.url()).toBe(`${testServer.url}/redirected`)

  // Go back to original
  await serviceWorker.evaluate(async () => {
    await (self as any).navigateToOriginal()
  })
  await page.waitForTimeout(1000)
  expect(page.url()).toBe(`${testServer.url}/original`)

  // Navigate to a different URL in the same tab - should be redirected normally
  await page
    .goto(`${testServer.url}/source-b`, { timeout: 5000 })
    .catch(() => {})
  await page.waitForTimeout(1000)
  expect(page.url()).toBe(`${testServer.url}/target-b`)

  await page.close()
})

// Test that new tab still redirects after navigate-to-original in another tab
test('new tab still redirects after navigate-to-original', async ({
  serviceWorker,
  context,
  testServer,
}) => {
  await serviceWorker.evaluate(async (testServerUrl) => {
    await chrome.storage.sync.set({
      rules: [
        {
          from: `${testServerUrl}/original`,
          mode: 'regex',
          to: `${testServerUrl}/redirected`,
        },
      ] satisfies MatchRule[],
    })
  }, testServer.url)

  await context.pages()[0]!.waitForTimeout(500)

  const page1 = await context.newPage()

  // Tab 1: navigate and get redirected
  await page1
    .goto(`${testServer.url}/original`, { timeout: 5000 })
    .catch(() => {})
  await page1.waitForTimeout(1000)
  expect(page1.url()).toBe(`${testServer.url}/redirected`)

  // Tab 1: go back to original
  await serviceWorker.evaluate(async () => {
    await (self as any).navigateToOriginal()
  })
  await page1.waitForTimeout(1000)
  expect(page1.url()).toBe(`${testServer.url}/original`)

  // Tab 2: navigate to same URL - should still redirect
  const page2 = await context.newPage()
  await page2
    .goto(`${testServer.url}/original`, { timeout: 5000 })
    .catch(() => {})
  await page2.waitForTimeout(1000)
  expect(page2.url()).toBe(`${testServer.url}/redirected`)

  await page1.close()
  await page2.close()
})

// Test that iframe navigations don't clear the skip record
// Regression test: pages with iframes (e.g. Google's cookie rotation, YouTube embeds)
// fire onBeforeNavigate with the same tabId but different URLs.
// These sub-frame navigations must NOT clear the tabSkippedUrls entry.
test('iframe navigations do not break navigate-to-original', async ({
  serviceWorker,
  context,
  testServer,
}) => {
  await serviceWorker.evaluate(async (testServerUrl) => {
    await chrome.storage.sync.set({
      rules: [
        {
          from: `${testServerUrl}/original`,
          mode: 'regex',
          to: `${testServerUrl}/redirected`,
        },
      ] satisfies MatchRule[],
    })
  }, testServer.url)

  await context.pages()[0]!.waitForTimeout(500)

  const page = await context.newPage()

  // Navigate and get redirected
  await page
    .goto(`${testServer.url}/original`, { timeout: 5000 })
    .catch(() => {})
  await page.waitForTimeout(1000)
  expect(page.url()).toBe(`${testServer.url}/redirected`)

  // Go back to original (which has iframes loading /iframe-a and /iframe-b)
  await serviceWorker.evaluate(async () => {
    await (self as any).navigateToOriginal()
  })
  await page.waitForTimeout(1000)
  expect(page.url()).toBe(`${testServer.url}/original`)

  // Wait for iframes to load — their onBeforeNavigate events must not clear the skip
  await page.waitForTimeout(1000)

  // Refresh — should still stay on original, not be redirected again
  await page.reload({ timeout: 5000 }).catch(() => {})
  await page.waitForTimeout(1000)
  expect(page.url()).toBe(`${testServer.url}/original`)

  await page.close()
})

// Test that iframe navigations matching a redirect rule do NOT redirect the tab.
// Regression: onBeforeNavigate fires for all frames; if a sub-frame URL matches
// a rule the extension must not call tabs.update on the parent tab.
// Related: https://github.com/rxliuli/redirector/issues/19
test('iframe matching a redirect rule should not redirect the parent tab', async ({
  serviceWorker,
  context,
  testServer,
}) => {
  await serviceWorker.evaluate(async (testServerUrl) => {
    await chrome.storage.sync.set({
      rules: [
        {
          from: `${testServerUrl}/iframe-redirect-target`,
          mode: 'regex',
          to: `${testServerUrl}/iframe-redirected`,
        },
      ] satisfies MatchRule[],
    })
  }, testServer.url)

  await context.pages()[0]!.waitForTimeout(500)

  const page = await context.newPage()

  // Navigate to a page whose iframe src matches the redirect rule
  await page.goto(`${testServer.url}/page-with-matching-iframe`, {
    timeout: 5000,
  })

  // Wait for iframe to load and any potential redirect to fire
  await page.waitForTimeout(1500)

  // The main frame must remain on the host page
  expect(page.url()).toBe(`${testServer.url}/page-with-matching-iframe`)

  await page.close()
})

// Test that Speculation Rules prefetch with server-side 302 does NOT redirect
// the tab. Reproduces the real-world scenario: Google Search uses Speculation
// Rules to prefetch an Instagram URL; Instagram 302-redirects to a login page;
// onBeforeRedirect must not propagate "confirmed" status to the login URL.
// Related: https://github.com/rxliuli/redirector/issues/19
test('speculation rules prefetch with 302 should not redirect the tab', async ({
  serviceWorker,
  context,
  testServer,
}) => {
  // Rule matches the 302 redirect target (login page)
  await serviceWorker.evaluate(async (testServerUrl) => {
    await chrome.storage.sync.set({
      rules: [
        {
          from: `${testServerUrl}/speculation-login`,
          mode: 'regex',
          to: `${testServerUrl}/speculation-redirected`,
        },
      ] satisfies MatchRule[],
    })
  }, testServer.url)

  await context.pages()[0]!.waitForTimeout(500)

  const page = await context.newPage()

  await page.goto(`${testServer.url}/page-with-speculation`, { timeout: 5000 })

  // Wait for speculation prefetch + 302 to complete
  await page.waitForTimeout(2000)

  // Tab must stay on the original page
  expect(page.url()).toBe(`${testServer.url}/page-with-speculation`)

  // Verify the prefetch actually hit the server; if Speculation Rules are not
  // supported in this browser, skip instead of false-passing
  const { hit } = await page.evaluate(async (url) => {
    const res = await fetch(`${url}/speculation-target-hit`)
    return res.json() as Promise<{ hit: boolean }>
  }, testServer.url)
  if (!hit) {
    test.skip()
  }

  await page.close()
})

// Test convergent/idempotent redirects (A → B → B)
// Simulates "many-to-one" pattern (e.g., jp.v2ex.com → us.v2ex.com)
// Uses local test server paths instead of external domains to avoid flakiness
test('convergent redirect: different region redirects to target', async ({
  serviceWorker,
  context,
  testServer,
}) => {
  await serviceWorker.evaluate(async (testServerUrl) => {
    await chrome.storage.sync.set({
      rules: [
        {
          from: `${testServerUrl}/region-\\w+/(.*)`,
          mode: 'regex',
          to: `${testServerUrl}/region-us/$1`,
        },
      ] satisfies MatchRule[],
    })
  }, testServer.url)

  await context.pages()[0]!.waitForTimeout(500)

  const page = await context.newPage()
  await page
    .goto(`${testServer.url}/region-jp/test`, { timeout: 5000 })
    .catch(() => {})
  await page.waitForTimeout(1000)
  expect(page.url()).toBe(`${testServer.url}/region-us/test`)

  await page.close()
})

test('convergent redirect: target region is idempotent (no redirect)', async ({
  serviceWorker,
  context,
  testServer,
}) => {
  await serviceWorker.evaluate(async (testServerUrl) => {
    await chrome.storage.sync.set({
      rules: [
        {
          from: `${testServerUrl}/region-\\w+/(.*)`,
          mode: 'regex',
          to: `${testServerUrl}/region-us/$1`,
        },
      ] satisfies MatchRule[],
    })
  }, testServer.url)

  await context.pages()[0]!.waitForTimeout(500)

  // Idempotent case: /region-us/test matches the rule but produces the same URL
  // This should NOT be treated as a circular error - just stop the chain
  const page = await context.newPage()
  await page
    .goto(`${testServer.url}/region-us/test`, { timeout: 5000 })
    .catch(() => {})
  await page.waitForTimeout(1000)
  expect(page.url()).toBe(`${testServer.url}/region-us/test`)

  await page.close()
})

// Rules written by pre-0.18 versions carry `enabled` instead of `disabled`.
// Sync storage can deliver them to a new install (old backup import, or an
// old-version device sharing the sync profile), so the live extension must
// honor both polarities: enabled:true redirects, enabled:false does not.
test('legacy enabled-field rules from an old version still apply', async ({
  serviceWorker,
  context,
  testServer,
}) => {
  await serviceWorker.evaluate(async (testServerUrl) => {
    await chrome.storage.sync.set({
      rules: [
        {
          from: `${testServerUrl}/legacy/on/(.*)`,
          mode: 'regex',
          to: `${testServerUrl}/legacy-target/$1`,
          enabled: true,
        },
        {
          from: `${testServerUrl}/legacy/off/(.*)`,
          mode: 'regex',
          to: `${testServerUrl}/legacy-target/$1`,
          enabled: false,
        },
      ] satisfies StoredMatchRule[],
    })
  }, testServer.url)

  await context.pages()[0]!.waitForTimeout(500)

  const page = await context.newPage()
  await page
    .goto(`${testServer.url}/legacy/on/x`, { timeout: 5000 })
    .catch(() => {})
  await page.waitForTimeout(1000)
  expect(page.url()).toBe(`${testServer.url}/legacy-target/x`)

  await page
    .goto(`${testServer.url}/legacy/off/x`, { timeout: 5000 })
    .catch(() => {})
  await page.waitForTimeout(1000)
  expect(page.url()).toBe(`${testServer.url}/legacy/off/x`)

  await page.close()
})

// Test whether redirects are deduplicated when triggered by page open. Used for
// preventing duplicate external application opens via custom protocol handlers
test('deduplicate redirects via page open', async ({
  serviceWorker,
  context,
  testServer,
}) => {
  await serviceWorker.evaluate(async (testServerUrl) => {
    await chrome.storage.sync.set({
      rules: [
        {
          from: `${testServerUrl}/site/?$`,
          mode: 'regex',
          to: 'customapp://xyz',
        },
      ] satisfies MatchRule[],
    })
  }, testServer.url)

  await serviceWorker.evaluate(() => {
    (self as any).__pwTestState_redirectCount = 0
    const origUpdate = chrome.tabs.update
    chrome.tabs.update = function(this: typeof chrome.tabs, ...args: Parameters<typeof chrome.tabs.update>): void {
      (self as any).__pwTestState_redirectCount++
      origUpdate.apply(this, args)
    } as typeof chrome.tabs.update
  })

  await context.pages()[0]!.waitForTimeout(500)

  const page = await context.newPage()
  await page
    .goto(`${testServer.url}/site`, {
      timeout: 500,
    })
    .catch(() => {})
  expect(await serviceWorker.evaluate(() => (self as any).__pwTestState_redirectCount)).toBe(1)

  await page.close()
})

// Test whether you can intentionally open an external app sequentially, despite
// deduplication logic, via history.pushState. This test exists to prevent
// over-active redirect deduplication implementations
test('allow duplicate intentional redirects via history.pushState', async ({
  serviceWorker,
  context,
  testServer,
}) => {
  await serviceWorker.evaluate(async (testServerUrl) => {
    await chrome.storage.sync.set({
      rules: [
        {
          from: `${testServerUrl}/site/feed`,
          mode: 'regex',
          to: 'customapp://xyz',
        },
      ] satisfies MatchRule[],
    })
  }, testServer.url)

  await serviceWorker.evaluate(() => {
    (self as any).__pwTestState_redirectCount = 0
    const origUpdate = chrome.tabs.update
    chrome.tabs.update = function(this: typeof chrome.tabs, ...args: Parameters<typeof chrome.tabs.update>): void {
      (self as any).__pwTestState_redirectCount++
      origUpdate.apply(this, args)
    } as typeof chrome.tabs.update
  })

  await context.pages()[0]!.waitForTimeout(500)

  const page = await context.newPage()
  await page
    .goto(`${testServer.url}/site`, {
      timeout: 500,
    })
    .catch(() => {})
  await page.evaluate(() => {
    history.pushState({}, '', new URL('/site/feed', location.href))
  })
  expect(await serviceWorker.evaluate(() => (self as any).__pwTestState_redirectCount)).toBe(1)
  await page.evaluate(() => {
    history.pushState({}, '', new URL('/site/page', location.href))
  })
  await page.waitForTimeout(DEDUPE_WINDOW_MS + 100)
  await page.evaluate(() => {
    history.pushState({}, '', new URL('/site/feed', location.href))
  })
  expect(await serviceWorker.evaluate(() => (self as any).__pwTestState_redirectCount)).toBe(2)

  await page.close()
})

// Regression: duplicate events from a single navigation (onBeforeNavigate,
// onBeforeRequest, onCommitted, onTabUpdated) must not inflate the loop
// counter and falsely suppress a second intentional visit within 3s.
test('repeat navigation to same URL within loop window still redirects', async ({
  serviceWorker,
  context,
  testServer,
}) => {
  await serviceWorker.evaluate(async (testServerUrl) => {
    await chrome.storage.sync.set({
      rules: [
        {
          from: `${testServerUrl}/original`,
          mode: 'regex',
          to: `${testServerUrl}/redirected`,
        },
      ] satisfies MatchRule[],
    })
  }, testServer.url)

  await context.pages()[0]!.waitForTimeout(500)

  const page = await context.newPage()

  await page
    .goto(`${testServer.url}/original`, { timeout: 5000 })
    .catch(() => {})
  await page.waitForTimeout(400)
  expect(page.url()).toBe(`${testServer.url}/redirected`)

  // Navigate to the same matching URL again well within LOOP_WINDOW_MS (3000ms)
  await page
    .goto(`${testServer.url}/original`, { timeout: 5000 })
    .catch(() => {})
  await page.waitForTimeout(400)
  expect(page.url()).toBe(`${testServer.url}/redirected`)

  await page.close()
})

// Regression: hash-fragment navigations (#...) emit tabs.onUpdated with
// changeInfo.url (not onBeforeNavigate / onHistoryStateUpdated) and must still
// redirect without requiring a manual reload.
test('hash-fragment navigation triggers redirect', async ({
  serviceWorker,
  context,
  testServer,
}) => {
  await serviceWorker.evaluate(async (testServerUrl) => {
    await chrome.storage.sync.set({
      rules: [
        {
          from: `${testServerUrl}/site#redirect-me`,
          mode: 'regex',
          to: `${testServerUrl}/site/feed`,
        },
      ] satisfies MatchRule[],
    })
  }, testServer.url)

  await context.pages()[0]!.waitForTimeout(500)

  const page = await context.newPage()
  await page.goto(`${testServer.url}/site`, { timeout: 5000 })
  await page.evaluate(() => {
    location.hash = '#redirect-me'
  })
  await expect
    .poll(() => page.url(), { timeout: 5000 })
    .toBe(`${testServer.url}/site/feed`)

  await page.close()
})

// Regression: if tabs.update transiently rejects on the first navigation event
// (e.g. "Tabs cannot be edited right now"), rolling back the dedupe/loop
// records lets later fallback events (onCommitted / onTabUpdated) complete the
// redirect instead of silently skipping it.
test('recovers when initial tabs.update fails transiently', async ({
  serviceWorker,
  context,
  testServer,
}) => {
  await serviceWorker.evaluate(async (testServerUrl) => {
    await chrome.storage.sync.set({
      rules: [
        {
          from: `${testServerUrl}/source-b`,
          mode: 'regex',
          to: `${testServerUrl}/target-b`,
        },
      ] satisfies MatchRule[],
    })
  }, testServer.url)

  await serviceWorker.evaluate(() => {
    const origUpdate = chrome.tabs.update
    let failedOnce = false
    ;(self as any).__pwTestOrigUpdate = origUpdate
    chrome.tabs.update = function (
      this: typeof chrome.tabs,
      ...args: Parameters<typeof chrome.tabs.update>
    ) {
      if (!failedOnce) {
        failedOnce = true
        return Promise.reject(new Error('Tabs cannot be edited right now'))
      }
      return origUpdate.apply(this, args)
    } as typeof chrome.tabs.update
  })

  try {
    await context.pages()[0]!.waitForTimeout(500)

    const page = await context.newPage()
    await page
      .goto(`${testServer.url}/source-b`, { timeout: 5000 })
      .catch(() => {})
    await expect
      .poll(() => page.url(), { timeout: 5000 })
      .toBe(`${testServer.url}/target-b`)

    await page.close()
  } finally {
    await serviceWorker.evaluate(() => {
      if ((self as any).__pwTestOrigUpdate) {
        chrome.tabs.update = (self as any).__pwTestOrigUpdate
        delete (self as any).__pwTestOrigUpdate
      }
    })
  }
})

// Regression: clicking an in-page #hash anchor after navigate-to-original must
// not clear tabSkippedUrls or bounce the user back to the redirected URL, and
// reloading on that #hash URL must still stay on the original page.
test('in-page hash navigation and reload stay on original after navigate-to-original', async ({
  serviceWorker,
  context,
  testServer,
}) => {
  await serviceWorker.evaluate(async (testServerUrl) => {
    await chrome.storage.sync.set({
      rules: [
        {
          from: `${testServerUrl}/original(.*)`,
          mode: 'regex',
          to: `${testServerUrl}/redirected$1`,
        },
      ] satisfies MatchRule[],
    })
  }, testServer.url)

  await context.pages()[0]!.waitForTimeout(500)

  const page = await context.newPage()

  await page
    .goto(`${testServer.url}/original`, { timeout: 5000 })
    .catch(() => {})
  await expect
    .poll(() => page.url(), { timeout: 5000 })
    .toBe(`${testServer.url}/redirected`)

  await serviceWorker.evaluate(async () => {
    await (self as any).navigateToOriginal()
  })
  await expect
    .poll(() => page.url(), { timeout: 5000 })
    .toBe(`${testServer.url}/original`)

  // Click in-page hash anchor — must stay on /original#section-1
  await page.click('#hash-link')
  await page.waitForTimeout(800)
  expect(page.url()).toBe(`${testServer.url}/original#section-1`)

  // Reloading on the hash URL must also stay on the original page
  await page.reload({ timeout: 5000 }).catch(() => {})
  await page.waitForTimeout(800)
  expect(page.url()).toBe(`${testServer.url}/original#section-1`)

  await page.close()
})

// Regression: clicking a Content-Disposition: attachment download link on a
// skipped original page triggers pre-commit onBeforeNavigate/onBeforeRequest
// without leaving the page; it must not clear tabSkippedUrls.
test('attachment download and reload stay on original after navigate-to-original', async ({
  serviceWorker,
  context,
  testServer,
}) => {
  await serviceWorker.evaluate(async (testServerUrl) => {
    await chrome.storage.sync.set({
      rules: [
        {
          from: `${testServerUrl}/original(.*)`,
          mode: 'regex',
          to: `${testServerUrl}/redirected$1`,
        },
      ] satisfies MatchRule[],
    })
  }, testServer.url)

  await context.pages()[0]!.waitForTimeout(500)

  const page = await context.newPage()

  await page
    .goto(`${testServer.url}/original`, { timeout: 5000 })
    .catch(() => {})
  await expect
    .poll(() => page.url(), { timeout: 5000 })
    .toBe(`${testServer.url}/redirected`)

  await serviceWorker.evaluate(async () => {
    await (self as any).navigateToOriginal()
  })
  await expect
    .poll(() => page.url(), { timeout: 5000 })
    .toBe(`${testServer.url}/original`)

  // Trigger attachment download; page stays on /original and must not redirect
  const [download] = await Promise.all([
    page.waitForEvent('download'),
    page.click('#download-link'),
  ])
  await download.cancel().catch(() => {})
  await page.waitForTimeout(800)
  expect(page.url()).toBe(`${testServer.url}/original`)

  // Reload must also stay on /original
  await page.reload({ timeout: 5000 }).catch(() => {})
  await page.waitForTimeout(800)
  expect(page.url()).toBe(`${testServer.url}/original`)

  await page.close()
})

// Regression: during a sustained ~100ms tab drag window where tabs.update
// asynchronously rejects with "Tabs cannot be edited right now", bounded
// backoff retries must still finish the redirect without double-counting
// reviewPrompt actions.
test('recovers across sustained async tabs.update failure window without double-counting reviewPrompt', async ({
  serviceWorker,
  context,
  testServer,
}) => {
  await serviceWorker.evaluate(async (testServerUrl) => {
    await chrome.storage.local.remove(['extport-review-usage', 'review-usage'])
    await chrome.storage.sync.set({
      rules: [
        {
          from: `${testServerUrl}/source-b`,
          mode: 'regex',
          to: `${testServerUrl}/target-b`,
        },
      ] satisfies MatchRule[],
    })
  }, testServer.url)

  await serviceWorker.evaluate(() => {
    const origUpdate = chrome.tabs.update
    let dragStartAt = 0
    ;(self as any).__pwTestOrigUpdate = origUpdate
    ;(self as any).__pwTestUpdateAttempts = 0
    ;(self as any).__pwTestUpdateRejects = 0
    chrome.tabs.update = function (
      this: typeof chrome.tabs,
      ...args: Parameters<typeof chrome.tabs.update>
    ) {
      ;(self as any).__pwTestUpdateAttempts++
      const now = Date.now()
      if (!dragStartAt) {
        dragStartAt = now
      }
      if (now - dragStartAt < 160) {
        ;(self as any).__pwTestUpdateRejects++
        return new Promise((_resolve, reject) => {
          setTimeout(() => {
            reject(
              new Error(
                'Tabs cannot be edited right now (user may be dragging a tab)',
              ),
            )
          }, 25)
        })
      }
      return origUpdate.apply(this, args)
    } as typeof chrome.tabs.update
  })

  try {
    await context.pages()[0]!.waitForTimeout(500)

    const page = await context.newPage()
    await page
      .goto(`${testServer.url}/source-b`, { timeout: 5000 })
      .catch(() => {})
    await expect
      .poll(() => page.url(), { timeout: 5000 })
      .toBe(`${testServer.url}/target-b`)

    await page.waitForTimeout(300)
    const stats = await serviceWorker.evaluate(async () => {
      const stored = await chrome.storage.local.get('extport-review-usage')
      return {
        attempts: (self as any).__pwTestUpdateAttempts as number,
        rejects: (self as any).__pwTestUpdateRejects as number,
        actions:
          (stored['extport-review-usage'] as { actions?: number } | undefined)
            ?.actions ?? 0,
      }
    })
    expect(stats.rejects).toBeGreaterThanOrEqual(2)
    expect(stats.attempts).toBeGreaterThan(stats.rejects)
    expect(stats.actions).toBe(1)

    await page.close()
  } finally {
    await serviceWorker.evaluate(() => {
      if ((self as any).__pwTestOrigUpdate) {
        chrome.tabs.update = (self as any).__pwTestOrigUpdate
        delete (self as any).__pwTestOrigUpdate
      }
      delete (self as any).__pwTestUpdateAttempts
      delete (self as any).__pwTestUpdateRejects
    })
  }
})
