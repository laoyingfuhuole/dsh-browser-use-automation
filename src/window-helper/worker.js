// Only the Playwright session attached to this worker calls the tabs API.
// No host permissions, content scripts, external messages or network access.
chrome.runtime.onInstalled.addListener(() => {})
chrome.windows.onFocusChanged.addListener(() => {})
