import { createHash } from 'node:crypto'
import { homedir } from 'node:os'
import { basename, isAbsolute, join } from 'node:path'
import definitions from './components.json' with { type: 'json' }
import { BrowserHost } from './playwright-browser.js'
import { DownloadStore } from './playwright-downloads.js'
import { createPage, untilAborted } from './playwright-page.js'
import { inputErrorMessage } from './page-actions.js'
import { startReview } from './review.js'
import { ensureMinimized, startNativeReview, whileMinimized } from './native-window.js'

function absolute(name, value) {
  if (!isAbsolute(value)) throw new Error(name + ' must be an absolute path')
  return value
}

export function launchSettings(config = {}, env = process.env, platform = process.platform) {
  const channel = config.channel ?? env.BROWSER_USE_CHANNEL ?? 'chrome'
  if (channel !== 'chrome') {
    throw new Error('仅支持 Google Chrome。请将核心配置 channel 或 BROWSER_USE_CHANNEL 改为 chrome，或移除该设置后重新加载插件。')
  }
  const executablePath = env.BROWSER_USE_EXECUTABLE_PATH
  if (executablePath !== undefined) {
    const name = basename(absolute('BROWSER_USE_EXECUTABLE_PATH', executablePath))
    const chrome = platform === 'win32' ? /^chrome\.exe$/i
      : platform === 'darwin' ? /^Google Chrome(?: Beta| Dev| Canary| for Testing)?$/
        : /^(?:chrome|google-chrome(?:-stable|-beta|-unstable)?)$/
    if (!chrome.test(name)) throw new Error('BROWSER_USE_EXECUTABLE_PATH 仅支持 Google Chrome 的可执行文件。请检查路径或移除此设置。')
  }
  const windowMode = config.windowMode ?? env.BROWSER_USE_WINDOW_MODE
  if (windowMode !== undefined && !['headless', 'visible', 'native'].includes(windowMode)) {
    throw new Error('BROWSER_USE_WINDOW_MODE must be headless, visible or native')
  }
  const headless = windowMode === undefined
    ? config.headless ?? ({ '1': true, '0': false }[env.BROWSER_USE_HEADLESS ?? '1'])
    : windowMode === 'headless'
  if (typeof headless !== 'boolean') throw new Error('headless must be boolean or BROWSER_USE_HEADLESS must be 0 or 1')
  const { width = 1400, height = 900 } = config
  const home = join(env.DSH_HOME || join(homedir(), '.dsh'), 'browser-use')
  const mode = env.BROWSER_USE_SESSION_MODE ?? 'shared'
  if (!['shared', 'conversation', 'isolated'].includes(mode)) throw new Error('Playwright session mode must be shared, conversation or isolated.')
  const directMinimize = windowMode === 'native' && (platform === 'win32' || platform === 'darwin')
  const idleMs = directMinimize && mode === 'shared' ? Number(env.BROWSER_USE_NATIVE_IDLE_MS ?? 10_000) : 0
  if (!Number.isSafeInteger(idleMs) || idleMs < 0 || idleMs > 2_147_483_647) {
    throw new Error('BROWSER_USE_NATIVE_IDLE_MS must be an integer from 0 to 2147483647')
  }
  return {
    root: join(absolute('browser profile root', env.BROWSER_USE_USER_DATA_DIR ?? home), 'playwright'),
    downloadDir: env.BROWSER_USE_DOWNLOAD_DIR ?? join(home, 'downloads'),
    mode,
    native: windowMode === 'native',
    directMinimize, idleMs,
    minimizedViewport: directMinimize && platform === 'win32' ? { width, height } : undefined,
    options: {
      ...(executablePath ? { executablePath } : { channel: 'chrome' }), headless, chromiumSandbox: true,
      viewport: headless ? { width, height } : null,
      // Explicit geometry can override the browser's initial minimized state.
      args: directMinimize ? [] : ['--window-size=' + width + ',' + height],
      acceptDownloads: false, permissions: [], timeout: 25_000,
    },
  }
}

class Conversation {
  constructor(client, id) {
    this.client = client
    this.id = id
    this.tabs = new Map()
    this.pages = new Map()
    this.lifetime = new AbortController()
    this.lifetime.signal.addEventListener('abort', () => this.review?.close(), { once: true })
    this.tabQueue = Promise.resolve()
    this.tabTargets = new Map()
    this.backgroundPopups = new Set()
    this.host = client.acquire(this)
    this.ready = this.start()
    this.ready.catch(() => {})
  }

  adopt(page) {
    if (this.pages.has(page)) return this.pages.get(page)
    this.host.owners.set(page, this)
    const tab = createPage(page, this, this.client)
    // The opener's task window is known synchronously. A first CDP lookup
    // may already see a tab dragged into a different window.
    tab.windowId = this.windowId
    this.pages.set(page, tab)
    this.tabs.set(tab.id, tab)
    if (!this.active) this.setActive(tab)
    tab.onPage('popup', child => {
      if (this.host.detached.has(child)) return
      if (this.lifetime.signal.aborted) {
        void this.host.inOriginalWindow(child, tab.windowId).then(owned => {
          if (owned) return child.close()
        }).catch(() => {})
        return
      }
      const popup = this.adopt(child)
      if (this.active === tab) this.setActive(popup)
      else {
        // Chrome can activate a background opener's popup in its native tab strip.
        // Keep the logical selection until a later native switch or explicit select.
        this.backgroundPopups.add(popup)
        this.refreshNativeSelection()
      }
    })
    return tab
  }

  async closeOwnedTab(tab) {
    const { page } = tab
    if (page.isClosed() || this.host.detached.has(page)) return
    if (!this.client.settings.options.headless && !await this.host.inOriginalWindow(page, tab.windowId)) {
      this.host.detached.add(page)
      tab.relinquish()
      throw new Error('Tab moved or its window could not be verified. The page was left open.')
    }
    // Selection/attachment can have failed during the asynchronous window
    // check. Never close a page that has since been relinquished.
    if (this.pages.get(page) === tab && !this.host.detached.has(page)) await page.close()
  }

  remove(tab) {
    if (this.review?.info.tabId === tab.id) this.review.close()
    this.host.owners.delete(tab.page)
    this.pages.delete(tab.page)
    this.tabs.delete(tab.id)
    this.backgroundPopups.delete(tab)
    for (const [target, pageId] of this.tabTargets) if (pageId === tab.pageTargetId) this.tabTargets.delete(target)
    if (this.active === tab) {
      this.setActive([...this.tabs.values()].at(-1))
      this.followSelectionAfterClose = true
    }
    if (!this.active && !this.lifetime.signal.aborted) {
      // Chrome on macOS can stay alive after its last native window is closed.
      void this.client.close(this).catch(() => {})
    }
  }

  async start() {
    try {
      await this.host.ready
      // Even a cancelled join can be sharing a host with a user's window.
      // Record successful host startup before checking our own cancellation.
      this.context = this.host.context
      this.lifetime.signal.throwIfAborted()
      this.browserSession = this.host.session
      const page = await this.host.openWindow(this)
      await this.adopt(page).ready
      this.lifetime.signal.throwIfAborted()
    } catch (error) {
      this.lifetime.abort(error)
      // All waiters, including a concurrent handoff awaiting ready, must see
      // the original startup failure even when Chrome also fails to close.
      try { await this.release() } catch (cleanupError) {
        console.error('[dsh-browser-use-automation] Cleanup after browser startup failure also failed', cleanupError)
      }
      throw error
    }
  }

  target(id) {
    const tab = id === undefined ? this.active : this.tabs.get(id)
    if (!tab) throw new Error('unknown or closed browser tab')
    return tab
  }

  setActive(tab) {
    this.followSelectionAfterClose = false
    if (this.active === tab) return
    this.active?.interruptInput()
    this.active = tab
  }

  refreshNativeSelection() {
    if (this.nativeRefresh || !this.browserSession || this.lifetime.signal.aborted) return
    this.nativeRefresh = this.syncNativeSelection().catch(() => {}).finally(() => { this.nativeRefresh = undefined })
  }

  async selectedPageId() {
    const session = this.browserSession
    const { targetInfos } = await session.send('Target.getTargets', { filter: [{ type: 'tab' }] })
    let selected = targetInfos.filter(info => info.embedderData?.tabActive)
    if (selected.length > 1) {
      const inWindow = await Promise.all(selected.map(async info => {
        const bounds = await session.send('Browser.getWindowForTarget', { targetId: info.targetId }).catch(() => null)
        return bounds?.windowId === this.windowId
      }))
      selected = selected.filter((_, index) => inWindow[index])
    }
    // Older Chromium and multiple user-created windows may not identify a unique active tab.
    if (selected.length !== 1) return
    return this.pageIdForTab(selected[0].targetId)
  }

  async syncNativeSelection() {
    if (this.tabs.size < 2) { this.followSelectionAfterClose = false; return this.target() }
    const previous = this.active
    const guarded = [...this.backgroundPopups]
    const pageId = await this.selectedPageId()
    if (!pageId) return
    for (const tab of this.tabs.values()) {
      await tab.ready
      if (tab.pageTargetId === pageId) {
        if (this.active !== previous) return
        for (const popup of guarded) if (popup !== tab) this.backgroundPopups.delete(popup)
        if (this.followSelectionAfterClose || (!this.client.settings.options.headless && !this.backgroundPopups.has(tab))) {
          this.setActive(tab)
        }
        return tab
      }
    }
  }

  async pageIdForTab(targetId) {
    const session = this.browserSession
    let pageId = this.tabTargets.get(targetId)
    if (!pageId) {
      // A native tab and its Playwright Page have different target IDs. Resolve the
      // parent/child relationship once without relying on URLs, titles or page scripts.
      const { sessionId } = await session.send('Target.attachToTarget', { targetId })
      const linked = Promise.withResolvers()
      const receive = event => {
        if (event.sessionId !== sessionId) return
        const message = JSON.parse(event.message)
        if (message.method === 'Target.attachedToTarget' && message.params.targetInfo.type === 'page') {
          linked.resolve(message.params.targetInfo.targetId)
        } else if (message.id === 1) linked.resolve(undefined)
      }
      session.on('Target.receivedMessageFromTarget', receive)
      try {
        await session.send('Target.sendMessageToTarget', { sessionId, message: JSON.stringify({
          id: 1, method: 'Target.setAutoAttach',
          params: { autoAttach: true, waitForDebuggerOnStart: false, flatten: true, filter: [{ type: 'page' }] },
        }) })
        pageId = await untilAborted(linked.promise, AbortSignal.any([this.lifetime.signal, AbortSignal.timeout(2000)]))
      } finally {
        session.off('Target.receivedMessageFromTarget', receive)
        await session.send('Target.detachFromTarget', { sessionId }).catch(() => {})
      }
      if (pageId) this.tabTargets.set(targetId, pageId)
    }
    return pageId
  }

  async activate(tab, native, signal) {
    signal.throwIfAborted()
    if (native !== tab) {
      if (this.host.native) await this.host.native.select(this, tab, signal)
      else await tab.page.bringToFront()
    }
    this.backgroundPopups.delete(tab)
    this.setActive(this.target(tab.id))
    signal.throwIfAborted()
  }

  enqueue(signal, perform) {
    const task = this.tabQueue.then(() => {
      signal.throwIfAborted()
      this.assertAutomatable()
      if (this.host.native) return ensureMinimized(this).then(() => {
        signal.throwIfAborted()
        return perform()
      })
      return perform()
    })
    this.tabQueue = task.catch(() => {})
    return untilAborted(task, signal)
  }

  assertAutomatable() {
    if (this.review) throw new Error('Human review is pending. Wait for the reviewer to finish. Do not retry or close the browser.')
  }

  async handoff(tabId, signal) {
    if (!this.host.native && !this.client.settings.options.headless) throw new Error('Use the existing visible browser window for review.')
    return this.enqueue(signal, async () => {
      const tab = this.target(tabId)
      await tab.ready
      tab.ui.assertUnblocked()
      tab.checkPage('review')
      if (!/^https?:/i.test(tab.page.url())) throw new Error('Review requires an existing http(s) page.')
      if ([...this.tabs.values()].some(t => t.busy)) throw new Error('Wait for pending page operations to finish before review.')
      await this.activate(tab, await this.syncNativeSelection(), signal)
      if (this.host.native) return startNativeReview(this, tab, signal)
      const review = await startReview(tab, signal, () => {
        this.review = undefined
        tab.invalidateRefs()
      })
      this.review = review
      if (signal.aborted || this.tabs.get(tab.id) !== tab || !this.client.groups.has('basic')) {
        review.close()
        throw new Error('Review cancelled or tab closed')
      }
      return review.info
    })
  }

  async runPage(op, args, signal, job) {
    // A queued action must not outlive a dialog it encountered. An implicit
    // target can still change if an earlier queued call selects another tab.
    const tabAtArrival = this.target(args.tabId)
    const pendingAtArrival = tabAtArrival.pendingSignal
    let blockedAtArrival
    try { tabAtArrival.ui.assertUnblocked() } catch (error) {
      if (args.tabId !== undefined) throw error
      blockedAtArrival = error
    }
    const outcome = await this.enqueue(signal, async () => {
      const native = await this.syncNativeSelection()
      const tab = this.target(args.tabId)
      if (tab === tabAtArrival) pendingAtArrival.throwIfAborted()
      if (blockedAtArrival && tab === tabAtArrival) throw blockedAtArrival
      tab.ui.assertUnblocked()
      const pending = tab.pendingSignal
      const perform = async selected => {
        pending.throwIfAborted()
        tab.checkPage(op)
        await this.activate(tab, selected, signal)
        pending.throwIfAborted()
        if (this.host.native) return whileMinimized(this, tab, signal, active => tab.run(op, args, active, job))
        return tab.run(op, args, signal, job)
      }
      // A slow tab must not hold the conversation's selection lock. Reacquire
      // that lock and select the original target when its page queue is ready.
      const deferred = tab.deferUntilIdle(
        () => this.enqueue(signal, async () => perform(await this.syncNativeSelection())), signal, op,
      )
      if (deferred) return { deferred }
      return { value: await perform(native) }
    })
    return outcome.deferred ?? outcome.value
  }

  tabAction(action, id, first, signal) {
    return this.enqueue(signal, async () => {
      if (action === 'new' && !first) this.setActive(this.adopt(await this.host.newTab(this, signal)))
      else if (action === 'select') {
        const native = await this.syncNativeSelection()
        await this.activate(this.target(id), native, signal)
      } else if (action === 'close') {
        const tab = this.target(id)
        if (this.tabs.size === 1) this.adopt(await this.host.newTab(this, signal, true))
        signal.throwIfAborted()
        await this.closeOwnedTab(tab)
      }
      if (action === 'list' || action === 'close') {
        await Promise.all(this.host.routing)
        const native = await this.syncNativeSelection()
        // On older Chromium, explicitly select the fallback before reporting it.
        if (this.followSelectionAfterClose) await this.activate(this.target(), native, signal)
      }
      const tabs = await Promise.all([...this.tabs.values()].map(tab => tab.describe()))
      return { activeTabId: this.active?.id ?? '', tabs }
    })
  }

  async close(keepWarm) {
    this.lifetime.abort(new Error('conversation closed'))
    await this.ready.catch(() => {})
    await this.release(keepWarm)
  }

  async release(keepWarm = false) {
    const host = this.host
    if (!host.members.has(this)) return
    host.windows.delete(this.windowId)
    host.downloads?.cancel(this.id, 'conversation closed')
    // Stay registered until our own close events have drained. Otherwise the
    // last page's close listener could bypass the tool's warm reuse period.
    if (host.members.size === 1 && host.initialPage?.url() === 'about:blank') {
      const unused = host.initialPage
      host.initialPage = undefined
      await unused.close().catch(() => {})
    }
    await Promise.all([...this.tabs.values()].map(tab => this.closeOwnedTab(tab).catch(() => {})))
    host.members.delete(this)
    if (host.members.size || host.closed || host.closing) return
    if (!this.context || this.client.disposed) return host.close()
    return host.retireIfEmpty(keepWarm ? this.client.settings.idleMs : 0)
  }
}

export class PlaywrightClient {
  constructor(config, env = process.env) {
    this.settings = launchSettings(config, env)
    this.downloads = new DownloadStore(this.settings.downloadDir, env)
    this.hosts = new Map()
    this.conversations = new Map()
    this.closing = new Map()
    this.groups = new Set()
    this.disposed = false
  }

  acquire(conversation) {
    const { mode } = this.settings
    // An isolated profile may still have a user window after reset. Never
    // reconnect a subsequent conversation to that temporary profile.
    const key = mode === 'isolated' ? Symbol()
      : mode === 'shared' ? 'shared' : createHash('sha256').update(conversation.id).digest('hex')
    let host = this.hosts.get(key)
    if (!host || host.closing || host.closed) {
      const previous = host?.closing
      host = new BrowserHost(this, mode === 'isolated' ? '' : key, previous)
      this.hosts.set(key, host)
      host.onClosed = () => { if (this.hosts.get(key) === host) this.hosts.delete(key) }
    }
    host.cancelIdle()
    host.members.add(conversation)
    return host
  }

  capabilities() { return { files: this.groups.has('files'), requests: this.groups.has('requests') } }

  configureComponents(groups) {
    this.groups = new Set(groups)
    for (const conversation of this.conversations.values()) {
      if (!this.groups.has('basic')) conversation.review?.close()
      for (const tab of conversation.tabs.values()) tab.ui.setEnabled(this.capabilities())
    }
    if (!this.groups.has('files')) for (const host of this.hosts.values()) host.downloads?.cancel()
  }

  forget(conversation) {
    if (this.conversations.get(conversation.id) === conversation) this.conversations.delete(conversation.id)
  }

  isReady(id) {
    const conversation = this.conversations.get(id)
    return Boolean(conversation?.context && !conversation.lifetime.signal.aborted)
  }

  close(conversation, keepWarm = false) {
    this.forget(conversation)
    const closing = conversation.close(keepWarm).finally(() => {
      if (this.closing.get(conversation.id) === closing) this.closing.delete(conversation.id)
    })
    this.closing.set(conversation.id, closing)
    return closing
  }

  async call(op, args, signal, { hasDeadline = false } = {}) {
    // A lease's unload signal is not a deadline. Only registered tools carry
    // a budget that already covers startup, queueing and any human approval.
    if (!hasDeadline || !signal) {
      const deadline = AbortSignal.timeout(this.isReady(args.conversationId) ? 60_000 : 90_000)
      signal = signal ? AbortSignal.any([signal, deadline]) : deadline
    }
    const job = {}
    try {
      return await untilAborted(this.#dispatch(op, args, signal, job), signal)
    } catch (error) {
      if (op === 'eval' && signal.aborted && error === signal.reason && error?.name === 'TimeoutError') {
        throw new DOMException(job.scriptStarted
          ? 'TOOL_TIMEOUT: The overall deadline expired after the script was sent. It may still change the page. Do not repeat it. Check browser_use_state or use another tab.'
          : 'TOOL_TIMEOUT: The overall deadline expired before this script was sent. It did not run.', 'TimeoutError')
      }
      if (!job.inputProgress) throw error
      throw new Error(inputErrorMessage(error, job.inputProgress), { cause: error })
    }
  }

  async #dispatch(op, args, signal, job) {
    signal.throwIfAborted()
    const { component, conversationId: id, tabId, action } = args
    if (this.disposed) throw new Error('browser core is disposed')
    if (typeof id !== 'string' || !id.trim()) throw new Error('missing conversation ID')
    if (!this.groups.has(component) || !definitions[component]?.operations.includes(op)) throw new Error('browser component disabled or operation unavailable')
    if (['requests', 'respond', 'upload', 'prepareUpload'].includes(op) && !this.groups.has('requests')) throw new Error('webpage request-handling component disabled')
    if (op === 'downloads') return { downloads: this.downloads.list(id) }
    if (this.closing.has(id)) {
      await untilAborted(this.closing.get(id), signal)
      return this.#dispatch(op, args, signal, job)
    }
    let conversation = this.conversations.get(id)
    const first = !conversation
    if (op === 'review') {
      if (first) throw new Error('No existing browser tab to review')
      if (action === 'start') {
        await untilAborted(conversation.ready, signal)
        return conversation.handoff(tabId, AbortSignal.any([signal, conversation.lifetime.signal]))
      }
      const current = conversation.review
      if (!current) throw new Error('No pending browser review')
      if (action === 'pending') return { id: current.id }
      if (action !== 'cancel' || args.id !== current.id) throw new Error('Stale browser review')
      current.close()
      return { cancelled: true }
    }
    if (!['requests', 'respond', 'prepareUpload', 'upload'].includes(op)) conversation?.assertAutomatable()
    if (op === 'close' || op === 'reset') {
      if (conversation?.host.native && conversation.windowId !== undefined) await ensureMinimized(conversation)
      if (conversation) await this.close(conversation, op === 'close')
      return op === 'reset' ? { reset: true } : { closed: true }
    }
    if (op === 'tabs') {
      if (!['list', 'new', 'select', 'close'].includes(action)) throw new Error('invalid tab action')
      if (first && action === 'list') return { activeTabId: '', tabs: [] }
      if (['select', 'close'].includes(action) && (!tabId || first)) throw new Error('unknown or closed browser tab')
    }
    if (first) {
      if (tabId !== undefined) throw new Error('unknown or closed browser tab')
      if (op === 'requests') return { requests: [], audit: [] }
      if (['respond', 'upload', 'prepareUpload'].includes(op)) throw new Error('stale browser request')
      conversation = new Conversation(this, id)
      this.conversations.set(id, conversation)
      conversation.ready.catch(() => this.forget(conversation))
    }
    signal = AbortSignal.any([signal, conversation.lifetime.signal])
    await untilAborted(conversation.ready, signal)
    signal.throwIfAborted()
    if (op === 'tabs') return conversation.tabAction(action, tabId, first, signal)
    if (op === 'requests') {
      const result = { requests: [], audit: [] }
      for (const tab of tabId === undefined ? conversation.tabs.values() : [conversation.target(tabId)]) {
        const status = tab.ui.status()
        for (const key of ['requests', 'audit']) result[key].push(...status[key].map(item => ({ ...item, tabId: tab.id })))
      }
      return result
    }
    if (op === 'upload' || op === 'respond' || op === 'prepareUpload') {
      const tab = tabId === undefined ? [...conversation.tabs.values()].find(t => t.ui.status().requests.some(r => r.id === args.requestId)) : conversation.target(tabId)
      if (!tab) throw new Error('stale browser request')
      if (op === 'respond') return tab.ui.resolve(args.requestId, args.accept, args.value)
      if (op === 'prepareUpload') return { ...await tab.ui.prepareUpload(args.requestId), tabId: tab.id }
      return tab.ui.upload(args.requestId, args.paths, () => signal.throwIfAborted())
    }
    return conversation.runPage(op, args, signal, job)
  }

  dispose() {
    this.disposed = true
    for (const conversation of this.conversations.values()) this.close(conversation).catch(() => {})
    const pending = [...this.closing.values()]
    for (const host of this.hosts.values()) if (!host.members.size) pending.push(host.close())
    return Promise.allSettled(pending)
  }
}
