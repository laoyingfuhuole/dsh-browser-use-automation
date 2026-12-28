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
  for (const settings of [launchSettings({}, env, 'linux'),
    launchSettings({ windowMode: 'visible' }, env, 'darwin'), launchSettings({}, {}, 'darwin')]) {
    assert.equal(settings.directMinimize, false)
    assert.equal(settings.idleMs, 0)
    assert.ok(settings.options.args.includes('--window-size=1400,900'))
  }
})

test('Windows native startup uses minimized creation and shared reuse on Chrome only when enabled', () => {
  for (const channel of [undefined, 'chrome']) {
    const config = { channel, windowMode: 'native' }
    const shared = launchSettings(config, {}, 'win32')
    assert.equal(shared.options.channel, 'chrome')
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

function windowFixture({ focused = false, actualId = 7, changed = false } = {}) {
  const requests = []
  const page = {
    url: () => page.moved ? 'https://example.org/' : requests[0]?.url,
    close: async () => { page.closed = true },
    evaluate: async (fn, marker) => {
      page.moved = changed
      return runInNewContext('(' + fn.toString() + ')(marker)', {
        marker, location: { href: page.url() }, history: { replaceState: () => { page.cleared = true } },
      })
    },
  }
  const windows = {
    create: async options => { requests.push(options); return { id: 7, focused, state: 'normal' } },
    get: async id => { requests.push(id); return { id, state: 'minimized', focused: false } },
  }
  const worker = {
    url: () => 'chrome-extension://test/worker.js',
    evaluate: (fn, value) => runInNewContext('(' + fn.toString() + ')(value)', { chrome: { windows }, value }),
  }
  const context = { serviceWorkers: () => [worker], waitForEvent: async () => page }
  const native = new NativeWindows(Object.assign(Object.create(BrowserHost.prototype), {
    context, opening: new Set(), abandoned: new Map(), detached: new WeakSet(), inspect: async () => ({ windowId: actualId }),
  }))
  native.url = worker.url()
  return { page, native, requests }
}

test('Chrome window startup confirms minimize after creation without sending focus or geometry', async () => {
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

test('Chrome startup never clears or closes a page changed during the final check', async () => {
  const { native, page } = windowFixture({ changed: true })
  await assert.rejects(native.createMinimizedWindow(), /Page changed/)
  assert.equal(page.closed, undefined)
  assert.equal(page.cleared, undefined)
})

function parkedHost() {
  const counts = { disposed: 0, closed: 0 }
  const host = Object.assign(Object.create(BrowserHost.prototype), {
    members: new Set(), detached: new WeakSet(), ready: Promise.resolve(), native: { async dispose() { counts.disposed++ } },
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

test('independent windows opened during a task or during grace retire only on last close', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  for (const duringTask of [false, true]) {
    const { host, counts } = parkedHost()
    const pages = new Set()
    host.context.pages = () => [...pages]
    if (duringTask) host.members.add('task')
    else host.park(100)
    const open = () => {
      const page = new EventEmitter()
      pages.add(page)
      host.watchPage(page)
      return () => { pages.delete(page); page.emit('close') }
    }
    const closeFirst = open()
    const closeLast = open()
    host.members.clear()
    await host.retireIfEmpty(100)
    t.mock.timers.tick(500)
    assert.equal(host.idleTimer, undefined)
    closeFirst()
    assert.equal(host.closing, undefined)
    closeLast()
    await host.closing
    assert.equal(counts.closed, 1)
  }
})

test('a released task keeps its grace period despite the final page close event', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { host, counts } = parkedHost()
  const page = new EventEmitter()
  host.members.add('task')
  host.watchPage(page)
  page.emit('close')
  host.members.clear()
  await host.retireIfEmpty(100)
  t.mock.timers.tick(99)
  assert.equal(host.closing, undefined)
  t.mock.timers.tick(1)
  await host.closing
  assert.equal(counts.closed, 1)
})

test('only an exact, unclaimed creation marker is cleaned up after timeout', async () => {
  const { host } = parkedHost()
  host.opening = new Set()
  host.abandoned = new Map()
  const closed = []
  const page = url => ({ url: () => url, close: async () => { closed.push(url) } })
  const blank = page('about:blank')
  host.context.waitForEvent = async () => { throw new Error('late') }
  let marker
  await assert.rejects(host.createMarkedPage(url => { marker = url }, assert.fail), /late/)
  assert.equal(host.handleMarker(blank), false)
  assert.equal(host.handleMarker(page(marker + 'other')), false)
  assert.equal(host.handleMarker(page('https://example.org/draft')), false)
  assert.equal(host.handleMarker(page(marker)), true)
  assert.equal(host.handleMarker(page(marker)), false)
  assert.deepEqual(closed, [marker])
  assert.equal(host.opening.size, 0)
  assert.equal(host.abandoned.size, 0)
})

test('failure after page arrival only closes a still-marked blank page', async () => {
  const { host } = parkedHost()
  host.opening = new Set()
  host.abandoned = new Map()
  let marker
  let closed = 0
  const page = { url: () => marker, close: async () => { closed++ } }
  host.context.waitForEvent = async () => page
  host.context.pages = () => [page]
  await assert.rejects(host.createMarkedPage(async url => {
    marker = url
    assert.ok(host.handleMarker(page))
    throw new Error('creation failed')
  }, assert.fail), /creation failed/)
  assert.equal(closed, 1)
  await assert.rejects(host.createMarkedPage(url => { marker = url }, async () => {
    marker = 'https://example.org/draft'
    throw new Error('navigation')
  }), /navigation/)
  assert.equal(closed, 1)
})

test('closing a tab needs a fresh match with its original browser window', async () => {
  const { host } = parkedHost()
  const page = {}
  host.inspect = async () => ({ targetId: 'draft', windowId: 12 })
  let current = 12
  host.session = { async send(method, { targetId }) {
    assert.equal(method, 'Browser.getWindowForTarget')
    assert.equal(targetId, 'draft')
    if (!current) throw new Error('missing window')
    return { windowId: current }
  } }
  assert.ok(await host.inOriginalWindow(page, 12))
  // The first observation was already too late. A matching second lookup
  // cannot prove that the tab still belongs to the task's window (7).
  assert.equal(await host.inOriginalWindow(page, 7), false)
  assert.equal(await host.inOriginalWindow(page, undefined), false)
  current = 24
  assert.equal(await host.inOriginalWindow(page, 12), false)
  current = undefined
  assert.equal(await host.inOriginalWindow(page, 12), false)
})

test('a late marked tab must still be blank and in the requested window at cleanup', async () => {
  for (const change of ['none', 'moved', 'navigated']) {
    const { host } = parkedHost()
    host.opening = new Set()
    host.abandoned = new Map()
    let url
    let closed = 0
    const page = { url: () => url, close: async () => { closed++ } }
    host.context.waitForEvent = async () => { throw new Error('missing event') }
    await assert.rejects(host.createMarkedPage(marker => { url = marker }, assert.fail, 100, 7), /missing event/)
    host.inspect = async () => ({ targetId: 'late', windowId: 7 })
    host.session = { send: async () => {
      if (change === 'navigated') url = 'https://example.test/draft'
      return { windowId: change === 'moved' ? 8 : 7 }
    } }
    assert.equal(host.handleMarker(page), true)
    await tick()
    assert.equal(closed, Number(change === 'none'))
    assert.equal(host.detached.has(page), true)
    assert.equal(await host.route(page), undefined)
  }
})

test('native tab adoption waits for the final marker and rolls back attachment failures', async () => {
  for (const change of ['navigate', 'attachment error', 'late navigation', 'none']) {
    const { owner } = mockWindow()
    const { host } = parkedHost()
    const native = new NativeWindows(host)
    let url, adopted = 0, detached = 0
    const page = {
      url: () => url, isClosed: () => false,
      evaluate: async (_, marker) => {
        assert.equal(adopted, 0)
        if (url !== marker) throw new Error('Page changed during Chrome startup')
        url = 'about:blank'
      },
    }
    host.opening = new Set()
    host.abandoned = new Map()
    host.context.waitForEvent = async () => page
    host.inspect = async () => ({ targetId: 'tab', windowId: 7 })
    native.worker = async () => ({ evaluate: async (_, data) => {
      url = data.url
      host.handleMarker(page)
      return 42
    } })
    native.select = async (_, tab) => {
      assert.equal(tab.nativeId, 42)
      assert.equal(adopted, 0)
      assert.equal(await host.route(page), undefined)
      if (change === 'navigate') url = 'https://example.test/draft'
    }
    owner.adopt = () => {
      adopted++
      assert.equal(url, 'about:blank')
      if (change === 'late navigation') url = 'https://example.test/late'
      return {
        ready: change === 'attachment error' ? Promise.reject(new Error(change)) : Promise.resolve(),
        relinquish: () => detached++,
      }
    }
    if (change === 'none') assert.equal(await native.newTab(owner, signal), page)
    else await assert.rejects(native.newTab(owner, signal), /Page changed|attachment error/)
    assert.equal(adopted, Number(change !== 'navigate'))
    assert.equal(detached, Number(change === 'attachment error' || change === 'late navigation'))
    assert.equal(host.detached.has(page), change !== 'none')
  }
})
