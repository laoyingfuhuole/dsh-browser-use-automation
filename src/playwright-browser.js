import { randomUUID } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { verifyInstallation } from './integrity.js'
import { launchNative, NativeWindows } from './native-window.js'

function installPageUI(trackNativeTabs) {
  const installed = Symbol.for('dsh-browser-use-automation.page-ui')
  if (window[installed]) return
  Object.defineProperty(window, installed, { value: true })
  if (trackNativeTabs && window === window.top) {
    const notify = event => { if (event.isTrusted) void window.__dshTabFocusChanged().catch(() => {}) }
    window.addEventListener('focus', notify)
    window.addEventListener('blur', notify)
  }
  Object.defineProperty(window, 'print', { value: () => { void window.__dshPageRequest('print').catch(() => {}) } })
  for (const name of ['showOpenFilePicker', 'showSaveFilePicker', 'showDirectoryPicker']) {
    if (typeof window[name] !== 'function') continue
    Object.defineProperty(window, name, { value: async () => {
      await window.__dshPageRequest('unsupported')
      throw new DOMException('File System Access pickers are unavailable', 'NotAllowedError')
    } })
  }
}

export async function launchSystemBrowser(chromium, { root, options, native }, profileKey) {
  // Never open a different browser's profile, even for custom Chrome installs.
  const profile = profileKey ? join(root, 'chrome', profileKey) : ''
  if (profile) mkdirSync(profile, { recursive: true, mode: 0o700 })
  try {
    return native ? await launchNative(chromium, profile, options) : await chromium.launchPersistentContext(profile, options)
  } catch (cause) {
    if (options.executablePath) {
      throw new Error('无法启动 BROWSER_USE_EXECUTABLE_PATH 指定的 Google Chrome。请检查路径和执行权限。' + cause.message, { cause })
    }
    const firstLine = cause.message.split('\n', 1)[0].replace(/^browserType\.launchPersistentContext: /, '')
    if (/^Chromium distribution 'chrome' is not found(?: at |$)/.test(firstLine)) {
      throw new Error('未找到 Google Chrome。请安装 Chrome，或用 BROWSER_USE_EXECUTABLE_PATH 指定 Chrome 可执行文件的绝对路径。', { cause })
    }
    throw new Error('无法启动 Google Chrome。请检查浏览器是否可运行以及插件专用资料目录是否被占用。' + cause.message, { cause })
  }
}

// A shared persistent context has a single download destination and emits events
// for every window. Route those events by Chromium identity before exposing them.
export class BrowserHost {
  constructor(client, profileKey, previousClose) {
    this.client = client
    this.members = new Set()
    this.windows = new Map()
    this.owners = new WeakMap()
    this.detached = new WeakSet()
    this.pageInfo = new WeakMap()
    this.routing = new Set()
    this.opening = new Set()
    this.abandoned = new Map()
    this.frames = new Map()
    this.creating = Promise.resolve()
    this.ready = Promise.resolve(previousClose).then(() => this.start(profileKey))
  }

  async start(profileKey) {
    verifyInstallation()
    const { options } = this.client.settings
    const { chromium } = await import('playwright-core')
    const context = await launchSystemBrowser(chromium, this.client.settings, profileKey)
    this.context = context
    // Only the launcher's initial blank tab is ours. Native starts with no window.
    if (!this.client.settings.native) this.initialPage = context.pages().find(page => page.url() === 'about:blank')
    context.once('close', () => {
      this.cancelIdle()
      this.closed = true
      this.downloads?.dispose()
      for (const member of this.members) {
        member.lifetime.abort(new Error('browser closed'))
        this.client.forget(member)
      }
      if (!this.closing) this.onClosed()
    })
    this.session = await context.browser().newBrowserCDPSession()
    if (options.executablePath) {
      // A custom path may be a launcher or a renamed binary. Check it once,
      // before creating a native window or visiting a user URL.
      const { product, userAgent } = await this.session.send('Browser.getVersion')
      if (!/^(?:Headless)?Chrome\//.test(product) || /\b(?:Edg|Edge|OPR)\//.test(userAgent)) {
        throw new Error('BROWSER_USE_EXECUTABLE_PATH 指定的浏览器不受支持。请使用 Google Chrome。')
      }
    }
    if (this.client.settings.native) {
      this.native = new NativeWindows(this)
      await this.native.start()
    }
    this.downloads = await this.client.downloads.attach(this.session,
      frameId => this.owners.get(this.frames.get(frameId))?.id, () => this.client.groups.has('files'))
    for (const page of context.pages()) this.watchPage(page)
    context.on('page', page => {
      this.watchPage(page)
      // A marked page is adopted explicitly after its creation is verified.
      if (this.handleMarker(page)) return
      const pending = this.route(page).catch(() => {})
      this.routing.add(pending)
      pending.finally(() => this.routing.delete(pending))
    })
    await context.exposeBinding('__dshPageRequest', async ({ page, frame }, kind) => {
      if (!['print', 'unsupported'].includes(kind)) return
      const owner = this.owners.get(page) ?? await this.route(page)
      owner?.pages.get(page)?.ui.add(kind, { url: frame.url().slice(0, 2048), message: kind === 'print' ? '网页请求打印，请使用 browser_use_pdf。' : '不支持文件系统选择器。' }, undefined, frame)
    })
    if (!options.headless) {
      await context.exposeBinding('__dshTabFocusChanged', ({ page, frame }) => {
        const owner = this.owners.get(page)
        if (frame === page.mainFrame() && owner?.tabs.size > 1) owner.refreshNativeSelection()
      })
    }
    await context.addInitScript(installPageUI, !options.headless)
    if (this.initialPage?.url() === 'about:blank') await this.initialPage.evaluate(installPageUI, !options.headless)
  }

  watchPage(page) {
    // An independent window can predate the last conversation's release, or
    // appear during warm reuse. Its last tab must be able to retire the host.
    this.cancelIdle()
    page.once('close', () => {
      if (!this.members.size) void this.retireIfEmpty().catch(() => {})
    })
  }

  async retireIfEmpty(grace = 0) {
    if (this.closed || this.closing || this.members.size || this.context.pages().length) return
    if (grace) this.park(grace)
    else await this.close()
  }

  inspect(page) {
    if (!this.pageInfo.has(page)) {
      const info = (async () => {
        const session = await this.context.newCDPSession(page)
        try {
          const [{ targetInfo }, { windowId }] = await Promise.all([
            session.send('Target.getTargetInfo'), session.send('Browser.getWindowForTarget'),
          ])
          return { targetId: targetInfo.targetId, windowId }
        } finally { await session.detach().catch(() => {}) }
      })()
      this.pageInfo.set(page, info)
    }
    return this.pageInfo.get(page)
  }

  async route(page) {
    if (this.detached.has(page)) return
    const { windowId } = await this.inspect(page)
    // A site may request a popup window of its own. The opener retains ownership.
    const opener = await page.opener()
    const owner = this.owners.get(page) ?? this.owners.get(opener) ?? this.windows.get(windowId)
    if (!page.isClosed() && !this.detached.has(page) && owner && !owner.lifetime.signal.aborted) {
      owner.adopt(page)
      return owner
    }
  }

  async inOriginalWindow(page, expectedWindowId) {
    // Both the first observation and a fresh lookup must agree with the
    // task's window. A moved tab keeps its target ID.
    try {
      const { targetId, windowId } = await this.inspect(page)
      if (!Number.isInteger(expectedWindowId) || windowId !== expectedWindowId) return false
      const current = await this.session.send('Browser.getWindowForTarget', { targetId })
      return current.windowId === expectedWindowId
    } catch { return false }
  }

  createInOrder(operation) {
    const result = this.creating.then(operation)
    this.creating = result.catch(() => {})
    return result
  }

  handleMarker(page) {
    const url = page.url()
    if (!this.opening.has(url) && !this.abandoned.has(url)) return false
    // Bindings and popup callbacks can arrive while selection is provisional.
    this.detached.add(page)
    if (this.opening.has(url)) return true
    const windowId = this.abandoned.get(url)
    this.abandoned.delete(url)
    void this.closeMarkedPage(page, url, windowId).catch(() => {})
    return true
  }

  async closeMarkedPage(page, url, windowId) {
    if (page.url() !== url) return
    if (windowId !== undefined && !await this.inOriginalWindow(page, windowId)) return
    if (page.url() === url) await page.close()
  }

  // Correlate both halves of creation, including a page event arriving after
  // a timeout. Never sweep unrelated about:blank pages or a navigated draft.
  async createMarkedPage(create, verify, timeout = 5000, windowId) {
    const url = 'about:blank#' + randomUUID()
    this.opening.add(url)
    let page
    try {
      const arrival = this.context.waitForEvent('page', { predicate: p => p.url() === url, timeout })
      const [opened, result] = await Promise.all([arrival, create(url)])
      page = opened
      await verify(page, result, url)
      await page.evaluate(marker => {
        if (location.href !== marker) throw new Error('Page changed during Chrome startup')
        history.replaceState(null, '', 'about:blank')
      }, url)
      this.detached.delete(page)
      return page
    } catch (error) {
      page ??= this.context.pages().find(p => p.url() === url)
      if (page) {
        this.detached.add(page)
        await this.closeMarkedPage(page, url, windowId).catch(() => {})
      } else {
        // Bound memory even if the browser never created the requested tab.
        if (this.abandoned.size >= 64) this.abandoned.delete(this.abandoned.keys().next().value)
        this.abandoned.set(url, windowId)
      }
      throw error
    } finally {
      this.opening.delete(url)
    }
  }

  openWindow(owner) {
    return this.createInOrder(() => this.allocateWindow(owner))
  }

  async allocateWindow(owner) {
    let page = this.initialPage
    this.initialPage = undefined
    if (this.client.settings.directMinimize) {
      page = await this.native.createMinimizedWindow()
    } else if (!page || page.isClosed() || page.url() !== 'about:blank') {
      page = await this.createMarkedPage(url => this.session.send('Target.createTarget', {
        url, newWindow: true,
        ...this.native ? { windowState: 'minimized', focus: false, background: true } : {},
      }), async (candidate, created) => {
        if ((await this.inspect(candidate)).targetId !== created.targetId) throw new Error('Browser window identity changed')
      }, 10000)
    }
    const { windowId } = await this.inspect(page)
    this.windows.delete(owner.windowId)
    owner.windowId = windowId
    this.windows.set(windowId, owner)
    return page
  }

  async newTab(owner, signal, replacingLast = false) {
    if (this.native) return this.createInOrder(() => this.native.newTab(owner, signal))
    // With a single window use Chrome's native new-tab command. This also works
    // on sandboxed documents and while a synchronous dialog blocks the renderer.
    const native = await this.createInOrder(async () => {
      signal.throwIfAborted()
      if (this.members.size !== 1 || !this.context.pages().every(page => owner.pages.has(page))) return
      const page = await this.context.newPage()
      if (!signal.aborted && (await this.inspect(page)).windowId === owner.windowId) return page
      if (this.client.settings.options.headless || await this.inOriginalWindow(page, owner.windowId)) {
        if (page.url() === 'about:blank') await page.close()
      }
      signal.throwIfAborted()
    })
    if (native) return native
    signal.throwIfAborted()
    // Target.createTarget without newWindow chooses Chrome's most recent window.
    // Open from the correct page's isolated world. The unique fragment identifies
    // our tab even if a person or another conversation opens a tab concurrently.
    let source
    for (const tab of new Set([owner.target(), ...owner.tabs.values()])) {
      if ((await this.inspect(tab.page)).windowId !== owner.windowId) continue
      try { tab.ui.assertUnblocked() } catch { continue }
      source = tab
      break
    }
    if (!source) {
      if (replacingLast) return this.openWindow(owner)
      throw new Error('Resolve the pending browser request before creating a tab in this window')
    }
    return this.createMarkedPage(marker => source.openBlank(marker, signal), async page => {
      signal.throwIfAborted()
      if ((await this.inspect(page)).windowId !== owner.windowId) throw new Error('Chrome opened the tab outside its conversation window')
    }, 5000, owner.windowId)
  }

  async trackFrames(page, session) {
    const record = id => { if (!page.isClosed()) this.frames.set(id, page) }
    const visit = node => {
      record(node.frame.id)
      for (const child of node.childFrames ?? []) visit(child)
    }
    const watch = async target => {
      target.on('Page.frameAttached', event => record(event.frameId))
      target.on('Page.frameNavigated', event => record(event.frame.id))
      target.on('Page.frameDetached', event => {
        if (event.reason !== 'swap') this.frames.delete(event.frameId)
      })
      await target.send('Page.enable')
      visit((await target.send('Page.getFrameTree')).frameTree)
    }
    // A cross-site iframe has its own renderer. Its nested frames do not appear
    // in the top page's CDP tree, but their downloads still carry those frame IDs.
    const attached = new WeakSet()
    const attachChild = async frame => {
      if (frame === page.mainFrame() || frame.isDetached() || page.isClosed() || attached.has(frame)) return
      attached.add(frame)
      try {
        const child = await this.context.newCDPSession(frame)
        child.once('close', () => attached.delete(frame))
        await watch(child)
      } catch {
        // Same-process children share a watched session; process swaps may retry.
        attached.delete(frame)
      }
    }
    page.on('framenavigated', attachChild)
    page.once('close', () => {
      for (const [id, source] of this.frames) if (source === page) this.frames.delete(id)
    })
    await Promise.all([watch(session), ...page.frames().map(attachChild)])
  }

  cancelIdle() {
    clearTimeout(this.idleTimer)
    this.idleTimer = undefined
  }

  park(ms) {
    this.cancelIdle()
    this.idleTimer = setTimeout(() => {
      this.idleTimer = undefined
      void this.retireIfEmpty().catch(() => {})
    }, ms)
    this.idleTimer.unref()
  }

  close() {
    this.cancelIdle()
    this.closing ??= this.ready.catch(() => {}).then(async () => {
      await this.native?.dispose()
      await this.context?.close()
    }).finally(() => this.onClosed())
    return this.closing
  }
}
