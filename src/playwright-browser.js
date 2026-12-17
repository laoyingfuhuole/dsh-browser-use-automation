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

export async function launchSystemBrowser(chromium, { root, channels, options, native }, profileKey) {
  for (const channel of channels) {
    const profile = profileKey ? join(root, channel, profileKey) : ''
    if (profile) mkdirSync(profile, { recursive: true, mode: 0o700 })
    try {
      const launch = options.executablePath ? options : { ...options, channel }
      return native ? await launchNative(chromium, profile, launch) : await chromium.launchPersistentContext(profile, launch)
    } catch (cause) {
      // Only Playwright's channel lookup failure permits a fallback. A launch
      // crash or locked profile must surface even if a different browser exists.
      const firstLine = cause.message.split('\n', 1)[0].replace(/^browserType\.launchPersistentContext: /, '')
      const missing = `Chromium distribution '${channel}' is not found`
      if (!options.executablePath && (firstLine === missing || firstLine.startsWith(missing + ' at '))) {
        if (channel !== channels.at(-1)) continue
        const browser = channels.length > 1 ? 'Google Chrome 或 Microsoft Edge' : channel === 'chrome' ? 'Google Chrome' : 'Microsoft Edge'
        throw new Error('未找到 ' + browser + '。请安装浏览器，或用 BROWSER_USE_EXECUTABLE_PATH 指定可执行文件的绝对路径。', { cause })
      }
      if (options.executablePath) {
        throw new Error('无法启动 BROWSER_USE_EXECUTABLE_PATH 指定的浏览器。请检查路径和执行权限。' + cause.message, { cause })
      }
      throw new Error('Could not start ' + (options.executablePath || channel) + ' for Playwright. Check that the browser is installed and its plugin profile is available. ' + cause.message, { cause })
    }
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
    this.pageInfo = new WeakMap()
    this.routing = new Set()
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
    if (this.client.settings.native) {
      this.native = new NativeWindows(this)
      await this.native.start()
    }
    this.downloads = await this.client.downloads.attach(this.session,
      frameId => this.owners.get(this.frames.get(frameId))?.id, () => this.client.groups.has('files'))
    context.on('page', page => {
      // A person can open a new window from the Dock while the host is idle.
      // Never close that window just because the last automation timer expires.
      if (this.idleTimer) this.cancelIdle()
      if (this.client.settings.idleMs && !this.members.size) {
        page.once('close', () => {
          if (!this.closed && !this.closing && !this.members.size && !context.pages().length) {
            void this.close().catch(() => {})
          }
        })
      }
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
    this.initialPage = context.pages().find(page => page.url() === 'about:blank')
    if (this.initialPage) await this.initialPage.evaluate(installPageUI, !options.headless)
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
    const { windowId } = await this.inspect(page)
    // A site may request a popup window of its own. The opener retains ownership.
    const opener = await page.opener()
    const owner = this.owners.get(page) ?? this.owners.get(opener) ?? this.windows.get(windowId)
    if (!page.isClosed() && owner && !owner.lifetime.signal.aborted) {
      owner.adopt(page)
      return owner
    }
  }

  createInOrder(operation) {
    const result = this.creating.then(operation)
    this.creating = result.catch(() => {})
    return result
  }

  openWindow(owner) {
    return this.createInOrder(() => this.allocateWindow(owner))
  }

  async allocateWindow(owner) {
    let page = this.initialPage
    this.initialPage = undefined
    if (this.client.settings.directMinimize) {
      page = await this.native.createMinimizedWindow()
    } else if (!page || page.isClosed()) {
      const created = this.session.send('Target.createTarget', {
        url: 'about:blank', newWindow: true,
        ...this.native ? { windowState: 'minimized', focus: false, background: true } : {},
      })
      const arrival = this.context.waitForEvent('page', { timeout: 10000, predicate: async candidate => {
        const info = await this.inspect(candidate).catch(() => null)
        return info?.targetId === (await created).targetId
      } })
      const [opened] = await Promise.all([arrival, created])
      page = opened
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
      await page.close()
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
    const marker = 'about:blank#' + randomUUID()
    const arrival = this.context.waitForEvent('page', {
      predicate: page => page.url() === marker, timeout: 5000,
    })
    const [page] = await Promise.all([arrival, source.openBlank(marker, signal)])
    try {
      signal.throwIfAborted()
      if ((await this.inspect(page)).windowId !== owner.windowId) throw new Error('Chrome opened the tab outside its conversation window')
      await page.evaluate(() => history.replaceState(null, '', 'about:blank'))
      return page
    } catch (error) {
      await page.close().catch(() => {})
      throw error
    }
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
      if (!this.members.size && !this.closed && !this.context.pages().length) void this.close().catch(() => {})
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
