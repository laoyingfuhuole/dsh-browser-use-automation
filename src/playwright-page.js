import { randomUUID } from 'node:crypto'
import { setTimeout as sleep } from 'node:timers/promises'
import shared from '../host/page-actions.cjs'
import native from '../host/native-ui.cjs'

export function untilAborted(promise, signal) {
  return new Promise((resolve, reject) => {
    const cancel = () => reject(signal.reason)
    signal.addEventListener('abort', cancel, { once: true })
    if (signal.aborted) cancel()
    Promise.resolve(promise).then(resolve, reject).finally(() => signal.removeEventListener('abort', cancel))
  })
}

async function focusedFrame(page) {
  let frame = page.mainFrame()
  for (;;) {
    const handle = await frame.evaluateHandle(() => {
      let el = document.activeElement
      while (el?.shadowRoot?.activeElement) el = el.shadowRoot.activeElement
      return el?.matches('frame,iframe') ? el : null
    })
    let child
    try { child = await handle.asElement()?.contentFrame() } finally { await handle.dispose() }
    if (!child) return frame
    frame = child
  }
}

export function createPage(page, conversation, client) {
  const id = randomUUID()
  const lifetime = new AbortController()
  let version = 0
  let active
  let queue = Promise.resolve()
  let deferred
  let session
  let actions
  const assertLive = () => lifetime.signal.throwIfAborted()
  const assertOperation = () => { assertLive(); active?.signal.throwIfAborted() }
  const send = (method, params) => session.send(method, params)
  const whileLive = operation => { assertLive(); return operation() }
  const ui = native.createNativeUI({
    contents: { printToPDF: options => page.pdf(options) },
    version: () => version, assertLive, assertOperation, whileLive,
    interrupt: detail => active?.interrupt.abort(new Error(detail)),
    command: (method, params, guard) => { assertLive(); guard?.(); return send(method, params) },
    directory: client.downloads.root, remainingDiskBudget: () => client.downloads.available(),
    enabled: client.capabilities(),
  })
  async function assertInputTab() {
    if (conversation.tabs.size < 2) return
    const selected = await conversation.syncNativeSelection()
    assertOperation()
    if (conversation.active !== tab || (selected && selected !== tab)) {
      throw new Error('Selected tab changed during input. Inspect the field before continuing.')
    }
  }
  async function sendAction(method, params) {
    // A matching mouse release still belongs to the tab that received the press.
    if (method === 'Input.insertText' || (method === 'Input.dispatchMouseEvent' && params.type !== 'mouseReleased')) {
      await assertInputTab()
      assertOperation()
    }
    return send(method, params)
  }
  actions = shared.createPageActions({
    id, versionOf: () => version, currentJob: () => active,
    assertLive, assertOperation, whileLive, send: sendAction, beforeKeyDown: assertInputTab,
    cdp: async (method, params = {}) => { assertOperation(); const value = await sendAction(method, params); assertOperation(); return value },
    delay: ms => sleep(ms, undefined, { signal: active.signal }),
    focusedFrame: () => focusedFrame(page), evaluateFrame: (frame, script) => frame.evaluate(script),
  })
  page.on('framenavigated', frame => {
    if (frame === page.mainFrame()) { version++; actions.invalidate() }
    ui.invalidate()
  })
  page.on('framedetached', () => ui.invalidate())
  page.once('crash', () => { void page.close().catch(() => {}) })
  page.once('close', () => {
    lifetime.abort(new Error('browser tab closed'))
    ui.invalidate()
    conversation.remove(tab)
  })
  // Playwright delivers file choosers from all frames, including out-of-process
  // iframes. Bind approval to the original input handle and its actual frame.
  page.on('filechooser', async chooser => {
    const revision = version
    const element = chooser.element()
    try {
      const frame = await element.ownerFrame()
      if (!frame || frame.isDetached() || revision !== version || lifetime.signal.aborted) {
        await element.dispose()
        return
      }
      ui.registerFileInput({
        url: frame.url().slice(0, 2048), multiple: chooser.isMultiple(),
        message: '网页请求选择上传文件，请确认来源和文件路径。',
      }, {
        async check() {
          if (!await element.evaluate(el => el.isConnected && el instanceof HTMLInputElement && el.type === 'file' && !el.webkitdirectory)) {
            throw new Error('upload target must be a connected HTML file input, not a directory picker')
          }
        },
        select: files => element.setInputFiles(files, { timeout: 10_000 }),
        dispose: () => element.dispose().catch(() => {}),
      })
    } catch (error) { active?.interrupt.abort(error) }
  })
  const ready = (async () => {
    session = await page.context().newCDPSession(page)
    let pendingDialog
    session.on('Page.javascriptDialogOpening', event => {
      const finish = answer => send('Page.handleJavaScriptDialog', { accept: answer.accepted, promptText: answer.value })
      if (!['alert', 'confirm', 'prompt'].includes(event.type)) {
        void finish({ accepted: false }).catch(() => {})
        return
      }
      try {
        pendingDialog = ui.add(event.type, {
          url: event.url.slice(0, 2048), message: event.message.slice(0, 2000),
          ...(event.type === 'prompt' ? { defaultValue: (event.defaultPrompt || '').slice(0, 2000) } : {}),
        }, finish)
      } catch { void finish({ accepted: false }).catch(() => {}) }
    })
    session.on('Page.javascriptDialogClosed', event => {
      if (pendingDialog) ui.closedDialog(pendingDialog.id, event.result)
      pendingDialog = undefined
    })
    // A popup can request a dialog before its CDP session is ready. If Chromium
    // never supplies a verifiable origin, dismiss it rather than leaving it blocked.
    page.on('dialog', dialog => {
      const timer = setTimeout(() => {
        if (!pendingDialog) void dialog.dismiss().catch(() => {})
      }, 250)
      timer.unref()
    })
    await session.send('Page.enable')
    if (!client.settings.options.headless) {
      // Receive real native focus transitions when the user switches tabs.
      await session.send('Emulation.setFocusEmulationEnabled', { enabled: false })
    }
    tab.pageTargetId = (await send('Target.getTargetInfo')).targetInfo.targetId
  })()
  ready.catch(() => {})
  async function dispatch(op, args) {
    // A user may enter a local file or Chrome settings in the native address bar.
    // Only public web documents and the initial blank page are automation targets.
    const url = page.url()
    if (op !== 'navigate' && url !== 'about:blank' && !/^(https?:|data:)/i.test(url)) {
      throw new Error('This browser page is outside the supported web protocols. Open an http(s) URL to continue.')
    }
    switch (op) {
      case 'navigate':
      case 'reload':
      case 'back': {
        const job = active
        const timeoutMs = op === 'navigate' ? 15_000 : 10_000
        // Report the deadline to the caller, but keep the original Playwright
        // navigation alive in this tab's queue until it loads, fails or closes.
        const options = { waitUntil: 'load', timeout: 0 }
        const timer = setTimeout(() => job.interrupt.abort(new DOMException(
          `navigation timed out after ${timeoutMs}ms; this tab may still be loading`, 'TimeoutError',
        )), timeoutMs)
        job.navigating = true
        let response
        try {
          if (op === 'navigate') {
            if (!['http:', 'https:', 'data:'].includes(new URL(args.url).protocol)) throw new Error('unsupported URL protocol')
            response = await page.goto(args.url, options)
          } else if (op === 'reload') response = await page.reload(options)
          else {
            const history = await send('Page.getNavigationHistory')
            if (!history.currentIndex) throw new Error('no previous page in this tab history')
            assertOperation()
            response = await page.goBack(options)
          }
        } finally {
          clearTimeout(timer)
          job.navigating = false
        }
        assertOperation()
        if (response?.status() >= 400) throw new Error('navigation failed: HTTP ' + response.status())
        return actions.snapshot()
      }
      case 'snapshot': return actions.snapshot(args)
      case 'click': return actions.click(args.ref)
      case 'hover': return actions.hover(args.ref)
      case 'type': return actions.type(args.ref, args.text, args.mode)
      case 'key': return actions.pressKeyChord(args.key)
      case 'insertText': return actions.insertText(args.text)
      case 'scroll': return actions.scroll(args)
      case 'wait': return actions.waitFor(args)
      case 'read': return actions.readText(args)
      case 'state': return actions.pageState()
      case 'screenshot': return actions.screenshot()
      case 'eval': return actions.evaluateResult(args.expression)
      case 'pdf': return ui.pdf()
      default: throw new Error('unknown browser operation: ' + op)
    }
  }
  const tab = {
    id, page, ready, ui,
    interruptInput() {
      if (active?.op === 'type') {
        active.interrupt.abort(new Error('Selected tab changed during input. Inspect the field before continuing.'))
      }
    },
    deferDuringNavigation(resume, caller) {
      if (!active?.navigating && !deferred) return
      const signal = AbortSignal.any([caller, lifetime.signal])
      // Preserve arrival order, even if an earlier deferred operation starts
      // another navigation and reports its own timeout before the load finishes.
      const result = (deferred ?? Promise.resolve()).then(() => queue).then(() => {
        signal.throwIfAborted()
        return resume()
      })
      const clear = () => { if (deferred === tail) deferred = undefined }
      const tail = result.then(clear, clear)
      deferred = tail
      return untilAborted(result, signal)
    },
    run(op, args, caller) {
      // Check both on arrival and at dispatch. A blocked renderer may hold the
      // queue until approval; calls made during the dialog must not run afterward.
      ui.assertUnblocked()
      const interrupt = new AbortController()
      const signal = AbortSignal.any([caller, lifetime.signal, interrupt.signal])
      const result = queue.then(async () => {
        await ready
        signal.throwIfAborted()
        ui.assertUnblocked()
        active = { op, interrupt, signal }
        try { return await dispatch(op, args) } finally { active = undefined }
      })
      queue = result.catch(() => {})
      return untilAborted(result, signal)
    },
    async describe() {
      await ready
      // Target metadata stays available even when a synchronous JS dialog blocks the renderer.
      const [{ targetInfo }, history] = await Promise.all([send('Target.getTargetInfo'), send('Page.getNavigationHistory')])
      return { id, title: targetInfo.title, url: page.url(), canGoBack: history.currentIndex > 0, canGoForward: history.currentIndex + 1 < history.entries.length }
    },
  }
  return tab
}
