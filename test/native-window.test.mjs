import { runInNewContext } from 'node:vm'
import { BrowserHost } from '../src/playwright-browser.js'
import assert from 'node:assert/strict'
import test from 'node:test'
import { existsSync, readFileSync } from 'node:fs'
import { EventEmitter } from 'node:events'
import { setImmediate as tick } from 'node:timers/promises'
import { PlaywrightClient, launchSettings } from '../src/playwright-client.js'
import { launchSystemBrowser } from '../src/playwright-browser.js'
import { ensureMinimized, NativeWindows, startNativeReview, whileMinimized } from '../src/native-window.js'

const signal = new AbortController().signal

test('native is explicit, keeps legacy visible and headless choices and leaves cold queries lazy', async () => {
  assert.equal(launchSettings({}, {}).native, false)
  assert.equal(launchSettings({}, { BROWSER_USE_HEADLESS: '0' }).native, false)
  const env = { BROWSER_USE_WINDOW_MODE: 'native' }
  const settings = launchSettings({}, env)
  assert.equal(settings.options.headless, false)
  assert.equal(settings.native, true)
  assert.equal(launchSettings({ windowMode: 'headless' }, env).options.headless, true)
  assert.throws(() => launchSettings({ windowMode: 'typo' }), /WINDOW_MODE/)
  const client = new PlaywrightClient({}, env)
  client.configureComponents(['basic'])
  const payload = { conversationId: 'chat', component: 'basic' }
  assert.equal((await client.call('tabs', { ...payload, action: 'list' })).tabs.length, 0)
  await assert.rejects(client.call('review', { ...payload, action: 'start' }), /No existing/)
  assert.equal(client.hosts.size, 0)
  await client.dispose()
})

test('native uses a private pipe, no startup page or debugging port, and cleans up isolated profiles', async () => {
  const context = new EventEmitter()
  let dir
  const chromium = {
    async launchPersistentContext(path, options) {
      dir = path
      assert.ok(existsSync(dir))
      assert.equal(options.ignoreDefaultArgs, true)
      assert.equal(options.headless, false)
      assert.ok(options.args.includes('--remote-debugging-pipe'))
      assert.ok(options.args.includes('--no-startup-window'))
      assert.ok(options.args.includes('--user-data-dir=' + dir))
      assert.ok(!options.args.some(a => /remote-debugging-port|no-sandbox|about:blank/.test(a)))
      return context
    },
  }
  const settings = launchSettings({ windowMode: 'native' }, {})
  const actual = await launchSystemBrowser(chromium, settings, '')
  actual.emit('close')
  assert.equal(existsSync(dir), false)
  const manifest = JSON.parse(readFileSync(new URL('../src/window-helper/manifest.json', import.meta.url), 'utf8'))
  for (const key of ['permissions', 'host_permissions', 'externally_connectable', 'content_scripts']) assert.equal(manifest[key], undefined)
})

function mockWindow() {
  let invalidations = 0
  const tab = { id: 'A', pageTargetId: 'target-A', describe: async () => ({ title: 'Review' }), invalidateRefs: () => invalidations++ }
  const state = { windowId: 7, bounds: { windowState: 'minimized' } }
  const owner = {
    windowId: 7, tabs: new Map([['A', tab]]),
    browserSession: { send: async () => state },
  }
  return { tab, owner, state, count: () => invalidations }
}

test('restored or moved tabs fail closed before dispatch, invalidating old model refs', async () => {
  const { tab, owner, state, count } = mockWindow()
  await ensureMinimized(owner, tab)
  state.windowId = 9
  await assert.rejects(ensureMinimized(owner, tab), /manual use/)
  state.windowId = 7
  state.bounds.windowState = 'normal'
  await assert.rejects(whileMinimized(owner, tab, signal, () => assert.fail('no action permitted')), /manual use/)
  assert.equal(count(), 2)
})

test('in-flight work stops on restore and is never automatically replayed', async t => {
  t.mock.timers.enable({ apis: ['setInterval'] })
  const { tab, owner, state } = mockWindow()
  const started = Promise.withResolvers()
  const task = whileMinimized(owner, tab, signal, current => new Promise((resolve, reject) => {
    started.resolve()
    current.onabort = () => reject(current.reason)
  }))
  await started.promise
  state.bounds.windowState = 'maximized'
  t.mock.timers.tick(150)
  await assert.rejects(task, /manual use/)
})

test('native review returns no URL, stays locked while minimized or open, and ends only after re-minimization', async t => {
  t.mock.timers.enable({ apis: ['setInterval'] })
  const { tab, owner, state, count } = mockWindow()
  const info = await startNativeReview(owner, tab, signal)
  assert.deepEqual(info, { native: true, title: 'Review', tabId: 'A' })
  const review = owner.review
  async function sample(value) {
    state.bounds.windowState = value
    t.mock.timers.tick(400)
    await tick()
  }
  await sample('minimized')
  assert.equal(owner.review, review)
  await sample('normal')
  await sample('fullscreen')
  assert.equal(owner.review, review)
  await sample('minimized')
  assert.equal(owner.review, undefined)
  assert.equal(count(), 1)
  review.close()
  assert.equal(count(), 1)
})

test('missing window helper fails without bringing tabs to the foreground', async () => {
  const { tab, owner } = mockWindow()
  const host = { context: { serviceWorkers: () => [], waitForEvent: async () => { throw new Error('worker offline') } } }
  const native = new NativeWindows(host)
  await assert.rejects(native.select(owner, tab, signal), /worker offline/)
})

test('Mac Chrome requests no window size only for native startup; grace only applies to shared sessions', () => {
  const env = { BROWSER_USE_WINDOW_MODE: 'native' }
  const mac = launchSettings({}, env, 'darwin')
  assert.equal(mac.directMinimize, true)
  assert.equal(mac.minimizedViewport, undefined)
  assert.deepEqual(mac.options.args, [])
  assert.equal(mac.idleMs, 10000)
  assert.equal(launchSettings({}, { ...env, BROWSER_USE_NATIVE_IDLE_MS: '0' }, 'darwin').idleMs, 0)
  for (const value of ['-1', 'abc', '1.5', '2147483648']) {
    assert.throws(() => launchSettings({}, { ...env, BROWSER_USE_NATIVE_IDLE_MS: value }, 'darwin'), /IDLE_MS/)
  }
  for (const mode of ['conversation', 'isolated']) {
    assert.equal(launchSettings({}, { ...env, BROWSER_USE_SESSION_MODE: mode }, 'darwin').idleMs, 0)
  }
  for (const settings of [launchSettings({}, env, 'linux'), launchSettings({ channel: 'msedge' }, env, 'darwin'),
    launchSettings({ windowMode: 'visible' }, env, 'darwin'), launchSettings({}, {}, 'darwin')]) {
    assert.equal(settings.directMinimize, false)
    assert.equal(settings.idleMs, 0)
    assert.ok(settings.options.args.includes('--window-size=1400,900'))
  }
})

test('Windows native startup uses minimized creation and shared reuse on Chrome and Edge only when enabled', () => {
  for (const channel of [undefined, 'chrome', 'msedge']) {
    const config = { channel, windowMode: 'native' }
    const shared = launchSettings(config, {}, 'win32')
    assert.deepEqual(shared.channels, channel ? [channel] : ['chrome', 'msedge'])
    assert.equal(shared.directMinimize, true)
    assert.deepEqual(shared.minimizedViewport, { width: 1400, height: 900 })
    assert.equal(shared.idleMs, 10000)
    assert.deepEqual(shared.options.args, [])
    assert.equal(launchSettings(config, { BROWSER_USE_NATIVE_IDLE_MS: '0' }, 'win32').idleMs, 0)
    for (const mode of ['conversation', 'isolated']) {
      assert.equal(launchSettings(config, { BROWSER_USE_SESSION_MODE: mode }, 'win32').idleMs, 0)
    }
    for (const windowMode of [undefined, 'headless', 'visible']) {
      const other = launchSettings({ channel, windowMode }, {}, 'win32')
      assert.equal(other.directMinimize, false)
      assert.equal(other.minimizedViewport, undefined)
      assert.equal(other.idleMs, 0)
      assert.equal(other.options.headless, windowMode !== 'visible')
    }
  }
})

test('Windows provides a usable renderer only for collapsed minimized tabs and restores native sizing on handoff', async t => {
  t.mock.timers.enable({ apis: ['setInterval'] })
  const { owner, tab, state, count } = mockWindow()
  const native = new NativeWindows({})
  owner.lifetime = new AbortController()
  const size = { width: 1220, height: 740 }
  const calls = []
  const view = { clientWidth: 1080, clientHeight: 720 }
  const session = { async send(method, params) {
    if (method === 'Page.getLayoutMetrics') return { cssVisualViewport: view }
    calls.push([method, params])
  } }
  const page = () => Object.assign(new EventEmitter(), { isClosed: () => false })
  tab.page = page()
  await native.prepareViewport(owner, tab, session, size)
  assert.equal(owner.viewportOverrides, undefined)
  view.clientHeight = 0
  await native.prepareViewport(owner, tab, session, size)
  assert.deepEqual(calls, [['Emulation.setDeviceMetricsOverride', { ...size, mobile: false, deviceScaleFactor: 0 }]])
  const second = { ...tab, page: page() }
  await native.prepareViewport(owner, second, session, size)
  assert.equal(owner.viewportOverrides.pending.size, 2)
  second.page.emit('close')
  t.mock.timers.tick(300)
  await tick()
  assert.equal(calls.length, 2)
  state.bounds.windowState = 'normal'
  t.mock.timers.tick(300)
  await tick()
  assert.deepEqual(calls.slice(2), [['Emulation.clearDeviceMetricsOverride', undefined]])
  assert.equal(count(), 1)
  assert.equal(owner.viewportOverrides, undefined)
  await assert.rejects(native.prepareViewport(owner, tab, session, size), /manual use/)
  assert.equal(calls.length, 3)
})

test('native capture rejects incomplete or oversized images and detaches diagnostics without touching a website', async () => {
  const full = { layerId: 'a', drawsContent: true, width: 1200, height: 800 }
  for (const layers of [[], [full, { ...full, layerId: 'b' }], [{ ...full, width: 100 }], [{ ...full, transform: [2] }], [{ ...full, width: 12000 }]]) {
    const cdp = new EventEmitter()
    let detached = false
    cdp.detach = async () => { detached = true }
    cdp.send = async method => {
      if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'frame' } } }
      if (method === 'Page.createIsolatedWorld') return { executionContextId: 1 }
      if (method === 'LayerTree.enable') cdp.emit('LayerTree.layerTreeDidChange', { layers })
      if (method === 'Runtime.evaluate') return { result: { value: 1 } }
      if (method === 'Page.getLayoutMetrics') return { cssVisualViewport: {
        clientWidth: layers[0]?.width === 12000 ? 12000 : 1200, clientHeight: 800, scale: 1,
      } }
      assert.ok(/^(DOM|Overlay)\.|^LayerTree\.enable$/.test(method), method)
    }
    const page = { frames: () => [{}], context: () => ({ newCDPSession: async () => cdp }) }
    await assert.rejects(new NativeWindows({}).captureViewport({ page }, signal), /Cannot verify/)
    assert.equal(detached, true)
  }
})

function windowFixture({ focused = false, actualId = 7, platform = 'darwin', agent = 'Chrome/159', samples = [] } = {}) {
  const requests = []
  const corrections = []
  let sample = {}
  let reads = 0
  const page = {
    url: () => sample.url ?? requests[0]?.url,
    close: async () => { page.closed = true },
    evaluate: async (fn, marker) => runInNewContext('(' + fn.toString() + ')(marker)', {
      marker, location: { href: page.url() }, history: { replaceState: () => { page.cleared = true } },
    }),
  }
  const windows = {
    create: async options => { requests.push(options); return { id: 7, focused, state: samples.length ? 'minimized' : 'normal' } },
    get: async id => {
      requests.push(id)
      return { id, state: sample.extension ?? 'minimized', focused: sample.focused ?? false, tabs: sample.tabs ?? [{}] }
    },
  }
  const worker = {
    url: () => 'chrome-extension://test/worker.js',
    evaluate: (fn, value) => runInNewContext('(' + fn.toString() + ')(value)', { chrome: { windows }, value }),
  }
  const context = { pages: () => [], serviceWorkers: () => [worker], waitForEvent: async () => page }
  const client = { settings: launchSettings({ windowMode: 'native' }, {}, platform) }
  const session = {
    async send(method, args) {
      if (method === 'Extensions.loadUnpacked') return { id: 'test' }
      if (method === 'Browser.getVersion') {
        assert.equal(platform, 'win32')
        return { userAgent: agent, product: 'Chrome/159' }
      }
      if (method === 'Browser.setWindowBounds') { corrections.push(args); return }
      assert.equal(method, 'Browser.getWindowForTarget')
      assert.deepEqual(args, { targetId: 'target-7' })
      sample = samples[reads++] ?? sample
      return { windowId: sample.id ?? 7, bounds: { windowState: sample.cdp ?? 'minimized' } }
    },
  }
  const native = new NativeWindows({ client, session, context, inspect: async () => ({ windowId: actualId, targetId: 'target-7' }) })
  native.url = worker.url()
  return { page, native, requests, corrections }
}

test('Mac window startup confirms minimize after creation without sending focus or geometry', async () => {
  const { native, page, requests } = windowFixture()
  assert.equal(await native.createMinimizedWindow(), page)
  assert.equal(page.cleared, true)
  assert.equal(page.closed, undefined)
  assert.equal(requests.length, 2)
  assert.deepEqual(Object.keys(requests[0]).sort(), ['state', 'type', 'url'])
  assert.equal(requests[0].state, 'minimized')
  assert.match(requests[0].url, /^about:blank#/)
  assert.equal(requests[1], 7)
})

test('an unexpectedly focused or mismatched new window is not used or recreated', async () => {
  for (const options of [{ focused: true }, { actualId: 8 }]) {
    const { native, page, requests } = windowFixture(options)
    await assert.rejects(native.createMinimizedWindow(), /did not start minimized|identity changed/)
    assert.equal(requests.length, 1)
    assert.equal(page.closed, true)
    assert.equal(page.cleared, undefined)
  }
})

const edge = { platform: 'win32', agent: 'Chrome/159.0.0.0 Safari/537.36 Edg/159.0.0.0' }

test('Windows Chrome keeps its existing creation path even with Edge configured as fallback', async () => {
  const { native, requests } = windowFixture({ platform: 'win32' })
  await native.start()
  assert.equal(native.windowsEdge, false)
  await native.createMinimizedWindow()
  assert.deepEqual(Object.keys(requests[0]).sort(), ['state', 'type', 'url'])
  assert.equal(requests.length, 2)
})

test('actual Windows Edge after Chrome fallback corrects a late CDP restore before navigation', async () => {
  const { native, page, requests, corrections } = windowFixture({
    ...edge, samples: [{}, { cdp: 'normal' }, { focused: true }, {}],
  })
  await native.start()
  assert.equal(native.windowsEdge, true)
  assert.equal(await native.createMinimizedWindow(), page)
  assert.deepEqual(Object.keys(requests[0]).sort(), ['state', 'type', 'url'])
  assert.equal(requests[0].state, 'minimized')
  assert.ok(requests.length > 4)
  assert.ok(requests.slice(1).every(id => id === 7))
  assert.deepEqual(corrections, [{ windowId: 7, bounds: { windowState: 'minimized' } }])
  assert.equal(page.cleared, true)
})

test('Edge never minimizes a changed page, moved tab, multi-tab window or maximized window', async () => {
  for (const changed of [{ url: 'https://example.org/' }, { id: 8 }, { tabs: [{}, {}] }, { cdp: 'maximized' }]) {
    const { native, page, corrections } = windowFixture({ ...edge, samples: [{}, { cdp: 'normal', ...changed }] })
    await native.start()
    await assert.rejects(native.createMinimizedWindow(), /identity changed|did not stay minimized/)
    assert.deepEqual(corrections, [])
    assert.equal(page.cleared, undefined)
    if (changed.url) assert.equal(page.closed, undefined)
  }
})

test('Edge startup stops after one failed correction and never hands out a restored page', async () => {
  const { native, page, corrections } = windowFixture({
    ...edge, samples: [{}, { cdp: 'normal', extension: 'normal', focused: true }],
  })
  await native.start()
  await assert.rejects(native.createMinimizedWindow(), /did not stay minimized/)
  assert.equal(corrections.length, 1)
  assert.equal(page.cleared, undefined)
  assert.equal(page.closed, true)
})

function parkedHost() {
  const counts = { disposed: 0, closed: 0 }
  const host = Object.assign(Object.create(BrowserHost.prototype), {
    members: new Set(), ready: Promise.resolve(), native: { async dispose() { counts.disposed++ } },
    context: { pages: () => [], async close() { counts.closed++ } }, onClosed() {},
  })
  return { host, counts }
}

test('a new conversation cancels expiry and disposal closes an idle host', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { host, counts } = parkedHost()
  const client = new PlaywrightClient({}, {})
  client.hosts.set('shared', host)
  host.park(100)
  t.mock.timers.tick(75)
  const owner = { id: 'test' }
  assert.equal(client.acquire(owner), host)
  t.mock.timers.tick(100)
  assert.equal(host.closing, undefined)
  assert.equal(host.idleTimer, undefined)
  host.members.delete(owner)
  host.park(100)
  await client.dispose()
  t.mock.timers.tick(500)
  assert.deepEqual(counts, { disposed: 1, closed: 1 })
  assert.equal(host.idleTimer, undefined)
})

test('only an empty browser with no active conversations expires', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  for (const change of ['none', 'new window', 'active member']) {
    const { host, counts } = parkedHost()
    host.park(1000)
    if (change === 'new window') host.context.pages = () => [{}]
    if (change === 'active member') host.members.add({})
    t.mock.timers.tick(1001)
    await host.closing
    assert.equal(counts.closed, Number(change === 'none'))
  }
})
