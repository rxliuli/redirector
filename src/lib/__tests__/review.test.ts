import { fakeBrowser } from '@webext-core/fake-browser'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { reviewPrompt } from '$lib/review'

const DAY_MS = 24 * 60 * 60 * 1000

describe('redirector reviewPrompt config & migration', () => {
  const T0 = 1_700_000_000_000

  beforeEach(() => {
    Reflect.set(globalThis, 'browser', fakeBrowser)
    fakeBrowser.reset()
    reviewPrompt.resetSessionCache()
  })

  afterEach(() => {
    Reflect.deleteProperty(globalThis, 'browser')
    vi.restoreAllMocks()
  })

  it('unlocks after 7 days and 15 redirects under extport-review-usage', async () => {
    await reviewPrompt.ensureInstalled(T0)
    for (let i = 0; i < 15; i++) {
      await reviewPrompt.recordAction(T0 + i * 1000)
    }

    expect((await reviewPrompt.getMeta(T0 + 6 * DAY_MS)).visible).toBe(false)
    expect(await reviewPrompt.getMeta(T0 + 7 * DAY_MS)).toMatchObject({
      visible: true,
      canSnooze: true,
      actions: 15,
      reviewUrl:
        'https://chromewebstore.google.com/detail/redirector/lioaeidejmlpffbndjhaameocfldlhin/reviews',
    })
  })

  it('migrates legacy review-usage (redirectCount) and review-state seamlessly', async () => {
    await browser.storage.local.set({
      'review-usage': { installedAt: T0, redirectCount: 15 },
    })

    const meta = await reviewPrompt.getMeta(T0 + 7 * DAY_MS)
    expect(meta.visible).toBe(true)
    expect(meta.actions).toBe(15)

    const stored = await browser.storage.local.get([
      'extport-review-usage',
      'review-usage',
    ])
    expect(stored['extport-review-usage']).toEqual({
      installedAt: T0,
      actions: 15,
      activeDays: [],
    })
    expect(stored['review-usage']).toBeUndefined()
  })
})
