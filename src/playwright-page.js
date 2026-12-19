import { randomUUID } from 'node:crypto'
import { setTimeout as sleep } from 'node:timers/promises'
import { createPageActions } from './page-actions.js'
import { createPageRequests } from './page-requests.js'
import { reviewInput } from './review.js'
import { ensureMinimized } from './native-window.js'

const loadingInspections = new Set(['state', 'screenshot', 'snapshot', 'read'])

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
    let focusedChild
    for (const child of frame.childFrames()) {
      // Start at the browser's frame owner. Walking out through its roots also
      // works when a closed shadow root hides the iframe from document queries.
      let owner
      try {
        owner = await child.frameElement()
        if (await owner.evaluate(element => {
          for (;;) {
            const root = element.getRootNode()
            if (root.activeElement !== element) return false
            if (root === document) return true
            element = root.host
          }
        })) focusedChild = child
      } catch (error) {
        if (!child.isDetached()) throw error
      } finally { await owner?.dispose() }
      if (focusedChild) break
    }
    if (!focusedChild) return frame
    frame = focusedChild
  }
}

function checkFileInput(el, requireConnected) {
  if (!(el instanceof HTMLInputElement) || el.type !== 'file' || el.ownerDocument !== document || el.webkitdirectory) {
    throw new Error('Upload requires an HTML file input in its original document. Directory pickers are unsupported.')
  }
  if (requireConnected && !el.isConnected) throw new Error('The original upload input was removed.')
  return el.isConnected
}

export function createPage(page, conversation, client) {
  const id = randomUUID()
  const lifetime = new AbortController()
  let version = 0
  let active
  let navigation
  let queue = Promise.resolve()
  let deferred
  let session
  let actions
  let checkViewport = client.settings.minimizedViewport
  const assertLive = () => lifetime.signal.throwIfAborted()
  const assertOperation = () => { assertLive(); active?.signal.throwIfAborted() }
  const send = (method, params) => session.send(method, params)
  const whileLive = operation => { assertLive(); return operation() }
  const ui = createPageRequests({
    printToPDF: options => page.pdf(options),
    version: () => version, assertLive, assertOperation, whileLive,
    interrupt: detail => active?.interrupt.abort(new Error(detail)),
    directory: client.downloads.root, remainingDiskBudget: () => client.downloads.available(),
    enabled: client.capabilities(),
  })
  async function assertInputTab() {
    if (conversation.host.native) await ensureMinimized(conversation, tab)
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
  actions = createPageActions({
    decorate: !client.settings.native,
    id, versionOf: () => version, currentJob: () => active,
    assertLive, assertOperation, whileLive, send: sendAction, beforeKeyDown: assertInputTab,
    cdp: async (method, params = {}) => { assertOperation(); const value = await sendAction(method, params); assertOperation(); return value },
    delay: ms => sleep(ms, undefined, { signal: active.signal }),
    focusedFrame: () => focusedFrame(page), evaluateFrame: (frame, script) => frame.evaluate(script),
  })
  function invalidateFrame(frame) {
    ui.invalidate(entry => {
      // Unscoped native dialogs retain their conservative invalidation rule.
      if (!entry.sourceFrame || entry.sourceFrame.isDetached()) return true
      for (let owner = entry.sourceFrame; owner; owner = owner.parentFrame()) {
        if (owner === frame) return true
      }
      return false
    })
  }
  page.on('framenavigated', frame => {
    if (frame === page.mainFrame()) { version++; actions.invalidate(); ui.invalidate() }
    else invalidateFrame(frame)
  })
  page.on('framedetached', invalidateFrame)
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
    const dispose = () => element.dispose().catch(() => {})
    let frame, wasConnected
    try {
      frame = await element.ownerFrame()
      wasConnected = await element.evaluate(checkFileInput, false)
    } catch (error) {
      if (!lifetime.signal.aborted && revision === version && frame && !frame.isDetached()) ui.rejectFileInput(error.message)
      await dispose()
      return
    }
    if (!frame || frame.isDetached() || revision !== version || lifetime.signal.aborted) {
      await dispose()
      return
    }
    try {
      ui.registerFileInput({
        url: frame.url().slice(0, 2048), multiple: chooser.isMultiple(),
        message: '网页请求选择上传文件，请确认来源和文件路径。',
      }, {
        check: () => element.evaluate(checkFileInput, wasConnected),
        select: files => chooser.setFiles(files, { timeout: 10_000 }),
        dispose,
      }, frame)
    } catch (error) { active?.interrupt.abort(error) }
  })
  const ready = (async () => {
    session = await page.context().newCDPSession(page)
    let metadata
    let browserDialog
    let pendingDialog
    let leavingNavigation
    function registerDialog() {
      if (!metadata || !browserDialog || metadata.type !== browserDialog.type()) return
      const event = metadata
      const dialog = browserDialog
      metadata = undefined
      browserDialog = undefined
      try {
        pendingDialog = ui.add(event.type, {
          url: event.url.slice(0, 2048),
          message: event.type === 'beforeunload' ? '离开此页可能丢失未保存的更改。' : event.message.slice(0, 2000),
          ...(event.type === 'prompt' ? { defaultValue: (event.defaultPrompt || '').slice(0, 2000) } : {}),
        }, answer => answer.accepted ? dialog.accept(answer.value) : dialog.dismiss())
      } catch { void dialog.dismiss().catch(() => {}) }
    }
    // CDP provides the initiating URL. Playwright's Dialog also settles its
    // navigation watcher when the user chooses to stay on the page.
    session.on('Page.javascriptDialogOpening', event => {
      metadata = event
      leavingNavigation = event.type === 'beforeunload' ? navigation?.controller : undefined
      registerDialog()
    })
    session.on('Page.javascriptDialogClosed', event => {
      if (pendingDialog) ui.closedDialog(pendingDialog.id, event.result)
      // A rejected history traversal may produce no load or navigation event.
      // Chromium has confirmed that the document stayed in place.
      if (!event.result) leavingNavigation?.abort(new Error('Navigation cancelled: stayed on the current page'))
      metadata = undefined
      browserDialog = undefined
      pendingDialog = undefined
      leavingNavigation = undefined
    })
    page.on('dialog', dialog => {
      browserDialog = dialog
      registerDialog()
      if (browserDialog === dialog) {
        // A popup may open a dialog before the CDP session sees its origin.
        const leaving = dialog.type() === 'beforeunload' ? navigation?.controller : undefined
        const timer = setTimeout(() => {
          if (browserDialog !== dialog) return
          browserDialog = undefined
          void dialog.dismiss().then(() => leaving?.abort(), () => {})
        }, 250)
        timer.unref()
      }
    })
    await conversation.host.trackFrames(page, session)
    if (!client.settings.options.headless && !client.settings.native) {
      // Receive real native focus transitions when the user switches tabs.
      await session.send('Emulation.setFocusEmulationEnabled', { enabled: false })
    }
    tab.pageTargetId = (await send('Target.getTargetInfo')).targetInfo.targetId
  })()
  ready.catch(() => {})
  async function startNavigation(op, args, options, signal) {
    if (op === 'navigate') {
      if (!['http:', 'https:', 'data:'].includes(new URL(args.url).protocol)) throw new Error('unsupported URL protocol')
      return page.goto(args.url, options)
    }
    if (op === 'reload') return page.reload(options)
    const history = await send('Page.getNavigationHistory')
    if (!history.currentIndex) throw new Error('no previous page in this tab history')
    signal.throwIfAborted()
    return page.goBack(options)
  }

  function canInspectLoadingPage(op) {
    return navigation?.timedOut && loadingInspections.has(op)
  }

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
        // The caller can time out while Chrome is still loading subresources.
        // Retain the original load as a barrier for input and subsequent navigation.
        const pending = { controller: new AbortController(), version, timedOut: false }
        navigation = pending
        const options = { waitUntil: 'load', timeout: 0, signal: pending.controller.signal }
        const load = startNavigation(op, args, options, job.signal)
        const timer = setTimeout(() => {
          pending.timedOut = true
          job.interrupt.abort(new DOMException(
            `navigation timed out after ${timeoutMs}ms; this tab may still be loading`, 'TimeoutError',
          ))
        }, timeoutMs)
        function finished() {
          clearTimeout(timer)
          navigation = undefined
        }
        pending.settled = load.then(finished, finished)
        const response = await untilAborted(load, job.signal)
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
      case 'screenshot': {
        if (!client.settings.minimizedViewport) return actions.screenshot()
        // A Windows compositor can withhold a frame indefinitely while minimized.
        // Release the operation queue even if the browser never replies.
        const job = active
        const timer = setTimeout(() => job.interrupt.abort(new Error(
          'Windows did not render the minimized browser screenshot. Use browser_use_snapshot or browser_use_read for this page. For screenshots use headless mode.',
        )), 3000)
        try {
          // A corrected or manually restored window may have a full-size
          // viewport and still lack a rendered surface after minimizing again.
          try {
            return await untilAborted(conversation.host.native.captureViewport(tab, job.signal), job.signal)
          } catch (error) {
            job.signal.throwIfAborted()
            if (conversation.viewportOverrides?.pending.has(tab)) throw error
            // Only a native-sized viewport can have a real surface to fall back to.
            assertOperation()
            return await untilAborted(actions.screenshot(), job.signal)
          }
        }
        finally { clearTimeout(timer) }
      }
      case 'reviewFrame':
      case 'reviewInput': {
        const revision = version
        const guard = () => {
          assertOperation()
          if (conversation.active !== tab || revision !== version || !/^https?:/i.test(page.url())) {
            throw new Error('Review page changed')
          }
        }
        guard()
        if (op === 'reviewFrame') {
          await actions.clearCursor()
          const { base64 } = await actions.screenshot()
          guard()
          return { base64, revision, origin: new URL(page.url()).origin }
        }
        if (args.revision !== revision) throw new Error('Stale review frame')
        await assertInputTab()
        guard()
        await reviewInput(page, args, guard)
        return {}
      }
      case 'eval': return actions.evaluateResult(args.expression)
      case 'pdf': return ui.pdf()
      default: throw new Error('unknown browser operation: ' + op)
    }
  }
  const tab = {
    async openBlank(marker, signal) {
      await ready
      const { executionContextId } = await send('Page.createIsolatedWorld', {
        frameId: tab.pageTargetId, worldName: 'dsh-tab-management',
      })
      signal.throwIfAborted()
      const result = await send('Runtime.evaluate', {
        expression: "void window.open(" + JSON.stringify(marker) + ", '_blank', 'noopener,noreferrer')",
        contextId: executionContextId, userGesture: true,
      })
      if (result.exceptionDetails) throw new Error('Chrome could not open a tab in the conversation window')
    },
    id, page, ready, ui,
    get busy() { return Boolean(active || deferred || navigation) },
    invalidateRefs: () => actions.invalidate(),
    interruptInput() {
      if (active?.op === 'type') {
        active.interrupt.abort(new Error('Selected tab changed during input. Inspect the field before continuing.'))
      }
    },
    deferUntilIdle(resume, caller, op) {
      // Inspections may pass writes waiting for load, never an active page operation.
      if (!active && (canInspectLoadingPage(op) || (!navigation && !deferred))) return
      const signal = AbortSignal.any([caller, lifetime.signal])
      // Preserve arrival order, even if an earlier deferred operation starts
      // another navigation and reports its own timeout before the load finishes.
      const result = (deferred ?? Promise.resolve()).then(() => queue).then(() => navigation?.settled).then(() => {
        signal.throwIfAborted()
        return resume()
      })
      const clear = () => { if (deferred === tail) deferred = undefined }
      const tail = result.then(clear, clear)
      deferred = tail
      return untilAborted(result, signal)
    },
    run(op, args, caller, job = {}) {
      // Check both on arrival and at dispatch. A blocked renderer may hold the
      // queue until approval; calls made during the dialog must not run afterward.
      ui.assertUnblocked()
      const interrupt = new AbortController()
      const signal = AbortSignal.any([caller, lifetime.signal, interrupt.signal])
      const result = queue.then(async () => {
        await ready
        if (navigation && !canInspectLoadingPage(op)) await navigation.settled
        signal.throwIfAborted()
        ui.assertUnblocked()
        if (checkViewport) {
          await conversation.host.native.prepareViewport(conversation, tab, session, checkViewport)
          checkViewport = undefined
          signal.throwIfAborted()
        }
        if (navigation && navigation.version === version) {
          throw new Error('Navigation has not committed a new document yet. Check the tab again shortly.')
        }
        active = Object.assign(job, { op, interrupt, signal })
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
