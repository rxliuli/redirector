import { createReviewPrompt } from '@extport/sdk/review'

export const FEEDBACK_URL = 'https://discord.gg/gFhKUthc88'

export const reviewPrompt = createReviewPrompt({
  urls: {
    chrome:
      'https://chromewebstore.google.com/detail/redirector/lioaeidejmlpffbndjhaameocfldlhin/reviews',
    edge: 'https://microsoftedge.microsoft.com/addons/detail/redirector/jhdjcofnjfeljeekjklhgfmfocfgibmm',
    firefox:
      'https://addons.mozilla.org/en-US/firefox/addon/redirector-url/reviews/',
    safari:
      'https://apps.apple.com/app/url-redirector/id6743197230?action=write-review',
  },
})
