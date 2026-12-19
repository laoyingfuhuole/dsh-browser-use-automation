import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { setTimeout as wait } from 'node:timers/promises'

const helperPath = fileURLToPath(new URL('./window-helper/', import.meta.url))
const pauseMessage = 'Native browser is open for manual use. Minimize the original window before automation can continue. Inspect the page before retrying.'

// A persistent Playwright launch normally opens about:blank before returning.
// Take responsibility for the initial profile and pipe to avoid that first focus grab.
export async function launchNative(chromium, profile, options) {
  const directory = profile || mkdtempSync(join(tmpdir(), 'dsh-native-'))
  const clean = () => { if (!profile) rmSync(directory, { recursive: true, force: true, maxRetries: 3 }) }
  try {
    const context = await chromium.launchPersistentContext(directory, {
      ...options, ignoreDefaultArgs: true,
      args: [
        '--user-data-dir=' + directory, '--remote-debugging-pipe', '--no-startup-window',
        '--enable-unsafe-extension-debugging', '--enable-automation',
        '--no-first-run', '--no-default-browser-check', '--disable-default-apps',
        '--disable-background-networking', '--disable-sync', '--disable-search-engine-choice-screen',
        '--disable-background-timer-throttling', '--disable-backgrounding-occluded-windows',
        '--disable-renderer-backgrounding', '--disable-back-forward-cache',
        '--password-store=basic', '--use-mock-keychain', ...options.args,
      ],
    })
    if (!profile) context.once('close', () => { try { clean() } catch {} })
    return context
  } catch (error) {
    clean()
    throw error
  }
}

export async function ensureMinimized(owner, tab) {
  const result = tab
    ? await owner.browserSession.send('Browser.getWindowForTarget', { targetId: tab.pageTargetId })
    : await owner.browserSession.send('Browser.getWindowBounds', { windowId: owner.windowId })
  if (result.bounds.windowState !== 'minimized' || (tab && result.windowId !== owner.windowId)) {
    for (const page of owner.tabs.values()) page.invalidateRefs()
    throw new Error(pauseMessage)
  }
}

// During a long operation an external restore must interrupt the current job,
// including actions still waiting for their tab. No polling on idle windows.
export async function whileMinimized(owner, tab, signal, run) {
  await ensureMinimized(owner, tab)
  signal.throwIfAborted()
  const interrupt = new AbortController()
  let checking = false
  const timer = setInterval(async () => {
    if (checking) return
    checking = true
    try { await ensureMinimized(owner, tab) } catch (error) { interrupt.abort(error) }
    finally { checking = false }
  }, 100)
  timer.unref()
  try { return await run(AbortSignal.any([signal, interrupt.signal])) }
  finally { clearInterval(timer) }
}

export class NativeWindows {
  constructor(host) { this.host = host }

  async start() {
    if (this.host.context.pages().length) throw new Error('Native browser unexpectedly opened a startup page.')
    // The first configured channel may not be the browser Playwright launched
    // (Chrome -> Edge fallback, or an explicit executable). Check once per host.
    this.windowsEdge = false
    if (this.host.client.settings.minimizedViewport) {
      const { userAgent, product } = await this.host.session.send('Browser.getVersion')
      this.windowsEdge = /\bEdg(?:e)?\//i.test(userAgent + ' ' + product)
    }
    // The pipe is private to Playwright. Never enable a remote-debugging port.
    try {
      const { id } = await this.host.session.send('Extensions.loadUnpacked', { path: helperPath })
      this.id = id
      this.url = 'chrome-extension://' + id + '/worker.js'
      await this.worker()
    } catch (cause) {
      throw new Error('Native window helper unavailable. Check Chrome extension policy or use BROWSER_USE_WINDOW_MODE=headless. ' + cause.message, { cause })
    }
  }

  async worker() {
    const match = worker => worker.url() === this.url
    return this.host.context.serviceWorkers().find(match)
      ?? this.host.context.waitForEvent('serviceworker', { predicate: match, timeout: 4000 })
  }

  async dispose() {
    if (this.id) await this.host.session.send('Extensions.uninstall', { id: this.id }).catch(() => {})
  }

  // A never-restored Windows window has no presented surface. Replay only a
  // complete viewport layer. Never guess at compositing, clipping or z-order.
  async captureViewport(tab, signal) {
    const { page } = tab
    const session = await page.context().newCDPSession(page)
    const detach = () => session.detach().catch(() => {})
    signal.addEventListener('abort', detach, { once: true })
    const unavailable = 'Cannot verify a complete minimized Windows screenshot. Use browser_use_snapshot or browser_use_read, or choose headless mode for screenshots.'
    try {
      signal.throwIfAborted()
      const { frameTree } = await session.send('Page.getFrameTree')
      if (frameTree.childFrames?.length || page.frames().length !== 1) throw new Error(unavailable)
      const { executionContextId } = await session.send('Page.createIsolatedWorld', {
        frameId: frameTree.frame.id, worldName: 'dsh-capture',
      })
      let layers
      session.on('LayerTree.layerTreeDidChange', event => { layers = event.layers })
      await session.send('LayerTree.enable')
      // A static page need not emit a tree on enable. Trigger a compositor
      // update, disabling paint diagnostics before sampling the actual layer.
      await session.send('DOM.enable')
      await session.send('Overlay.enable')
      await session.send('Overlay.setShowPaintRects', { result: true })
      await session.send('Overlay.setShowPaintRects', { result: false })
      await session.send('Overlay.disable')
      const { result } = await session.send('Runtime.evaluate', {
        contextId: executionContextId, awaitPromise: true, returnByValue: true,
        expression: 'new Promise(done => requestAnimationFrame(() => requestAnimationFrame(() => done(devicePixelRatio))))',
      })
      const { cssVisualViewport: view } = await session.send('Page.getLayoutMetrics')
      const content = layers?.filter(l => l.drawsContent && l.width && l.height)
      const layer = content?.[0]
      if (content?.length !== 1 || layer.transform || layer.offsetX || layer.offsetY ||
          view.pageX || view.pageY || view.scale !== 1 ||
          layer.width !== Math.round(view.clientWidth * result.value) ||
          layer.height !== Math.round(view.clientHeight * result.value) ||
          layer.width * layer.height > 8_000_000) throw new Error(unavailable)
      const snapshot = await session.send('LayerTree.makeSnapshot', { layerId: layer.layerId })
      let image
      try { image = await session.send('LayerTree.replaySnapshot', snapshot) }
      finally { await session.send('LayerTree.releaseSnapshot', snapshot).catch(() => {}) }
      if (!image.dataURL.startsWith('data:image/png;base64,') || page.frames().length !== 1) throw new Error(unavailable)
      const worker = await this.worker()
      signal.throwIfAborted()
      // Decode in our own extension worker. No pixels enter the website's JS.
      const base64 = await worker.evaluate(async ({ data, width, height }) => {
        const bytes = Uint8Array.from(atob(data), c => c.charCodeAt(0))
        const bitmap = await createImageBitmap(new Blob([bytes], { type: 'image/png' }))
        const canvas = new OffscreenCanvas(width, height)
        try {
          if (bitmap.width !== width || bitmap.height !== height) throw new Error('Unexpected native snapshot dimensions')
          const ctx = canvas.getContext('2d')
          ctx.fillStyle = 'white'
          ctx.fillRect(0, 0, width, height)
          ctx.drawImage(bitmap, 0, 0)
        } finally { bitmap.close() }
        const jpeg = await canvas.convertToBlob({ type: 'image/jpeg', quality: 0.8 })
        if (jpeg.type !== 'image/jpeg') throw new Error('JPEG encoder unavailable')
        return new Promise((resolve, reject) => {
          const reader = new FileReader()
          reader.onload = () => resolve(reader.result.split(',')[1])
          reader.onerror = () => reject(reader.error)
          reader.readAsDataURL(jpeg)
        })
      }, { data: image.dataURL.slice(22), width: layer.width, height: layer.height })
      return { base64, mime: 'image/jpeg' }
    } finally {
      signal.removeEventListener('abort', detach)
      await detach()
    }
  }

  // On Windows a window created minimized can have no usable content area until
  // its first restore. Size just the renderer, never the desktop window.
  async prepareViewport(owner, tab, session, size) {
    const { cssVisualViewport: view } = await session.send('Page.getLayoutMetrics')
    if (view.clientWidth >= 200 && view.clientHeight >= 120) return
    await ensureMinimized(owner, tab)
    await session.send('Emulation.setDeviceMetricsOverride', {
      ...size, deviceScaleFactor: 0, mobile: false,
    })
    // One watcher per affected window, retired on first restore or last close.
    if (!owner.viewportOverrides) {
      const pending = new Map()
      let checking = false
      const timer = setInterval(async () => {
        if (checking) return
        checking = true
        try {
          const { bounds } = await owner.browserSession.send('Browser.getWindowBounds', { windowId: owner.windowId })
          if (bounds.windowState === 'minimized') return
          await Promise.all([...pending].map(async ([page, cdp]) => {
            await cdp.send('Emulation.clearDeviceMetricsOverride')
            page.invalidateRefs()
            pending.delete(page)
          }))
          if (!pending.size) stop()
        } catch { /* A closing tab removes its own entry. Retry any remaining pages. */ }
        finally { checking = false }
      }, 300)
      timer.unref()
      function stop() {
        clearInterval(timer)
        owner.lifetime.signal.removeEventListener('abort', stop)
        if (owner.viewportOverrides?.pending === pending) owner.viewportOverrides = undefined
      }
      owner.viewportOverrides = { pending, stop }
      owner.lifetime.signal.addEventListener('abort', stop, { once: true })
    }
    const { pending, stop } = owner.viewportOverrides
    pending.set(tab, session)
    const remove = () => {
      pending.delete(tab)
      if (!pending.size) stop()
    }
    if (tab.page.isClosed() || owner.lifetime.signal.aborted) remove()
    else tab.page.once('close', remove)
  }

  // Edge can restore a new window after its creation callback already reported
  // "minimized". Only the unclaimed, single-tab startup window may be corrected.
  // Never run this during navigation, a tool call on an existing page or review.
  async settleEdgeWindow(worker, page, url, windowId, targetId) {
    const deadline = performance.now() + 1200
    let stableSince
    let corrected = false
    do {
      const [actual, state] = await Promise.all([
        this.host.session.send('Browser.getWindowForTarget', { targetId }),
        worker.evaluate(async id => {
          const w = await chrome.windows.get(id, { populate: true })
          return { state: w.state, focused: w.focused, single: w.tabs?.length === 1 }
        }, windowId),
      ])
      if (page.url() !== url || actual.windowId !== windowId || !state.single) {
        throw new Error('Native window identity changed during Edge startup')
      }
      const current = actual.bounds.windowState
      if (current === 'minimized' && state.state === 'minimized' && !state.focused) {
        stableSince ??= performance.now()
        if (performance.now() - stableSince >= 250) return
      } else {
        stableSince = undefined
        if (![current, state.state].every(s => s === 'normal' || s === 'minimized')) break
        if (current === 'normal' && !corrected) {
          corrected = true
          await this.host.session.send('Browser.setWindowBounds', { windowId, bounds: { windowState: 'minimized' } })
        }
      }
      await wait(25)
    } while (performance.now() < deadline)
    throw new Error('Edge did not stay minimized. Use Chrome or BROWSER_USE_WINDOW_MODE=headless.')
  }

  async createMinimizedWindow() {
    const worker = await this.worker()
    const url = 'about:blank#' + randomUUID()
    const arrival = this.host.context.waitForEvent('page', { predicate: page => page.url() === url, timeout: 5000 })
    // On macOS, "focused: false" selects a different Chrome show path which
    // can ignore the minimized state. Only request inactive creation on Windows Edge.
    const [page, created] = await Promise.all([arrival, worker.evaluate(async options => {
      const w = await chrome.windows.create(options)
      return { id: w.id, state: w.state, focused: w.focused }
    }, { url, type: 'normal', state: 'minimized', ...this.windowsEdge ? { focused: false } : {} })])
    try {
      const { windowId, targetId } = await this.host.inspect(page)
      if (windowId !== created.id) throw new Error('Native window identity changed')
      if (this.windowsEdge) {
        await this.settleEdgeWindow(worker, page, url, windowId, targetId)
        await page.evaluate(marker => {
          if (location.href !== marker) throw new Error('Page changed during Edge startup')
          history.replaceState(null, '', 'about:blank')
        }, url)
        return page
      }
      // The extension callback can precede the OS minimize notification.
      // Wait for the existing window. Never create a second one or force focus.
      let state = created
      const deadline = performance.now() + 1000
      while (state.state !== 'minimized' && !state.focused && performance.now() < deadline) {
        await wait(25)
        state = await worker.evaluate(async id => {
          const w = await chrome.windows.get(id)
          return { state: w.state, focused: w.focused }
        }, created.id)
      }
      if (state.focused || state.state !== 'minimized' || page.url() !== url) {
        throw new Error('Chrome did not start minimized. Use headless mode to avoid native windows.')
      }
      await page.evaluate(() => history.replaceState(null, '', 'about:blank'))
      return page
    } catch (error) {
      if (page.url() === url) await page.close().catch(() => {})
      throw error
    }
  }

  async newTab(owner, signal) {
    signal.throwIfAborted()
    await ensureMinimized(owner)
    const worker = await this.worker()
    signal.throwIfAborted()
    const url = 'about:blank#' + randomUUID()
    const arrival = this.host.context.waitForEvent('page', { predicate: page => page.url() === url, timeout: 5000 })
    const [page, id] = await Promise.all([arrival, worker.evaluate(async ({ windowId, url }) => {
      if ((await chrome.windows.get(windowId)).state !== 'minimized') throw new Error('Window restored during tab creation')
      return (await chrome.tabs.create({ windowId, active: false, url })).id
    }, { windowId: owner.windowId, url })])
    const tab = owner.adopt(page)
    await tab.ready
    tab.nativeId = id
    await this.select(owner, tab, signal)
    signal.throwIfAborted()
    if (page.url() === url) await page.evaluate(() => history.replaceState(null, '', 'about:blank'))
    return page
  }

  async select(owner, tab, signal) {
    await tab.ready
    await ensureMinimized(owner, tab)
    const worker = await this.worker()
    // Resolve existing tabs (including website-created tabs) by their Chromium
    // target and strip position, never by a possibly duplicated URL or title.
    let index
    if (tab.nativeId === undefined) {
      const { targetInfos } = await owner.browserSession.send('Target.getTargets', { filter: [{ type: 'tab' }] })
      for (const info of targetInfos) {
        if (await owner.pageIdForTab(info.targetId) !== tab.pageTargetId) continue
        index = info.embedderData?.tabStripIndex
        break
      }
      if (!Number.isInteger(index) || index < 0) throw new Error('Could not identify the native tab')
    }
    signal.throwIfAborted()
    const id = await worker.evaluate(async ({ windowId, id, index }) => {
      const target = id === undefined ? (await chrome.tabs.query({ windowId, index }))[0] : await chrome.tabs.get(id)
      if (!target || target.windowId !== windowId || (await chrome.windows.get(windowId)).state !== 'minimized') {
        throw new Error('Native window or tab changed')
      }
      await chrome.tabs.update(target.id, { active: true })
      return target.id
    }, { windowId: owner.windowId, id: tab.nativeId, index })
    if (await owner.syncNativeSelection() !== tab) throw new Error('Could not verify native tab selection. Inspect tabs before continuing.')
    tab.nativeId = id
  }
}

// The window may stay in the background for an arbitrary time. Simply changing
// applications does not end review. Observe an actual restore/minimize cycle.
export async function startNativeReview(owner, tab, signal) {
  const { title } = await tab.describe()
  await ensureMinimized(owner, tab)
  signal.throwIfAborted()
  const info = { native: true, tabId: tab.id, title }
  let restored = false
  let checking = false
  const review = {
    id: randomUUID(), info,
    close() {
      clearInterval(timer)
      if (owner.review !== review) return
      owner.review = undefined
      for (const page of owner.tabs.values()) page.invalidateRefs()
    },
  }
  const timer = setInterval(async () => {
    if (checking) return
    checking = true
    try {
      const { bounds } = await owner.browserSession.send('Browser.getWindowBounds', { windowId: owner.windowId })
      if (bounds.windowState !== 'minimized') restored = true
      else if (restored) review.close()
    } catch { /* Browser and tab close events dispose the review. */ }
    finally { checking = false }
  }, 400)
  timer.unref()
  owner.review = review
  return info
}
