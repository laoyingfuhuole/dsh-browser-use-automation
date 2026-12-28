import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { BrowserCore } from '../src/core.js'
import { PlaywrightClient, launchSettings } from '../src/playwright-client.js'
import { launchSystemBrowser } from '../src/playwright-browser.js'
import { DownloadStore } from '../src/playwright-downloads.js'
import { downloadFilename } from '../src/download-quota.js'
import { createPage, untilAborted } from '../src/playwright-page.js'

test('long download names preserve extensions and complete Unicode code points within 180 bytes', () => {
  for (const [original, expected] of [
    ['汉'.repeat(110) + '.txt', '汉'.repeat(58) + '.txt'],
    ['🍎'.repeat(70) + '.文档', '🍎'.repeat(43) + '.文档'],
    ['a'.repeat(180), 'a'.repeat(180)],
    ['.' + 'a'.repeat(200), '.' + 'a'.repeat(179)],
    ['a.' + 'z'.repeat(200), 'a.' + 'z'.repeat(178)],
    ['con.' + 'z'.repeat(176), '_co.' + 'z'.repeat(176)],
    ['CON.txt', '_CON.txt'],
    ['..\\plain?.txt. ', 'plain_.txt'],
  ]) {
    const name = downloadFilename(original)
    assert.equal(name, expected)
    assert.ok(Buffer.byteLength(name) <= 180)
  }
})

test('the only backend is Playwright and Chrome is the only default on every platform', () => {
  assert.ok(new BrowserCore().client instanceof PlaywrightClient)
  assert.ok(new BrowserCore({ backend: 'electron' }).client instanceof PlaywrightClient)
  for (const platform of ['darwin', 'win32', 'linux']) {
    const settings = launchSettings({}, {}, platform)
    assert.equal(settings.options.channel, 'chrome')
    assert.equal(settings.options.headless, true)
    assert.equal(settings.options.chromiumSandbox, true)
    assert.equal(settings.mode, 'shared')
  }
})

test('profiles stay beneath a backend-specific directory and invalid settings fail before launch', () => {
  const env = { BROWSER_USE_USER_DATA_DIR: tmpdir(), BROWSER_USE_SESSION_MODE: 'isolated', BROWSER_USE_HEADLESS: '1' }
  const settings = launchSettings({}, env, 'darwin')
  assert.equal(settings.root, join(tmpdir(), 'playwright'))
  assert.deepEqual(settings.options.viewport, { width: 1400, height: 900 })
  assert.equal(settings.mode, 'isolated')
  assert.equal(launchSettings({}, { BROWSER_USE_HEADLESS: '0' }).options.headless, false)
  assert.equal(launchSettings({ headless: true }, { BROWSER_USE_HEADLESS: '0' }).options.headless, true)
  assert.throws(() => launchSettings({}, { BROWSER_USE_HEADLESS: 'yes' }), /headless/)
  assert.throws(() => launchSettings({}, { BROWSER_USE_USER_DATA_DIR: 'relative' }), /absolute/)
  assert.equal(launchSettings({}, { BROWSER_USE_SESSION_MODE: 'conversation' }).mode, 'conversation')
  assert.throws(() => launchSettings({}, { BROWSER_USE_SESSION_MODE: 'unknown' }), /session mode/)
})

function windowsLauncher(t, failures = {}, env = {}, config = {}) {
  const root = mkdtempSync(join(tmpdir(), 'dsh-pw-channel-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const settings = launchSettings(config, { BROWSER_USE_USER_DATA_DIR: root, ...env }, 'win32')
  const calls = []
  const chromium = { async launchPersistentContext(profile, { channel, executablePath }) {
    calls.push({ profile, channel, executablePath })
    const browser = executablePath ?? channel
    if (failures[browser]) throw failures[browser]
    return browser
  } }
  return { root: settings.root, calls, launch: key => launchSystemBrowser(chromium, settings, key) }
}

const missingChrome = new Error("browserType.launchPersistentContext: Chromium distribution 'chrome' is not found at C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe\nRun \"npx playwright install chrome\"")

test('Windows uses installed Chrome first and opens its existing shared profile', async t => {
  const { launch, calls, root } = windowsLauncher(t)
  assert.equal(await launch('shared'), 'chrome')
  assert.deepEqual(calls, [{ profile: join(root, 'chrome', 'shared'), channel: 'chrome', executablePath: undefined }])
})

for (const windowMode of ['headless', 'visible', 'native']) {
  test(windowMode + ' fails when Chrome is missing without trying Edge or creating its profile', async t => {
    const { launch, calls, root } = windowsLauncher(t, { chrome: missingChrome }, {}, { windowMode })
    for (const key of ['shared', '']) {
      await assert.rejects(launch(key), error =>
        error.cause === missingChrome && /Google Chrome.*BROWSER_USE_EXECUTABLE_PATH/.test(error.message))
    }
    assert.deepEqual(calls.map(call => call.channel), ['chrome', 'chrome'])
    assert.equal(existsSync(join(root, 'msedge')), false)
  })

  test(windowMode + ' rejects non-Chrome channels and executable overrides before launch', () => {
    for (const [platform, edge] of [['win32', 'msedge.exe'], ['darwin', 'Microsoft Edge'], ['linux', 'microsoft-edge']]) {
      const config = { windowMode }
      assert.throws(() => launchSettings({ ...config, channel: 'msedge' }, { BROWSER_USE_CHANNEL: 'chrome' }, platform), /Google Chrome.*BROWSER_USE_CHANNEL/)
      for (const channel of ['msedge', 'firefox', 'chromium']) {
        assert.throws(() => launchSettings(config, { BROWSER_USE_CHANNEL: channel }, platform), /Google Chrome/)
      }
      const env = { BROWSER_USE_EXECUTABLE_PATH: join(tmpdir(), edge) }
      assert.throws(() => launchSettings({ ...config, channel: 'chrome' }, env, platform), /BROWSER_USE_EXECUTABLE_PATH.*Google Chrome/)
    }
  })
}

test('Windows preserves Chrome startup failures without suggesting a different browser', async t => {
  const locked = new Error("browserType.launchPersistentContext: profile is in use\\nChromium distribution 'chrome' is not found")
  const chrome = windowsLauncher(t, { chrome: locked })
  await assert.rejects(chrome.launch(''), error => error.cause === locked && /profile is in use/.test(error.message))
  assert.deepEqual(chrome.calls.map(call => call.channel), ['chrome'])
})

test('custom Chrome locations use Chrome profiles and preserve explicit channel precedence', async t => {
  for (const [platform, name] of [['darwin', 'Google Chrome'], ['linux', 'google-chrome-stable'], ['win32', 'Chrome.EXE']]) {
    const executablePath = join(tmpdir(), name)
    const options = launchSettings({}, { BROWSER_USE_EXECUTABLE_PATH: executablePath }, platform).options
    assert.equal(options.executablePath, executablePath)
    assert.equal(options.channel, undefined)
  }
  assert.throws(() => launchSettings({}, { BROWSER_USE_EXECUTABLE_PATH: 'chrome.exe' }, 'win32'), /absolute/)
  const executablePath = join(tmpdir(), 'chrome.exe')
  for (const env of [{}, { BROWSER_USE_CHANNEL: 'chrome' }]) {
    const custom = windowsLauncher(t, {}, { ...env, BROWSER_USE_EXECUTABLE_PATH: executablePath })
    assert.equal(await custom.launch('shared'), executablePath)
    assert.deepEqual(custom.calls, [{ profile: join(custom.root, 'chrome', 'shared'), executablePath, channel: undefined }])
  }
  const pinned = windowsLauncher(t, {}, { BROWSER_USE_CHANNEL: 'msedge' }, { channel: 'chrome' })
  assert.equal(await pinned.launch('shared'), 'chrome')
})

test('cold queries and stale tab requests never open a browser or create a profile', async t => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-pw-lazy-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const client = new PlaywrightClient({}, { DSH_HOME: root })
  client.configureComponents(['basic', 'files', 'requests'])
  const call = (op, component, rest) => client.call(op, { component, conversationId: 'A', ...rest })
  assert.deepEqual(await call('tabs', 'basic', { action: 'list' }), { activeTabId: '', tabs: [] })
  assert.deepEqual(await call('requests', 'requests'), { requests: [], audit: [] })
  assert.deepEqual(await call('downloads', 'files'), { downloads: [] })
  await assert.rejects(call('state', 'basic', { tabId: 'from another conversation' }), /unknown/)
  await assert.rejects(call('pdf', 'basic'), /unavailable/)
  client.configureComponents(['files'])
  await assert.rejects(call('upload', 'files', { requestId: 'unknown' }), /disabled/)
  assert.equal(client.isReady(), false)
  assert.equal(existsSync(join(root, 'browser-use')), false)
  await client.dispose()
  await assert.rejects(call('downloads', 'files'), /disposed/)
})

test('startup keeps its original failure for callers and concurrent review even if cleanup fails', async t => {
  const client = new PlaywrightClient({}, {})
  client.configureComponents(['basic'])
  const launch = Promise.withResolvers()
  const failure = new Error('initial Chrome startup failed')
  const secondary = new Error('cleanup also failed')
  const host = {
    ready: launch.promise, members: new Set(), windows: new Map(),
    close: t.mock.fn(async () => { throw secondary }),
  }
  client.acquire = owner => { host.members.add(owner); return host }
  const logged = t.mock.method(console, 'error', () => {})
  const payload = { component: 'basic', conversationId: 'startup' }
  const main = client.call('state', payload)
  const ready = client.conversations.get(payload.conversationId).ready
  const review = client.call('review', { ...payload, action: 'start' })
  const results = Promise.all([main, ready, review].map(promise => assert.rejects(promise, error => error === failure)))
  launch.reject(failure)
  await results
  assert.equal(host.close.mock.callCount(), 1)
  assert.equal(logged.mock.callCount(), 1)
  assert.equal(logged.mock.calls[0].arguments[1], secondary)
  assert.equal(host.members.size, 0)
  assert.equal(client.conversations.size, 0)
  await client.dispose()
})

test('cancelled waits return immediately while the underlying operation settles', async () => {
  const controller = new AbortController()
  const operation = Promise.withResolvers()
  const result = untilAborted(operation.promise, controller.signal)
  controller.abort(new Error('disabled'))
  await assert.rejects(result, /disabled/)
  operation.reject(new Error('backend disconnected'))
})

test('standalone leases keep a deadline even with cancellation-only signals and a stuck backend', async t => {
  const core = new BrowserCore({}, new PlaywrightClient({}, {}))
  const lease = core.mount('basic')
  const { client } = core
  const timers = []
  t.mock.method(AbortSignal, 'timeout', ms => {
    const timer = new AbortController()
    timers.push({ ms, timer })
    return timer.signal
  })
  const conversation = {
    ready: Promise.resolve(), lifetime: new AbortController(), tabs: new Map(),
    assertAutomatable() {}, runPage: () => new Promise(() => {}),
  }
  client.conversations.set('chat', conversation)
  const payload = { conversationId: 'chat' }
  const cold = assert.rejects(lease.call('state', payload), /cold expired/)
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(timers[0].ms, 90000)
  timers[0].timer.abort(new Error('cold expired'))
  await cold
  conversation.context = {}
  const warm = assert.rejects(lease.call('state', payload, new AbortController().signal), /warm expired/)
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(timers[1].ms, 60000)
  timers[1].timer.abort(new Error('warm expired'))
  await warm
  const unloaded = assert.rejects(lease.call('state', payload), /component disabled/)
  lease.dispose()
  await unloaded
  assert.deepEqual(timers.map(t => t.ms), [90000, 60000, 60000])
})

test('a deadline before script dispatch and one after dispatch give different advice', async () => {
  const client = new PlaywrightClient({}, {})
  client.configureComponents(['basic'])
  const ready = Promise.withResolvers()
  const started = Promise.withResolvers()
  const done = Promise.withResolvers()
  const request = { component: 'basic', conversationId: 'chat', expression: 'slow()' }
  client.conversations.set('chat', {
    lifetime: new AbortController(), ready: ready.promise, assertAutomatable() {},
    runPage(op, args, signal, job) { job.scriptStarted = true; started.resolve(); return done.promise },
  })
  const before = new AbortController()
  const waiting = assert.rejects(client.call('eval', request, before.signal), /TOOL_TIMEOUT.*before this script was sent/)
  before.abort(new DOMException('startup timed out', 'TimeoutError'))
  await waiting
  ready.resolve()
  const after = new AbortController()
  const running = assert.rejects(client.call('eval', request, after.signal), /TOOL_TIMEOUT.*after the script was sent.*Do not repeat/)
  await started.promise
  after.abort(new DOMException('tool timed out', 'TimeoutError'))
  await running
  done.resolve()
})

function pendingNavigation(settings = {}) {
  const started = Promise.withResolvers()
  const load = Promise.withResolvers()
  function navigate(options) { started.resolve(options); return load.promise }
  const cdp = Object.assign(new EventEmitter(), { async send(method) {
    if (method === 'Target.getTargetInfo') return { targetInfo: { targetId: 'page-a' } }
    if (method === 'Page.getNavigationHistory') return { currentIndex: 1 }
    assert.equal(method, 'Page.enable', 'unexpected CDP command: ' + method)
  } })
  const page = Object.assign(new EventEmitter(), {
    context: () => ({ newCDPSession: async () => cdp }), url: () => 'about:blank',
    goto: (_url, options) => navigate(options), reload: navigate, goBack: navigate,
  })
  const conversation = { remove() {}, host: { trackFrames() {}, native: { prepareViewport() {} } } }
  const tab = createPage(page, conversation, {
    downloads: {}, capabilities: () => ({}), settings: { options: { headless: true }, ...settings },
  })
  return { tab, page, cdp, conversation, started: started.promise, load }
}

test('a stalled minimized Windows screenshot releases the page queue without activating the window', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { tab, cdp } = pendingNavigation({ native: true, minimizedViewport: { width: 1400, height: 900 } })
  await tab.ready
  const signal = new AbortController().signal
  const started = Promise.withResolvers()
  const frame = Promise.withResolvers()
  cdp.send = async method => {
    assert.equal(method, 'Page.captureScreenshot')
    started.resolve()
    return frame.promise
  }
  const timeout = assert.rejects(tab.run('screenshot', {}, signal), /browser_use_snapshot/)
  await started.promise
  t.mock.timers.tick(3000)
  await timeout
  cdp.send = async method => {
    assert.equal(method, 'Runtime.evaluate')
    return { result: { value: 'ok' } }
  }
  assert.equal((await tab.run('eval', { expression: '"ok"' }, signal)).value, 'ok')
  frame.resolve({ data: 'late frame' })
})

for (const [op, timeoutMs] of [['navigate', 15000], ['reload', 10000], ['back', 10000]]) {
  test(op + ' reports its deadline while queued work waits for the actual navigation', async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] })
    const { tab, started, load } = pendingNavigation()
    const signal = new AbortController().signal
    const timeout = assert.rejects(tab.run(op, { url: 'https://example.test/' }, signal),
      new RegExp('navigation timed out after ' + timeoutMs + 'ms'))
    const { signal: navigationSignal, ...options } = await started
    assert.deepEqual(options, { waitUntil: 'load', timeout: 0 })
    t.mock.timers.tick(timeoutMs)
    await timeout
    assert.equal(navigationSignal.aborted, false)
    const order = []
    const first = tab.deferUntilIdle(() => order.push(1), signal)
    const cancelled = new AbortController()
    const skipped = tab.deferUntilIdle(() => order.push(2), cancelled.signal)
    const last = tab.deferUntilIdle(() => order.push(3), signal)
    cancelled.abort(new Error('cancel queued work'))
    await assert.rejects(skipped, /cancel queued work/)
    assert.deepEqual(order, [])
    if (op === 'reload') load.reject(new Error('navigation failed'))
    else load.resolve(null)
    await Promise.all([first, last])
    assert.deepEqual(order, [1, 3])
    assert.equal(tab.deferUntilIdle(() => assert.fail('no pending navigation'), signal), undefined)
  })
}

test('timed-out loads allow inspections only on the new document and keep writes ordered', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { tab, page, cdp, started, load } = pendingNavigation()
  const signal = new AbortController().signal
  const opening = assert.rejects(tab.run('navigate', { url: 'https://example.test/' }, signal), /timed out/)
  await started
  t.mock.timers.tick(15000)
  await opening
  await assert.rejects(tab.run('screenshot', {}, signal), /not committed/)
  const frame = {}
  page.mainFrame = () => frame
  page.emit('framenavigated', frame)
  cdp.send = async method => {
    assert.equal(method, 'Page.captureScreenshot')
    return { data: 'jpeg' }
  }
  let mutated = false
  const write = tab.deferUntilIdle(() => { mutated = true }, signal, 'eval')
  for (const op of ['state', 'screenshot', 'snapshot', 'read']) {
    assert.equal(tab.deferUntilIdle(() => assert.fail('unexpected deferral'), signal, op), undefined)
  }
  assert.equal((await tab.run('screenshot', {}, signal)).base64, 'jpeg')
  assert.equal(mutated, false)
  load.resolve(null)
  await write
  assert.equal(mutated, true)
})

test('a queued reload can itself time out without releasing later page operations', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { tab, page, started, load } = pendingNavigation()
  const signal = new AbortController().signal
  const openTimeout = assert.rejects(tab.run('navigate', { url: 'https://example.test/' }, signal), /timed out/)
  await started
  t.mock.timers.tick(15000)
  await openTimeout

  const reloading = Promise.withResolvers()
  const secondLoad = Promise.withResolvers()
  page.reload = () => { reloading.resolve(); return secondLoad.promise }
  const reloadTimeout = assert.rejects(tab.deferUntilIdle(() => tab.run('reload', {}, signal), signal), /timed out/)
  let inspected = false
  const state = tab.deferUntilIdle(() => { inspected = true }, signal)
  load.resolve(null)
  await reloading.promise
  t.mock.timers.tick(10000)
  await reloadTimeout
  assert.equal(inspected, false)
  secondLoad.resolve(null)
  await state
  assert.equal(inspected, true)
})

test('closing a tab with a cancelled navigation rejects its waiting operations', async () => {
  const { tab, page, started, load } = pendingNavigation()
  const caller = new AbortController()
  const opened = tab.run('navigate', { url: 'https://example.test/' }, caller.signal)
  const options = await started
  caller.abort(new Error('user cancelled'))
  await assert.rejects(opened, /user cancelled/)
  const waiting = tab.deferUntilIdle(() => assert.fail('closed page ran a queued command'), new AbortController().signal)
  page.emit('close')
  assert.equal(options.signal.aborted, true)
  await assert.rejects(waiting, /tab closed/)
  load.reject(new Error('target closed'))
})

async function overdueNavigation(t, settings) {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const fixture = pendingNavigation(settings)
  const { tab, page, started } = fixture
  const signal = new AbortController().signal
  const opening = assert.rejects(tab.run('navigate', { url: 'https://example.test/' }, signal), /timed out/)
  const options = await started
  const frame = {}
  page.mainFrame = () => frame
  t.mock.timers.tick(15000)
  await opening
  return { ...fixture, signal, frame, options }
}

for (const committed of [true, false]) {
  test('navigation deadline cancels writes and permits inspection ' + (committed ? 'after commit' : 'on the previous document'), async t => {
    const { tab, page, cdp, signal, options, frame, load } = await overdueNavigation(t)
    if (committed) page.emit('framenavigated', frame)
    const calls = []
    cdp.send = async (method, params) => {
      calls.push(method)
      if (method === 'Page.stopLoading') return {}
      assert.equal(method, 'Runtime.evaluate')
      return { result: { value: params.expression === 'document.readyState' ? 'complete' : { title: 'draft' } } }
    }
    const message = committed ? /new document may be incomplete/ : /No new document committed/
    const waiting = assert.rejects(tab.deferUntilIdle(() => assert.fail('stale click'), signal, 'click'), message)
    const queued = assert.rejects(tab.run('eval', { expression: 'submit()' }, signal), message)
    t.mock.timers.tick(14999)
    assert.deepEqual(calls, [])
    t.mock.timers.tick(1)
    await Promise.all([waiting, queued])
    assert.equal(options.signal.aborted, true)
    await assert.rejects(tab.run('key', { key: 'Enter' }, signal), /NAVIGATION_TIMEOUT/)
    assert.deepEqual(calls, ['Page.stopLoading', 'Runtime.evaluate'])
    assert.equal((await tab.run('state', {}, signal)).title, 'draft')
    assert.equal(tab.busy, false)
    load.resolve(null) // A transport ignoring abort cannot clear the next barrier.
    assert.equal((await tab.run('eval', { expression: '1' }, signal)).ok, true)
  })
}

test('navigation recovery is bounded even if Chrome never acknowledges stopLoading', async t => {
  const { tab, cdp, signal, load } = await overdueNavigation(t)
  const stop = Promise.withResolvers()
  cdp.send = method => {
    assert.equal(method, 'Page.stopLoading')
    return stop.promise
  }
  t.mock.timers.tick(15000)
  const state = assert.rejects(tab.run('state', {}, signal), /TAB_UNRESPONSIVE/)
  t.mock.timers.tick(2000)
  await state
  assert.equal(tab.busy, false)
  stop.resolve()
  load.resolve()
  await assert.rejects(tab.run('state', {}, signal), /TAB_UNRESPONSIVE/)
})

for (const cause of ['restored', 'superseded', 'review']) {
  test('navigation recovery does not stop a ' + cause + ' page', async t => {
    const { tab, page, cdp, signal, load, conversation } = await overdueNavigation(t, { native: cause === 'restored' })
    let stopped = false
    cdp.send = async () => { stopped = true }
    if (cause === 'restored') {
      conversation.tabs = new Map([[tab.id, tab]])
      conversation.browserSession = { send: async () => ({ bounds: { windowState: 'normal' } }) }
    } else if (cause === 'superseded') {
      for (const loaderId of ['first', 'second']) cdp.emit('Page.frameStartedNavigating', { frameId: 'page-a', loaderId })
    } else conversation.review = {}
    t.mock.timers.tick(15000)
    await assert.rejects(tab.run('state', {}, signal), /TAB_UNRESPONSIVE/)
    assert.equal(stopped, false)
    load.resolve()
    page.emit('load')
    await assert.rejects(tab.run('key', { key: 'Enter' }, signal), /NAVIGATION_TIMEOUT/)
    cdp.send = async () => ({ result: { value: { title: 'finished manually' } } })
    assert.equal((await tab.run('state', {}, signal)).title, 'finished manually')
  })
}

for (const cause of ['execution limit', 'tool timeout', 'manual cancellation']) {
  test(cause + ' isolates a stalled script until it settles without replaying input', async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] })
    const { tab, cdp } = pendingNavigation()
    await tab.ready
    const started = Promise.withResolvers()
    const script = Promise.withResolvers()
    const caller = new AbortController()
    const signal = new AbortController().signal
    const calls = []
    cdp.send = async (method, params) => {
      calls.push(method)
      if (method === 'Page.createIsolatedWorld') {
        assert.equal(params.frameId, 'page-a')
        return { executionContextId: 51 }
      }
      if (params.expression === 'slow()') {
        started.resolve(params)
        return script.promise
      }
      if (params.contextId) {
        assert.equal(params.contextId, 51)
        assert.equal(params.userGesture, false)
        assert.equal(params.awaitPromise, false)
        assert.equal(params.timeout, 2000)
        return { result: { value: { title: 'provisional' } } }
      }
      return { result: { value: { title: 'recovered' } } }
    }
    const timed = assert.rejects(tab.run('eval', { expression: 'slow()' }, caller.signal),
      cause === 'execution limit' ? /SCRIPT_TIMEOUT/ : /cancelled/)
    assert.equal((await started.promise).timeout, 30000)
    const waiting = assert.rejects(tab.deferUntilIdle(() => assert.fail('stale click'), signal, 'click'), /QUEUE_CANCELLED/)
    const queued = assert.rejects(tab.run('key', { key: 'Enter' }, signal), /QUEUE_CANCELLED/)
    if (cause === 'execution limit') t.mock.timers.tick(30000)
    else caller.abort(new DOMException('cancelled', cause === 'tool timeout' ? 'TimeoutError' : 'AbortError'))
    await timed
    t.mock.timers.tick(2000)
    await Promise.all([waiting, queued])
    assert.deepEqual(await tab.run('state', {}, signal), { title: 'provisional', scriptPending: true })
    for (const op of ['snapshot', 'read', 'review', 'eval', 'navigate', 'click', 'type']) {
      assert.throws(() => tab.deferUntilIdle(() => assert.fail('stalled script'), signal, op), /TAB_UNRESPONSIVE/)
    }
    assert.equal(tab.busy, false)
    assert.deepEqual(calls, ['Runtime.evaluate', 'Page.createIsolatedWorld', 'Runtime.evaluate'])
    script.resolve({ result: { value: 'late' } })
    await new Promise(resolve => setImmediate(resolve))
    await assert.rejects(tab.run('key', { key: 'Enter' }, signal), /SCRIPT_INTERRUPTED/)
    assert.equal((await tab.run('state', {}, signal)).title, 'recovered')
    assert.equal((await tab.run('eval', { expression: '1' }, signal)).ok, true)
    t.mock.timers.tick(60000)
    assert.equal(tab.busy, false)
  })
}

for (const scenario of ['probe timeout', 'script ends during preview']) {
  test(scenario + ' cannot silently restore writes on a stalled tab', async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] })
    const { tab, cdp, page } = pendingNavigation()
    const signal = new AbortController().signal
    const script = Promise.withResolvers()
    const started = Promise.withResolvers()
    const probing = Promise.withResolvers()
    const response = Promise.withResolvers()
    const probeTimer = new AbortController()
    t.mock.method(AbortSignal, 'timeout', ms => {
      assert.equal(ms, 2000)
      return probeTimer.signal
    })
    await tab.ready
    cdp.send = async (method, params) => {
      if (method === 'Page.createIsolatedWorld') return { executionContextId: 5 }
      if (params.expression === 'slow()') { started.resolve(); return script.promise }
      if (params.contextId === 5) { probing.resolve(); return response.promise }
      return { result: { value: { title: 'new state' } } }
    }
    const timed = assert.rejects(tab.run('eval', { expression: 'slow()' }, signal), /SCRIPT_TIMEOUT/)
    await started.promise
    t.mock.timers.tick(30000)
    await timed
    t.mock.timers.tick(2000)
    const preview = tab.run('state', {}, signal)
    await probing.promise
    if (scenario === 'probe timeout') {
      probeTimer.abort()
      await assert.rejects(preview, /TAB_UNRESPONSIVE/)
      assert.equal(tab.busy, false)
      await assert.rejects(tab.run('navigate', {}, signal), /TAB_UNRESPONSIVE/)
    }
    script.resolve({ result: { value: true } })
    await new Promise(resolve => setImmediate(resolve))
    response.resolve({ result: { value: { title: 'possibly stale' } } })
    if (scenario !== 'probe timeout') assert.equal((await preview).scriptPending, true)
    await assert.rejects(tab.run('key', { key: 'Enter' }, signal), /SCRIPT_INTERRUPTED/)
    assert.equal((await tab.run('state', {}, signal)).title, 'new state')
    page.emit('close')
  })
}

test('a cancelled evaluation defers its next operation until the original script settles', async () => {
  const { tab, cdp } = pendingNavigation()
  await tab.ready
  const started = Promise.withResolvers()
  const script = Promise.withResolvers()
  cdp.send = method => {
    assert.equal(method, 'Runtime.evaluate')
    started.resolve()
    return script.promise
  }
  const caller = new AbortController()
  const reading = tab.run('eval', { expression: 'document.title' }, caller.signal)
  await started.promise
  caller.abort(new Error('cancel reading'))
  await assert.rejects(reading, /cancel reading/)
  let dispatched = false
  const next = tab.deferUntilIdle(() => { dispatched = true }, new AbortController().signal)
  assert.ok(next instanceof Promise)
  assert.equal(dispatched, false)
  script.resolve({ result: { value: 'done' } })
  await next
  assert.equal(dispatched, true)
})

test('switching tabs between chord keys releases only the modifier that reached the original tab', async () => {
  const events = []
  const cdp = Object.assign(new EventEmitter(), { async send(method, params) {
    if (method === 'Target.getTargetInfo') return { targetInfo: { targetId: 'page-a' } }
    if (method === 'Input.dispatchKeyEvent') events.push([params.type, params.key])
  } })
  const page = Object.assign(new EventEmitter(), {
    context: () => ({ newCDPSession: async () => cdp }), url: () => 'about:blank',
  })
  const conversation = {
    host: { trackFrames() {} }, tabs: new Map(), syncNativeSelection: async () => events.length ? other : tab,
  }
  const other = { id: 'b' }
  const tab = createPage(page, conversation, {
    downloads: {}, capabilities: () => ({}), settings: { options: { headless: true } },
  })
  conversation.tabs.set(tab.id, tab).set(other.id, other)
  conversation.active = tab
  await assert.rejects(tab.run('key', { key: 'Shift+Space' }, new AbortController().signal), /selected tab changed/i)
  assert.deepEqual(events, [['keyDown', 'Shift'], ['keyUp', 'Shift']])
})

test('over-budget and disabled downloads are cancelled and cannot publish an artifact', async t => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-pw-download-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const store = new DownloadStore(root, { BROWSER_USE_DOWNLOAD_MAX_FILE_BYTES: '8' })
  const calls = []
  const session = Object.assign(new EventEmitter(), { async send(method, params) { calls.push({ method, ...params }) } })
  let enabled = true
  const manager = await store.attach(session, () => 'A', () => enabled)
  for (const filename of ['oversize', 'disabled']) {
    const guid = randomUUID()
    session.emit('Browser.downloadWillBegin', { guid, suggestedFilename: filename })
    writeFileSync(join(calls[0].downloadPath, guid), '0123456789')
    session.emit('Browser.downloadProgress', { guid, receivedBytes: 10, totalBytes: 10, state: 'completed' })
    assert.ok(calls.some(command => command.method === 'Browser.cancelDownload' && command.guid === guid))
    assert.equal(store.list('A').at(-1).state, 'failed')
    assert.equal(store.list('A').at(-1).path, undefined)
    assert.equal(existsSync(join(calls[0].downloadPath, guid)), false)
    enabled = false
  }
  assert.deepEqual(store.list('B'), [])
  manager.dispose()
  assert.equal(existsSync(calls[0].downloadPath), false)
})

test('overlapping download starts share quota once Chromium reports their lengths', async t => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-pw-quota-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const store = new DownloadStore(root, {
    BROWSER_USE_DOWNLOAD_MAX_DIRECTORY_BYTES: '32', BROWSER_USE_DOWNLOAD_MAX_FILE_BYTES: '32',
  })
  const session = Object.assign(new EventEmitter(), { async send() {} })
  const manager = await store.attach(session, () => 'A', () => true)
  const [first, second] = [randomUUID(), randomUUID()]
  for (const guid of [first, second]) {
    session.emit('Browser.downloadWillBegin', { guid, suggestedFilename: 'part.bin' })
    session.emit('Browser.downloadProgress', { guid, receivedBytes: 0, totalBytes: 0, state: 'inProgress' })
  }
  const progress = (guid, totalBytes) => session.emit('Browser.downloadProgress', {
    guid, receivedBytes: 1, totalBytes, state: 'inProgress',
  })
  progress(first, 0)
  assert.equal(store.available(), 0, 'an unknown-length transfer reserves its maximum')
  progress(first, 16)
  assert.equal(store.available(), 16)
  progress(second, 16)
  assert.equal(store.available(), 0)
  assert.ok(store.list('A').every(d => !d.error && d.totalBytes === 16))
  manager.dispose()
  assert.equal(store.available(), 32)
})

test('browser-wide download events retain their frame owner and closing one conversation cancels only its transfers', async t => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-pw-owners-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const store = new DownloadStore(root, {})
  const commands = []
  const session = Object.assign(new EventEmitter(), { async send(method, params) { commands.push({ method, ...params }) } })
  const manager = await store.attach(session, frame => ({ 'frame-a': 'A', 'frame-b': 'B' })[frame], () => true)
  const begin = frameId => {
    const guid = randomUUID()
    session.emit('Browser.downloadWillBegin', { guid, frameId, suggestedFilename: 'same.txt' })
    writeFileSync(join(commands[0].downloadPath, guid), 'ok')
    return guid
  }
  const a = begin('frame-a')
  const b = begin('frame-b')
  const other = begin('unknown')
  manager.cancel('A', 'conversation closed')
  assert.deepEqual(commands.filter(c => c.method === 'Browser.cancelDownload').map(c => c.guid), [other, a])
  for (const guid of [a, b, other]) {
    session.emit('Browser.downloadProgress', { guid, totalBytes: 2, receivedBytes: 2, state: 'completed' })
  }
  assert.deepEqual(store.list('A').map(d => [d.id, d.state]), [[a, 'failed']])
  assert.deepEqual(store.list('B').map(d => [d.id, d.state]), [[b, 'completed']])
  assert.equal(store.history.size, 2)
  assert.equal(existsSync(join(commands[0].downloadPath, other)), false)
  manager.dispose()
})

test('an unusable download directory is diagnosed at file use and does not prevent session setup', async t => {
  const tmp = mkdtempSync(join(tmpdir(), 'dsh-pw-dir-'))
  t.after(() => rmSync(tmp, { recursive: true, force: true }))
  const invalid = join(tmp, 'not-a-directory')
  writeFileSync(invalid, 'fixture')
  for (const root of [invalid, 'relative/path']) {
    const store = new DownloadStore(root, {})
    const session = Object.assign(new EventEmitter(), { async send() {} })
    const manager = await store.attach(session, () => 'A', () => true)
    const guid = randomUUID()
    session.emit('Browser.downloadWillBegin', { guid, suggestedFilename: 'test.txt' })
    session.emit('Browser.downloadProgress', { guid, receivedBytes: 0, totalBytes: 0, state: 'canceled' })
    const [failure] = store.list('A')
    assert.equal(failure.state, 'failed')
    assert.match(failure.error, /not-a-directory|BROWSER_USE_DOWNLOAD_DIR/)
    assert.equal(failure.path, undefined)
    manager.dispose()
  }
})
