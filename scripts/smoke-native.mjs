// Opt-in real browser check. Uses only a temporary profile and loopback pages.
// CI runs it against the installed artifact, independently of the headless suite.
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'

const root = process.argv[2] ? pathToFileURL(resolve(process.argv[2]) + sep) : new URL('../', import.meta.url)
const { PlaywrightClient } = await import(new URL('src/playwright-client.js', root))
if (!['win32', 'darwin'].includes(process.platform)) throw new Error('Run this check on Windows or macOS')
// Record the process before window creation. A failed first navigation must
// still count in the foreground sampler, including after an idle restart.
const { NativeWindows } = await import(new URL('src/native-window.js', root))
const start = NativeWindows.prototype.start
const pids = new WeakMap()
NativeWindows.prototype.start = async function () {
  const { processInfo } = await this.host.session.send('SystemInfo.getProcessInfo')
  const pid = processInfo.find(p => p.type === 'browser').id
  console.log('Native browser PID', pid)
  pids.set(this.host, pid)
  const { product, userAgent } = await this.host.session.send('Browser.getVersion')
  assert.match(product, /^Chrome\//)
  assert.doesNotMatch(userAgent, /\bEdg(?:e)?\//)
  return start.call(this)
}
const home = mkdtempSync(join(tmpdir(), 'dsh-native-smoke-'))
const client = new PlaywrightClient({ windowMode: 'native' }, {
  DSH_HOME: home, BROWSER_USE_SESSION_MODE: 'shared',
  BROWSER_USE_CHANNEL: process.env.BROWSER_USE_CHANNEL,
})
client.configureComponents(['basic', 'read', 'eval'])
const call = (conversationId, op, args = {}, component = 'basic') =>
  client.call(op, { conversationId, component, ...args }, AbortSignal.timeout(30000))
const fixture = createServer((req, res) => {
  const cookies = (req.headers.cookie || '').split('; ')
  const loggedIn = cookies.includes('login=native-test')
  const session = cookies.includes('session=native-test')
  if (req.url === '/login') res.setHeader('Set-Cookie', [
    'login=native-test; HttpOnly; SameSite=Lax; Max-Age=3600; Path=/',
    'session=native-test; HttpOnly; SameSite=Lax; Path=/',
  ])
  res.setHeader('Content-Type', 'text/html; charset=utf-8')
  res.end('<!doctype html><style>body{background:#1060e0}</style><title>' + (loggedIn ? 'Signed in' : 'Guest') +
    '</title><p id="session">' + (session ? 'Current' : 'New') +
    '</p><p>编号 716</p><input id="draft"><button onclick="out.textContent=draft.value">Preview</button><output id="out"></output>')
})
try {
  fixture.listen(0, '127.0.0.1')
  await once(fixture, 'listening')
  const url = 'http://127.0.0.1:' + fixture.address().port + '/'
  const open = async id => {
    const start = performance.now()
    if (id === 'A') {
      await call(id, 'tabs', { action: 'new' })
      const page = client.conversations.get(id).active.page
      console.log('Initial native viewport', await page.evaluate(() => [innerWidth, innerHeight]))
    }
    const snapshot = await call(id, 'navigate', { url: id === 'A' ? url + 'login' : url })
    const elapsed = Math.round(performance.now() - start)
    const owner = client.conversations.get(id)
    const session = owner.browserSession
    const { bounds } = await session.send('Browser.getWindowBounds', { windowId: owner.windowId })
    const windows = await owner.host.native.worker()
    const state = await windows.evaluate(async windowId => {
      const w = await chrome.windows.get(windowId)
      return { state: w.state, focused: w.focused }
    }, owner.windowId)
    assert.equal(bounds.windowState, 'minimized')
    assert.deepEqual(state, { state: 'minimized', focused: false })
    const pid = pids.get(owner.host)
    assert.ok(pid)
    console.log('Native', id, owner.context.browser().version(), 'PID', pid, 'window', owner.windowId, 'open', elapsed, 'ms')
    const dimensions = await owner.active.page.evaluate(() => [innerWidth, innerHeight])
    console.log('Working native viewport', dimensions)
    assert.ok(dimensions[0] >= 200 && dimensions[1] >= 120)
    return { snapshot, owner, pid }
  }
  assert.ok(client.settings.directMinimize)
  assert.equal(client.settings.idleMs, 10000)
  const first = await open('A')
  assert.equal(first.snapshot.title, 'Guest')
  const { tabId, elements } = first.snapshot
  const ref = elements.find(el => el.selector === '#draft').ref
  await call('A', 'type', { ref, text: 'draft-', mode: 'fast' })
  const secondTab = await call('A', 'tabs', { action: 'new' })
  await call('A', 'navigate', { tabId: secondTab.activeTabId, url: url + 'reference' })
  const { text } = await call('A', 'read', {}, 'read')
  assert.match(text, /716/)
  await call('A', 'type', { tabId, ref, text: '716', mode: 'human' })
  assert.equal((await call('A', 'tabs', { action: 'list' })).activeTabId, tabId)
  await call('A', 'click', { ref: elements.find(el => el.kind === 'button').ref })
  assert.equal((await call('A', 'eval', { expression: 'out.textContent' }, 'eval')).value, 'draft-716')
  console.log('Native input and click passed')
  const second = await open('B')
  assert.equal(second.pid, first.pid)
  assert.notEqual(first.owner.windowId, second.owner.windowId)
  assert.equal(second.snapshot.title, 'Signed in')
  assert.equal((await call('B', 'eval', { expression: 'document.querySelector("#session").textContent' }, 'eval')).value, 'Current')
  await assert.rejects(call('B', 'state', { tabId }), /unknown or closed/)
  await call('A', 'close')
  await call('B', 'close')
  assert.equal(first.owner.context.pages().length, 0)
  await wait(5000)
  const next = await open('C')
  console.log('Native PID before and after idle', first.pid, next.pid)
  assert.equal(next.pid, first.pid, 'native idle process must be reused')
  // Closing the last window can end a session on Windows. Check the persistent
  // login separately without saving or re-injecting browser session cookies.
  console.log('Browser session after closing all windows', (await call('C', 'eval', {
    expression: 'document.querySelector("#session").textContent',
  }, 'eval')).value)
  assert.equal(next.snapshot.title, 'Signed in')
  assert.equal((await call('C', 'eval', { expression: 'draft.value' }, 'eval')).value, '')
  const shot = await call('C', 'screenshot')
  assert.equal(Buffer.from(shot.base64, 'base64').readUInt16BE(0), 0xffd8)
  const pixel = await next.owner.active.page.evaluate(async data => {
    const img = new Image()
    img.src = 'data:image/jpeg;base64,' + data
    await img.decode()
    const ctx = document.createElement('canvas').getContext('2d')
    ctx.drawImage(img, -Math.floor(img.width / 2), -Math.floor(img.height / 2))
    return [...ctx.getImageData(0, 0, 1, 1).data]
  }, shot.base64)
  console.log('Native screenshot center pixel', pixel)
  assert.ok(pixel[0] < 35 && pixel[1] > 75 && pixel[1] < 115 && pixel[2] > 200 && pixel[3] === 255)
  const repeat = await call('C', 'screenshot')
  assert.equal(Buffer.from(repeat.base64, 'base64').readUInt16BE(0), 0xffd8)
  assert.equal((await call('C', 'review', { action: 'start' })).native, true)
  await assert.rejects(call('C', 'navigate', { url }), /review is pending/)
  const review = await call('C', 'review', { action: 'pending' })
  await call('C', 'review', { action: 'cancel', id: review.id })
  let previous = next
  for (const id of ['D', 'E', 'F']) {
    const old = previous.owner.host
    await call(previous.owner.id, 'close')
    assert.equal(old.context.pages().length, 0)
    await wait(12000)
    // Wait for shutdown, not just the start of the idle timer callback.
    assert.ok(old.closing, 'browser must expire after 10 seconds of idle time')
    await old.closing
    assert.ok(old.closed)
    console.log('Idle host exited, reopening', id)
    const fresh = await open(id)
    assert.notEqual(fresh.pid, previous.pid)
    assert.equal(fresh.snapshot.title, 'Signed in')
    // A late restore can happen after navigate has already succeeded.
    for (let i = 0; i < 10; i++) {
      await wait(150)
      assert.equal((await call(id, 'state')).title, 'Signed in')
    }
    await call(id, 'type', { ref: fresh.snapshot.elements.find(el => el.selector === '#draft').ref, text: id, mode: 'fast' })
    assert.equal((await call(id, 'eval', { expression: 'draft.value' }, 'eval')).value, id)
    previous = fresh
  }
  console.log('PASS: 5 s warm reuse and 3 idle exits with cold reopens, persistent login and input')
  console.log('PASS: minimized native windows, A/B/A tab selection, input, screenshot, isolated drafts, shared cookie, process reuse and review lock')
  // Simulate an independent Cmd+N window and a tab dragged into it without
  // activating either window or using the user's Chrome profile.
  const owner = previous.owner
  const host = owner.host
  const worker = await host.native.worker()
  const [independent, windowId] = await Promise.all([
    host.context.waitForEvent('page', { timeout: 5000 }),
    worker.evaluate(async () => (await chrome.windows.create({ state: 'minimized', url: 'about:blank' })).id),
  ])
  assert.notEqual(windowId, owner.windowId)
  await independent.goto(url)
  await independent.evaluate(() => { document.querySelector('#draft').value = 'personal' })
  // Change a provisional tab between native selection and the final marker
  // check. Closing the task must not adopt or delete the changed page.
  let changed
  const select = host.native.select.bind(host.native)
  host.native.select = async (...args) => {
    await select(...args)
    changed = host.context.pages().find(p => p.url().startsWith('about:blank#'))
    assert.ok(changed)
    assert.equal(host.owners.has(changed), false)
    await changed.goto(url)
    await changed.evaluate(() => { document.querySelector('#draft').value = 'changed' })
  }
  try {
    await assert.rejects(call('F', 'tabs', { action: 'new' }), /Page changed during Chrome startup/)
  } finally { host.native.select = select }
  assert.equal(await host.route(changed), undefined)
  assert.equal(owner.pages.has(changed), false)
  assert.equal((await call('F', 'tabs', { action: 'list' })).tabs.length, 1)
  await call('F', 'tabs', { action: 'new' })
  const moved = owner.active
  await moved.page.goto(url)
  await moved.page.evaluate(() => { document.querySelector('#draft').value = 'moved' })
  // Delay the first observation of a popup until after a real cross-window
  // move. Deliver the Playwright popup notification before route() finishes.
  const observe = Promise.withResolvers()
  const inspect = host.inspect.bind(host)
  host.inspect = async page => { await observe.promise; return inspect(page) }
  let popup
  try {
    const [page, id] = await Promise.all([
      host.context.waitForEvent('page', { timeout: 5000 }),
      worker.evaluate(async windowId => (await chrome.tabs.create({ windowId, active: false, url: 'about:blank' })).id, owner.windowId),
    ])
    popup = page
    moved.page.emit('popup', popup)
    assert.equal(owner.pages.has(popup), true)
    await worker.evaluate(({ id, windowId }) => chrome.tabs.move(id, { windowId, index: -1 }), { id, windowId })
    await popup.goto(url)
    await popup.evaluate(() => { document.querySelector('#draft').value = 'early move' })
  } finally {
    host.inspect = inspect
    observe.resolve()
  }
  await Promise.all(host.routing)
  assert.equal((await host.inspect(popup)).windowId, windowId)
  await worker.evaluate(async ({ id, windowId }) => {
    await chrome.tabs.move(id, { windowId, index: -1 })
  }, { id: moved.nativeId, windowId })
  await call('F', 'close')
  assert.equal(host.owners.has(independent), false)
  assert.equal(host.owners.has(moved.page), false)
  assert.equal(host.idleTimer, undefined)
  assert.equal(await independent.inputValue('#draft'), 'personal')
  assert.equal(await moved.page.inputValue('#draft'), 'moved')
  assert.equal(await popup.inputValue('#draft'), 'early move')
  assert.equal(await changed.inputValue('#draft'), 'changed')
  assert.equal(host.owners.has(popup), false)
  await popup.close()
  await changed.close()
  console.log('PASS: changed provisional page and popup moved before first observation both retain drafts')
  const nextOwner = (await open('G')).owner
  assert.equal(nextOwner.host, host)
  assert.equal((await call('G', 'tabs', { action: 'list' })).tabs.length, 1)
  await nextOwner.active.page.close()
  await client.closing.get('G')
  assert.equal(await independent.inputValue('#draft'), 'personal')
  await moved.page.close()
  assert.equal(host.closing, undefined)
  await independent.close()
  assert.ok(host.closing, 'closing the last independent tab should retire the host immediately')
  await host.closing
  assert.ok(host.closed)
  console.log('PASS: independent minimized window and moved draft survive tool and manual close, final window exits')
} finally {
  NativeWindows.prototype.start = start
  fixture.closeAllConnections()
  fixture.close()
  await client.dispose()
  rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
}
