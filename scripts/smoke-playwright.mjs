// Exercise the actual plugin entry, Cordis component registrations and DSH tool definitions.
// The local registry and approval responder stand in for an interactive DSH conversation.
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { basename, join, resolve, sep } from 'node:path'
import { tmpdir } from 'node:os'
import { pathToFileURL } from 'node:url'
import { setTimeout as sleep } from 'node:timers/promises'

// CI passes the installed tarball directory. All plugin modules must resolve from that copy.
const root = process.argv[2] ? pathToFileURL(resolve(process.argv[2]) + sep) : new URL('../', import.meta.url)
const { apply } = await import(new URL('index.js', root))
const { mountComponent } = await import(new URL('src/component.js', root))
const { PlaywrightClient } = await import(new URL('src/playwright-client.js', root))
const directory = mkdtempSync(join(tmpdir(), 'dsh-playwright-smoke-'))
const partBytes = 512 * 1024
Object.assign(process.env, {
  DSH_HOME: directory, BROWSER_USE_USER_DATA_DIR: directory, BROWSER_USE_DOWNLOAD_DIR: join(directory, 'downloads'),
  BROWSER_USE_SESSION_MODE: 'shared',
  BROWSER_USE_DOWNLOAD_MAX_FILE_BYTES: String(2 * partBytes), BROWSER_USE_DOWNLOAD_MAX_DIRECTORY_BYTES: String(2 * partBytes),
})
const fixture = `<!doctype html><meta charset="utf-8"><title>DSH Playwright 验证</title>
<h1>浏览器操作验证</h1><p>这是在本机提供的测试页。</p>
<label>消息 <input id="message"></label><button id="commit" onclick="out.textContent=message.value">保存</button>
<output id="out"></output><a id="popup" href="/next" target="_blank">新标签</a>
<button id="dialog" onclick="out.textContent=prompt('请输入备注','')">备注</button>
<a id="concurrent" href="/concurrent" download>并发下载</a>
<input type="file" id="upload"><a id="download" href="/file" download>下载</a>`
let slowAsset
const heldDownloads = new Set()
const server = createServer((req, res) => {
  if (req.url === '/login') res.setHeader('Set-Cookie', 'dsh_fixture=logged-in; HttpOnly; SameSite=Lax; Max-Age=3600; Path=/')
  if (req.url === '/account') {
    const signedIn = (req.headers.cookie ?? '').split('; ').includes('dsh_fixture=logged-in')
    res.writeHead(200, { 'Content-Type': 'text/html' })
    return res.end('<title>' + (signedIn ? 'Signed in' : 'Guest') + '</title><input id="draft">')
  }
  if (req.url === '/slow-asset') { slowAsset = res; return }
  if (req.url === '/no-response' || req.url === '/stuck-image') return
  if (req.url === '/stuck-form') {
    res.writeHead(200, { 'Content-Type': 'text/html' })
    return res.end('<title>Partial</title><input id="message" value="draft"><img src="/stuck-image">')
  }
  if (req.url === '/slow-form') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
    return res.end('<!doctype html><html style="scroll-behavior:smooth"><title>慢表单</title>' +
      '<div style="height:300vh"></div><button id="save" disabled onclick="this.textContent=\'已保存\'">保存</button><img src="/slow-asset">' +
      '<script>window.addEventListener("load", () => document.querySelector("#save").disabled = false)</script>')
  }
  if (req.url === '/concurrent') {
    res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Disposition': 'attachment; filename="part.bin"', 'Content-Length': partBytes })
    res.write(Buffer.alloc(4096))
    heldDownloads.add(res)
    res.once('close', () => heldDownloads.delete(res))
    return
  }
  if (req.url === '/file') {
    res.writeHead(200, { 'Content-Disposition': 'attachment; filename="fixture.txt"', 'Content-Type': 'application/octet-stream' })
    return res.end('download fixture')
  }
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
  res.end(req.url === '/next' ? '<title>第二页</title><h1>第二页</h1><p>资料编号 716</p><input id="reference">' : fixture)
})
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
const origin = 'http://127.0.0.1:' + server.address().port
const registry = new Map()
const approvals = []
let core
const ctx = {
  effect: callback => callback(), provide: (_name, value) => { core = value },
  get: name => name === 'browserUse' ? core : name === 'userQuestions' ? { async ask({ questions: [q] }) {
    approvals.push(q.detail)
    return { answers: [{ id: q.id, selected: [q.intent.approve] }] }
  } } : undefined,
  systemPrompt: { section: () => () => {} }, tools: { register: definition => registry.set(definition.name, definition) },
}
const covered = new Set()
const call = (name, args = {}, id = 'A', signal = AbortSignal.timeout(20_000)) => {
  covered.add(name)
  return registry.get('browser_use_' + name).execute(args, { agent: { id }, signal })
}
async function poll(check) {
  for (let i = 0; i < 100; i++) {
    const value = await check()
    if (value) return value
    await sleep(40)
  }
  throw new Error('fixture condition timed out')
}
async function checkComponentCleanup() {
  // Simulate failures from both the tool registry and the prompt provider.
  // The component's lease must still be revoked and remountable.
  const entries = new Map()
  let cleanup
  let count = 0
  const broken = {
    ...ctx,
    effect: setup => { cleanup = setup() },
    tools: { register(tool) {
      entries.set(tool.name, tool)
      return () => {
        if (++count === 2) throw new Error('injected registry failure')
        entries.delete(tool.name)
      }
    } },
    systemPrompt: { section: () => () => { throw new Error('injected prompt failure') } },
  }
  mountComponent(broken, 'basic')
  const registered = entries.size
  assert.throws(cleanup, error => error instanceof AggregateError && error.errors.length === 2)
  cleanup()
  assert.equal(count, registered)
  assert.equal(entries.size, 1)
  assert.equal(core.leases.has('basic'), false)
  const [stale] = entries.values()
  await assert.rejects(stale.execute({}, { agent: { id: 'disabled' } }), /component disabled/)
}

async function checkToolArguments() {
  const id = 'argument-validation'
  const tool = (name, args = {}) => call(name, args, id)
  await assert.rejects(tool('open', { url: 'file:///invalid' }), /unsupported URL protocol/)
  await assert.rejects(tool('scroll', { deltaY: 0 }), /cannot both be zero/)
  for (const key of ['url', 'text', 'selector']) {
    await assert.rejects(tool('wait', { [key]: '  ' }), new RegExp('wait ' + key + ' must be'))
  }
  assert.equal(core.client.conversations.has(id), false)
  const url = 'data:text/html,' + encodeURIComponent('<title>Input check</title><div style="width:300vw">a test b</div>')
  assert.equal((await tool('open', { url })).title, 'Input check')
  assert.equal((await tool('wait')).ready, true)
  assert.equal((await tool('wait', { text: ' test ', selector: 'div', url: 'data:' })).ready, true)
  assert.equal((await tool('wait', { text: '  test ', timeoutMs: 250 })).ready, false)
  assert.equal((await tool('scroll', { deltaX: 120, deltaY: 0 })).deltaX, 120)
  await tool('close')
  console.log('PASS: component cleanup after errors, URL protocols, horizontal scroll and wait conditions')
}

async function checkReview() {
  const tool = (op, args = {}) => call(op, args, 'review')
  await assert.rejects(tool('review'), /No existing/)
  if (!core.client.settings.options.headless) return
  const { tabId, elements } = await tool('open', { url: origin })
  const owner = core.client.conversations.get('review')
  const original = owner.target(tabId).page
  const input = elements.find(el => el.selector === '#message')
  const save = elements.find(el => el.selector === '#commit')
  await tool('type', { ref: input.ref, text: '未提交', mode: 'fast' })
  await tool('tabs', { action: 'new' })
  const { url } = await tool('review', { tabId })
  assert.equal(original, owner.active.page)
  assert.equal(await original.inputValue('#message'), '未提交')
  await assert.rejects(tool('eval', { expression: 'message.value = 0' }), /review is pending/)
  await assert.rejects(tool('close'), /review is pending/)
  await assert.rejects(tool('tabs', { action: 'new' }), /review is pending/)
  assert.ok((await call('state')).title)
  // A separate, headless viewer exercises the real user-facing HTML and input routing.
  const context = await owner.context.browser().newContext({ viewport: { width: 1000, height: 760 } })
  try {
    const viewer = await context.newPage()
    viewer.setDefaultTimeout(6000)
    viewer.on('pageerror', error => console.error('review UI:', error.message))
    await viewer.goto(url)
    const image = viewer.locator('#page')
    await image.waitFor()
    assert.equal(await original.locator('[data-dsh-cursor]').count(), 0)
    assert.equal(viewer.url(), new URL(url).origin + '/')
    assert.equal(await viewer.textContent('#site'), origin)
    await viewer.reload()
    await image.waitFor()
    const click = async el => {
      const box = await image.boundingBox()
      const size = original.viewportSize()
      await viewer.mouse.click(box.x + el.x * box.width / size.width, box.y + el.y * box.height / size.height)
    }
    await click(save)
    await viewer.click('#control')
    await viewer.waitForSelector('body.active')
    assert.equal(await original.textContent('#out'), '')
    await click(input)
    await viewer.keyboard.press('ControlOrMeta+a')
    await viewer.keyboard.insertText('人工修改')
    await poll(async () => await original.inputValue('#message') === '人工修改')
    await click(save)
    await poll(async () => await original.textContent('#out') === '人工修改')
    await original.evaluate(() => history.pushState({}, '', '#submitted'))
    await viewer.waitForSelector('body:not(.active)')
    assert.equal(await viewer.textContent('#control'), '接手操作')
    await viewer.click('#finish')
    await viewer.waitForFunction(() => document.querySelector('#status').textContent.includes('已结束'))
    assert.equal((await tool('eval', { expression: 'message.value' })).value, '人工修改')
    await assert.rejects(tool('click', { ref: save.ref }), /ref/i)
    await tool('review')
    assert.equal((await tool('review', { action: 'cancel' })).cancelled, true)
    await tool('close')
  } finally { await context.close() }
  console.log('PASS: original draft, private viewer reload, preview, human editing and submission, release and cancellation')
}

async function checkBeforeUnload() {
  const tool = (name, args = {}, signal) => call(name, args, 'leave-form', signal)
  await tool('open', { url: origin + '/next' })
  const { tabId, elements } = await tool('open', { url: origin })
  const ref = elements.find(el => el.selector === '#message').ref
  await tool('click', { ref })
  await tool('type', { ref, text: 'unsaved' })
  await tool('eval', { expression: "window.onbeforeunload = e => {e.preventDefault(); e.returnValue = true}; true" })
  for (const [name, accept] of [['back', false], ['reload', false], ['open', false], ['back', true]]) {
    await assert.rejects(tool(name, name === 'open' ? { url: origin + '/next' } : {}, AbortSignal.timeout(3000)), /beforeunload request is pending/)
    const request = (await tool('requests')).requests.find(r => r.kind === 'beforeunload')
    assert.equal(request.url, origin + '/')
    const approvalCount = approvals.length
    const result = await tool('respond', { tabId, requestId: request.id, accept })
    assert.equal(result.accepted, accept)
    assert.equal(approvals.length, approvalCount + Number(accept))
    assert.equal((await tool('state', {}, AbortSignal.timeout(3000))).url, accept ? origin + '/next' : origin + '/')
    if (!accept) assert.equal((await tool('eval', { expression: 'message.value' })).value, 'unsaved')
    assert.ok((await tool('requests')).audit.some(r => r.id === request.id && r.outcome === (accept ? 'accepted' : 'dismissed')))
  }
  await tool('close')
}

async function checkSharedWindows() {
  const a = (op, args = {}) => call(op, args, 'window-A')
  const b = (op, args = {}) => call(op, args, 'window-B')
  const [first, second] = await Promise.all([
    a('open', { url: origin + '/login' }), b('open', { url: origin }),
  ])
  const left = core.client.conversations.get('window-A')
  const right = core.client.conversations.get('window-B')
  assert.equal(left.context, right.context)
  async function nativeWindow(owner, tabId) {
    const tab = owner.target(tabId)
    await tab.ready
    return (await owner.browserSession.send('Browser.getWindowForTarget', { targetId: tab.pageTargetId })).windowId
  }
  const windowA = await nativeWindow(left, first.tabId)
  const windowB = await nativeWindow(right, second.tabId)
  assert.notEqual(windowA, windowB)
  const account = await b('open', { url: origin + '/account' })
  assert.equal(account.title, 'Signed in')
  const [newA, newB] = await Promise.all([a('tabs', { action: 'new' }), b('tabs', { action: 'new' })])
  assert.equal(await nativeWindow(left, newA.activeTabId), windowA)
  assert.equal(await nativeWindow(right, newB.activeTabId), windowB)
  assert.deepEqual(new Set(newA.tabs.map(t => t.id)), new Set([first.tabId, newA.activeTabId]))
  assert.deepEqual(new Set(newB.tabs.map(t => t.id)), new Set([second.tabId, newB.activeTabId]))
  await Promise.all([
    a('type', { tabId: first.tabId, ref: first.elements.find(el => el.selector === '#message').ref, text: 'draft A' }),
    b('type', { tabId: second.tabId, ref: account.elements.find(el => el.selector === '#draft').ref, text: 'draft B' }),
  ])
  assert.equal((await a('tabs', { action: 'list' })).activeTabId, first.tabId)
  assert.equal((await b('tabs', { action: 'list' })).activeTabId, second.tabId)
  await assert.rejects(b('state', { tabId: first.tabId }), /unknown or closed/)
  await left.target(first.tabId).page.evaluate(() => { window.open('/next', '_blank', 'noopener') })
  await poll(async () => (await a('tabs', { action: 'list' })).tabs.length === 3)
  assert.equal((await b('tabs', { action: 'list' })).tabs.length, 2)
  const source = left.target(first.tabId).page
  const frameURL = origin.replace('127.0.0.1', 'localhost')
  await source.evaluate(url => {
    const frame = document.createElement('iframe')
    frame.src = url
    document.body.append(frame)
  }, frameURL)
  const child = await poll(() => source.frames().find(frame => frame.url() === frameURL + '/'))
  await child.evaluate(() => {
    const frame = document.createElement('iframe')
    frame.src = '/?nested'
    document.body.append(frame)
  })
  const nested = await poll(() => child.childFrames().find(frame => frame.url().endsWith('/?nested')))
  await nested.locator('#download').click()
  const transfer = await poll(async () => (await a('downloads')).downloads.find(item => item.state === 'completed'))
  assert.equal(readFileSync(transfer.path, 'utf8'), 'download fixture')
  assert.deepEqual((await b('downloads')).downloads, [])
  await assert.rejects(a('eval', { tabId: first.tabId, expression: "prompt('owned by A')" }), /pending/)
  const request = (await a('requests')).requests.find(item => item.kind === 'prompt')
  assert.equal((await b('requests')).requests.length, 0)
  await assert.rejects(b('respond', { requestId: request.id, accept: false }), /stale/)
  assert.equal((await b('eval', { expression: 'draft.value' })).value, 'draft B')
  await a('respond', { requestId: request.id, accept: false })
  await b('reset', { confirm: true })
  assert.deepEqual((await b('tabs', { action: 'list' })).tabs, [])
  assert.equal((await a('eval', { tabId: first.tabId, expression: 'message.value' })).value, 'draft A')
  assert.equal((await b('open', { url: origin + '/account' })).title, 'Signed in')
  await Promise.all([a('close'), b('close')])
  assert.equal((await call('open', { url: origin + '/account' }, 'after-restart')).title, 'Signed in')
  await call('close', {}, 'after-restart')
  console.log('PASS: shared persistent HttpOnly login, distinct native windows, concurrent tabs and input, private popup/approval routing, reset and restart')
}

async function independentWindow({ host, windowId }) {
  // No opener, separate window, same persistent context, like Cmd+N.
  const [page] = await Promise.all([
    host.context.waitForEvent('page', { timeout: 5000 }),
    host.session.send('Target.createTarget', { url: 'about:blank', newWindow: true }),
  ])
  assert.notEqual((await host.inspect(page)).windowId, windowId)
  return page
}

async function checkIndependentWindows() {
  if (!core.client.settings.options.headless) return
  const client = new PlaywrightClient({ windowMode: 'headless' }, { DSH_HOME: join(directory, 'independent') })
  client.configureComponents(['basic'])
  const run = (op, args = {}) => client.call(op, { component: 'basic', conversationId: 'work', ...args })
  try {
    await run('navigate', { url: origin })
    const owner = client.conversations.get('work')
    const { host } = owner
    const extra = await independentWindow(owner)
    await extra.goto(origin)
    await extra.fill('#message', 'independent draft')
    for (const action of ['close', 'reset', 'manual']) {
      await run('navigate', { url: origin })
      assert.equal((await run('tabs', { action: 'list' })).tabs.length, 1)
      assert.equal(host.owners.has(extra), false)
      if (action === 'manual') {
        const owner = client.conversations.get('work')
        await owner.active.page.close()
        await poll(() => !host.members.size)
      } else await run(action)
      assert.equal(extra.isClosed(), false, action + ' closed an independent window')
      assert.equal(await extra.inputValue('#message'), 'independent draft')
      assert.equal(client.hosts.get('shared'), host)
    }
    // Close a new task before it finishes attaching to the retained process.
    const interrupted = assert.rejects(run('navigate', { url: origin }), /conversation closed/)
    await run('close')
    await interrupted
    assert.equal(extra.isClosed(), false, 'cancelled startup closed an independent window')
    await extra.close()
    await poll(() => host.closed && !client.hosts.size)
    console.log('PASS: independent draft survives close, reset, manual close and fresh conversations; last window exits')
  } finally { await client.dispose() }
}

async function checkPrivateProfiles() {
  for (const mode of ['conversation', 'isolated']) {
    const client = new PlaywrightClient({}, { ...process.env, BROWSER_USE_SESSION_MODE: mode })
    client.configureComponents(['basic'])
    const open = (conversationId, path) => client.call('navigate', { conversationId, component: 'basic', url: origin + path })
    try {
      await open('legacy-A', '/login')
      assert.equal((await open('legacy-B', '/account')).title, 'Guest')
      assert.equal((await open('legacy-A', '/account')).title, 'Signed in')
      await client.call('close', { conversationId: 'legacy-A', component: 'basic' })
      assert.equal((await open('legacy-A', '/account')).title, mode === 'isolated' ? 'Guest' : 'Signed in')
      if (mode === 'isolated' && client.settings.options.headless) {
        await open('legacy-A', '/login')
        const previous = client.conversations.get('legacy-A')
        const extra = await independentWindow(previous)
        await extra.goto(origin + '/account')
        await client.call('reset', { conversationId: 'legacy-A', component: 'basic' })
        assert.equal((await open('legacy-A', '/account')).title, 'Guest')
        assert.notEqual(client.conversations.get('legacy-A').host, previous.host)
        assert.equal(await extra.title(), 'Signed in')
        await extra.close()
        await poll(() => previous.host.closed)
      }
    } finally { await client.dispose() }
  }
  console.log('PASS: per-conversation persistent and isolated temporary profiles')
}

async function checkTabLifecycle() {
  const id = 'tab-lifecycle'
  const tool = (name, args = {}, signal) => call(name, args, id, signal)
  const tabs = []
  for (const label of ['A', 'B', 'C', 'D']) {
    const tabId = (await tool('tabs', { action: 'new' })).activeTabId
    if (!tabs.length) {
      await tool('eval', { expression: 'window.print()' }).catch(error => assert.match(error.message, /print request is pending/))
      const print = await poll(async () => (await tool('requests')).requests.find(r => r.kind === 'print'))
      assert.equal(print.tabId, tabId)
      await tool('respond', { requestId: print.id, accept: false })
    }
    tabs.push(await tool('open', { tabId, url: origin + '/?tab=' + label }))
  }
  const [a, b, c, d] = tabs
  const conversation = core.client.conversations.get(id)
  await tool('tabs', { action: 'select', tabId: b.tabId })
  const closed = await tool('tabs', { action: 'close', tabId: b.tabId })
  const { targetInfos } = await conversation.browserSession.send('Target.getTargets', { filter: [{ type: 'tab' }] })
  const activeTabs = targetInfos.filter(info => info.embedderData?.tabActive)
  const windows = await Promise.all(activeTabs.map(info =>
    conversation.browserSession.send('Browser.getWindowForTarget', { targetId: info.targetId })))
  const selectedTabs = activeTabs.filter((_, i) => windows[i].windowId === conversation.windowId)
  assert.equal(selectedTabs.length, 1, 'one selected tab in the conversation window')
  const [selected] = selectedTabs
  assert.equal(closed.tabs.find(tab => tab.id === closed.activeTabId).url, selected.url)
  assert.equal((await tool('state')).url, selected.url)

  const page = conversation.target(a.tabId).page
  const controller = new AbortController()
  const cancelled = assert.rejects(tool('eval', {
    tabId: a.tabId, expression: 'new Promise(resolve => { window.finishReading = resolve })',
  }, controller.signal), /cancel reading/)
  await page.waitForFunction(() => typeof window.finishReading === 'function')
  controller.abort(new Error('cancel reading'))
  await cancelled
  let queried = false
  const sameTab = tool('state', { tabId: a.tabId }).then(result => { queried = true; return result })
  try {
    assert.equal((await tool('state', { tabId: c.tabId }, AbortSignal.timeout(3000))).url, c.url)
    await tool('tabs', { action: 'close', tabId: d.tabId }, AbortSignal.timeout(3000))
    assert.equal(queried, false)
  } finally { await page.evaluate(() => window.finishReading('done')) }
  assert.equal((await sameTab).url, a.url)
  await tool('close')
}

async function checkFrameInputs() {
  const id = 'frame-inputs'
  const tool = (name, args = {}) => call(name, args, id)
  const { tabId, elements } = await tool('open', { url: origin })
  const page = core.client.conversations.get(id).target(tabId).page
  const ref = elements.find(el => el.selector === '#message').ref
  await page.evaluate(() => message.addEventListener('input', () => message.blur(), { once: true }))
  await assert.rejects(tool('type', { ref, text: '🍎'.repeat(600), mode: 'fast' }), /256\/600 Unicode code points acknowledged/)
  assert.equal(await page.locator('#message').inputValue(), '🍎'.repeat(256))

  await page.evaluate(() => {
    document.body.append(document.createElement('iframe'))
    const owner = document.createElement('section')
    document.body.append(owner)
    const editor = document.createElement('iframe')
    editor.name = 'editor'
    editor.srcdoc = '<input id="editor"><input id="file" type="file">'
    owner.attachShadow({mode:'closed'}).append(editor)
    window.removeEditor = () => owner.remove()
  })
  const frame = await poll(() => page.frame({ name: 'editor' }))
  await frame.locator('#editor').focus()
  assert.equal((await tool('insert_text', { text: '编辑' })).typed, 2)
  assert.equal(await frame.locator('#editor').inputValue(), '编辑')

  await assert.rejects(tool('click', { ref: elements.find(el => el.selector === '#upload').ref }), /pending/)
  const pendingUpload = async () => poll(async () => (await tool('requests')).requests.find(r => r.kind === 'upload'))
  const topUpload = await pendingUpload()
  await page.locator('body > iframe').evaluate(el => el.remove())
  assert.ok((await tool('requests')).requests.some(r => r.id === topUpload.id))
  const file = join(directory, 'frame-upload.txt')
  writeFileSync(file, 'fixture')
  assert.equal((await tool('upload', { requestId: topUpload.id, paths: [file] })).files, 1)
  assert.equal(await page.locator('#upload').evaluate(el => el.files[0].name), 'frame-upload.txt')

  await frame.locator('#file').click()
  const childUpload = await pendingUpload()
  await page.evaluate(() => window.removeEditor())
  await poll(async () => (await tool('requests')).audit.some(r => r.id === childUpload.id && r.outcome === 'invalidated'))
  await assert.rejects(tool('upload', { requestId: childUpload.id, paths: [file] }), /stale/)
  await tool('close')
}

async function checkSlowNavigation() {
  const tool = (name, args, signal) => call(name, args, 'slow-load', signal)
  const other = await tool('open', { url: origin + '/next' })
  const tabId = (await tool('tabs', { action: 'new' })).activeTabId
  const timeout = assert.rejects(tool('open', { tabId, url: origin + '/slow-form' }), /navigation timed out after 15000ms/)
  await poll(() => slowAsset)
  // A script queued before the deadline must still wait for load. Inspections
  // arriving after the timeout can see the committed document behind that script.
  let scriptRan = false
  const save = tool('eval', { tabId, expression: "document.querySelector('#save').disabled" })
    .then(value => { scriptRan = true; return value })
  const inspect = timeout.then(async () => {
    const inspectTab = name => tool(name, { tabId }, AbortSignal.timeout(3000))
    const state = await inspectTab('state')
    assert.equal(state.title, '慢表单')
    assert.equal(state.readyState, 'interactive')
    assert.equal(readFileSync((await inspectTab('screenshot')).path).readUInt16BE(), 0xffd8)
    const snapshot = await inspectTab('snapshot')
    assert.match((await inspectTab('read')).text, /保存/)
    const otherState = await tool('state', { tabId: other.tabId }, AbortSignal.timeout(3000))
    assert.equal(otherState.title, '第二页', 'another tab must be usable before the slow form finishes')
    assert.equal(scriptRan, false)
    return snapshot.elements.find(el => el.selector === '#save').ref
  }).finally(() => {
    slowAsset.writeHead(204)
    slowAsset.end()
  })
  const [button, ref] = await Promise.all([save, inspect])
  assert.equal(button.value, 'false')
  assert.equal((await tool('tabs', { action: 'list' })).activeTabId, tabId)
  assert.equal((await tool('state', { tabId })).readyState, 'complete')
  assert.equal((await tool('assert', { tabId, js: 'Promise.resolve(false)' })).pass, false)
  assert.equal((await tool('assert', { tabId, js: 'Promise.reject(new Error("failed"))' })).pass, false)
  await tool('click', { tabId, ref })
  assert.equal((await tool('assert', { tabId, js: 'Promise.resolve(document.querySelector("#save").textContent === "已保存")' })).pass, true)
  await tool('close', {})
  console.log('PASS: loading-page inspections, ordered writes, first click with smooth scrolling, async assertions')
}

async function checkNavigationDeadline(committed) {
  const id = 'deadline-' + committed
  const tool = (name, args) => call(name, args, id, AbortSignal.timeout(40000))
  const initial = await tool('open', { url: origin })
  const tab = core.client.conversations.get(id).active
  await tab.page.fill('#message', 'draft')
  await assert.rejects(tool('open', { url: origin + (committed ? '/stuck-form' : '/no-response') }), /navigation timed out/)
  if (committed) assert.equal((await tool('state')).title, 'Partial')
  else await assert.rejects(tool('state'), /not committed/)
  const before = committed ? await tool('snapshot') : initial
  await assert.rejects(tool('eval', { expression: 'message.value = "wrong"' }), /NAVIGATION_TIMEOUT/)
  const state = await tool('state')
  assert.equal(state.title, committed ? 'Partial' : initial.title)
  await assert.rejects(tool('click', { ref: before.elements.find(el => el.selector === '#message').ref }), /stale/)
  assert.equal((await tool('eval', { expression: 'message.value' })).value, 'draft')
  assert.equal((await tool('open', { url: origin + '/next' })).title, '第二页')
  await tool('close')
}

async function checkScriptDeadline() {
  const id = 'script-deadline'
  const tool = (name, args, ms = 40000) => call(name, args, id, AbortSignal.timeout(ms))
  const other = await tool('open', { url: origin + '/next' })
  const tabId = (await tool('tabs', { action: 'new' })).activeTabId
  const initial = await tool('open', { url: origin, tabId })
  const tab = core.client.conversations.get(id).target(tabId)
  const timed = assert.rejects(tool('assert', {
    tabId, js: 'new Promise(resolve => { window.finishScript = resolve })',
  }), /TOOL_TIMEOUT.*after the script was sent/)
  await tab.page.waitForFunction(() => typeof window.finishScript === 'function')
  await assert.rejects(tool('eval', { tabId, expression: 'message.value = "wrong"' }, 200), /TOOL_TIMEOUT.*before this script was sent/)
  const queued = assert.rejects(tool('eval', { tabId, expression: 'message.value = "wrong"' }), /QUEUE_CANCELLED/)
  await Promise.all([timed, queued])
  assert.equal((await tool('state', { tabId: other.tabId }, 3000)).title, '第二页')
  const preview = await tool('state', { tabId }, 5000)
  assert.equal(preview.title, initial.title)
  assert.equal(preview.scriptPending, true)
  await assert.rejects(tool('open', { tabId, url: origin + '/next' }), /TAB_UNRESPONSIVE/)
  await assert.rejects(tool('eval', { tabId, expression: 'message.value = "wrong"' }), /TAB_UNRESPONSIVE/)
  await tab.page.evaluate(() => { document.title = 'Late result'; window.finishScript(true) })
  await poll(() => {
    try { tab.checkPage('snapshot'); return true } catch { return false }
  })
  await assert.rejects(tool('key', { tabId, key: 'Enter' }), /SCRIPT_INTERRUPTED/)
  const fresh = await tool('state', { tabId })
  assert.equal(fresh.title, 'Late result')
  assert.equal(fresh.scriptPending, undefined)
  await assert.rejects(tool('click', { tabId, ref: initial.elements[0].ref }), /stale/)
  assert.equal((await tool('eval', { tabId, expression: 'message.value' })).value, '')
  await tool('close')
}

async function checkFilePickersAndNames() {
  const id = 'file-picker-regressions'
  const tool = (name, args = {}) => call(name, args, id)
  await tool('open', { url: origin })
  const page = core.client.conversations.get(id).active.page
  await page.evaluate(() => {
    const button = document.createElement('button')
    button.id = 'choose'
    button.textContent = 'Choose file'
    button.onclick = () => {
      const input = document.createElement('input')
      input.type = 'file'
      input.onchange = () => { button.textContent = input.files[0].name }
      input.showPicker()
    }
    document.body.append(button)
    const directory = document.createElement('input')
    directory.type = 'file'
    directory.webkitdirectory = true
    directory.id = 'directory'
    document.body.append(directory)
  })
  const { elements } = await tool('snapshot')
  const click = selector => tool('click', { ref: elements.find(el => el.selector === selector).ref })
  const file = join(directory, 'picker.txt')
  writeFileSync(file, 'test upload')
  await assert.rejects(click('#choose'), /upload request is pending/i)
  const request = (await tool('requests')).requests.find(r => r.kind === 'upload')
  const approvalCount = approvals.length
  assert.equal((await tool('upload', { requestId: request.id, paths: [file] })).files, 1)
  assert.equal(await page.locator('#choose').textContent(), 'picker.txt')
  assert.equal(approvals.length, approvalCount + 1)
  assert.deepEqual((await tool('requests')).requests, [])

  await assert.rejects(click('#directory'), /directory pickers are unsupported/i)
  assert.deepEqual((await tool('requests')).requests, [])
  await assert.rejects(click('#upload'), /upload request is pending/i)
  const stale = (await tool('requests')).requests.find(r => r.kind === 'upload')
  await page.locator('#upload').evaluate(el => el.replaceWith(el.cloneNode()))
  await assert.rejects(tool('upload', { requestId: stale.id, paths: [file] }), /original upload input was removed/i)
  assert.deepEqual((await tool('requests')).requests, [])
  assert.equal(await page.locator('#upload').evaluate(el => el.files.length), 0)
  assert.equal(approvals.length, approvalCount + 1)

  await page.evaluate(() => {
    const link = document.createElement('a')
    link.href = URL.createObjectURL(new Blob(['long name fixture']))
    link.download = '测'.repeat(72) + '.txt'
    link.click()
  })
  const saved = await poll(async () => (await tool('downloads')).downloads.find(d => d.state === 'completed' || d.error))
  assert.equal(saved.state, 'completed', saved.error)
  assert.equal(saved.filename, '测'.repeat(58) + '.txt')
  assert.equal(basename(saved.path), saved.filename)
  assert.equal(readFileSync(saved.path, 'utf8'), 'long name fixture')
  await tool('close')
  console.log('PASS: detached file picker, invalid targets before approval, Unicode download extension')
}

try {
  apply(ctx)
  await checkComponentCleanup()
  mountComponent(ctx, 'basic')
  const downloadDir = process.env.BROWSER_USE_DOWNLOAD_DIR
  writeFileSync(downloadDir, 'a regular file in place of the configured download directory')
  const initial = await call('open', { url: origin }, 'bad-directory')
  for (const group of ['read', 'files', 'requests', 'eval']) mountComponent(ctx, group)
  await call('click', { ref: initial.elements.find(el => el.selector === '#download').ref }, 'bad-directory')
  const failed = await poll(async () => (await call('downloads', {}, 'bad-directory')).downloads.find(d => d.state === 'failed'))
  assert.ok(failed.error.includes(downloadDir), failed.error)
  assert.equal((await call('state', {}, 'bad-directory')).title, initial.title)
  rmSync(downloadDir)
  await call('click', { ref: initial.elements.find(el => el.selector === '#download').ref }, 'bad-directory')
  const recovered = await poll(async () => (await call('downloads', {}, 'bad-directory')).downloads.find(d => d.state === 'completed'))
  rmSync(recovered.path)
  await call('close', {}, 'bad-directory')
  const state = join(directory, 'playwright', 'chrome', 'shared', 'Local State')
  assert.ok(JSON.parse(readFileSync(state, 'utf8')).profile, 'expected a saved Chrome profile')
  assert.equal(registry.size, 25)
  assert.deepEqual((await call('tabs', { action: 'list' })).tabs, [])
  const start = performance.now()
  const snapshot = await call('open', { url: origin })
  const coldMs = Math.round(performance.now() - start)
  const tabId = snapshot.tabId
  const ref = selector => snapshot.elements.find(el => el.selector === selector).ref
  const conversation = core.client.conversations.get('A')
  const browser = conversation.context.browser()
  const debug = await conversation.context.newCDPSession(conversation.target(tabId).page)
  const { bounds, windowId } = await debug.send('Browser.getWindowForTarget')
  assert.ok(windowId && bounds.width > 0 && bounds.height > 0)
  console.log('Browser', browser.version(), core.client.settings.options.headless ? 'headless' : 'visible',
    'bounds', bounds.width + '×' + bounds.height, 'first open', coldMs, 'ms')
  const warm = performance.now()
  await call('state', { tabId })
  console.log('Warm state', Math.round(performance.now() - warm), 'ms')
  await call('hover', { ref: ref('#message'), tabId })
  await call('type', { ref: ref('#message'), text: '你好', mode: 'fast', tabId })
  await call('key', { key: 'Space', tabId })
  await call('insert_text', { text: 'Chrome', tabId })
  await call('click', { ref: ref('#commit'), tabId })
  assert.equal((await call('assert', { js: "out.textContent === '你好 Chrome'", tabId })).pass, true)
  assert.equal((await call('wait', { text: '你好 Chrome', tabId })).ready, true)
  await call('scroll', { deltaY: 100, tabId })
  const read = await call('read', { maxChars: 3, tabId })
  assert.equal((await call('read', { cursor: read.nextCursor, tabId })).offset, 3)
  const shot = await call('screenshot', { tabId })
  assert.equal(readFileSync(shot.path).readUInt16BE(), 0xffd8)
  const second = await call('open', { url: origin }, 'quota-B')
  await call('click', { ref: ref('#concurrent'), tabId })
  await poll(async () => (await call('downloads')).downloads.some(d => d.totalBytes === partBytes && d.state === 'progressing'))
  await call('click', { ref: second.elements.find(el => el.selector === '#concurrent').ref }, 'quota-B')
  try {
    await poll(async () => (await call('downloads', {}, 'quota-B')).downloads.some(d => d.totalBytes === partBytes || d.error))
  } finally {
    for (const response of heldDownloads) response.end(Buffer.alloc(partBytes - 4096))
  }
  for (const id of ['A', 'quota-B']) {
    const part = await poll(async () => (await call('downloads', {}, id)).downloads.find(d => d.state !== 'progressing'))
    assert.equal(part.state, 'completed', part.error)
    assert.equal(readFileSync(part.path).length, partBytes)
    rmSync(part.path)
  }
  await call('close', {}, 'quota-B')
  const pdf = await call('pdf', { tabId })
  assert.equal(readFileSync(pdf.path).subarray(0, 5).toString(), '%PDF-')

  await call('click', { ref: ref('#popup'), tabId })
  const tabs = await poll(async () => { const value = await call('tabs', { action: 'list' }); return value.tabs.length === 2 && value })
  const other = tabs.tabs.find(tab => tab.id !== tabId)
  assert.equal(other.url, origin + '/next')
  assert.equal(tabs.activeTabId, other.id)
  // Observe Chrome's own tab strip independently of the plugin's selected ID.
  async function assertSelected(id, url) {
    assert.equal((await call('tabs', { action: 'list' })).activeTabId, id)
    const { targetInfos } = await debug.send('Target.getTargets', { filter: [{ type: 'tab' }] })
    assert.deepEqual(targetInfos.filter(t => t.embedderData?.tabActive).map(t => t.url), [url])
  }
  await call('type', { ref: ref('#message'), text: '，编号', mode: 'fast', tabId })
  await assertSelected(tabId, origin + '/')
  const info = await call('read', { selector: 'p', tabId: other.id })
  assert.equal(info.text, '资料编号 716')
  await assertSelected(other.id, other.url)
  await assert.rejects(call('type', { ref: ref('#message'), text: 'wrong tab' }), /stale/)
  await call('type', { ref: ref('#message'), text: '716', tabId })
  await call('insert_text', { text: '。' })
  await assertSelected(tabId, origin + '/')
  const a = conversation.target(tabId).page
  const b = conversation.target(other.id).page
  assert.equal(await a.locator('#message').inputValue(), '你好 Chrome，编号716。')
  assert.equal(await b.locator('#reference').inputValue(), '')

  // Let a B read arrive after typing started. Every character must land before B is selected.
  const typing = call('type', { ref: ref('#message'), text: 'abcdefghijklmnop', mode: 'human', tabId })
  await poll(async () => (await a.locator('#message').inputValue()).includes('。a'))
  const cancelled = new AbortController()
  const queued = registry.get('browser_use_eval').execute(
    { expression: 'window.unexpectedAction = true', tabId: other.id }, { agent: { id: 'A' }, signal: cancelled.signal },
  )
  await sleep(0) // Allow the tool to enter the conversation queue.
  cancelled.abort(new Error('cancel queued page operation'))
  await assert.rejects(queued, /cancel queued page operation/)
  const reading = call('read', { selector: 'p', tabId: other.id }).then(async result => {
    assert.ok((await a.locator('#message').inputValue()).endsWith('abcdefghijklmnop'))
    assert.equal(result.text, '资料编号 716')
    assert.equal(await b.evaluate(() => window.unexpectedAction), undefined)
  })
  await Promise.all([typing, reading])
  await assertSelected(other.id, other.url)
  const before = await a.locator('#message').inputValue()
  const interrupted = assert.rejects(call('type', {
    ref: ref('#message'), text: 'x'.repeat(80), mode: 'human', tabId,
  }), /selected tab changed/i)
  await poll(async () => (await a.locator('#message').inputValue()).length > before.length)
  await b.bringToFront() // Simulate a native switch outside the plugin during typing.
  await interrupted
  const partial = await a.locator('#message').inputValue()
  assert.ok(partial.length > before.length && partial.length < before.length + 80)
  await call('tabs', { action: 'select', tabId: other.id })
  await assertSelected(other.id, other.url)
  assert.equal(await b.locator('#reference').inputValue(), '')

  // A website can still open its own popup from a background page, outside a tool call.
  await a.evaluate(() => { window.open('/next', '_blank') })
  const three = await poll(async () => { const value = await call('tabs', { action: 'list' }); return value.tabs.length === 3 && value })
  assert.equal(three.activeTabId, other.id)
  assert.equal((await call('snapshot')).tabId, other.id)
  assert.equal(await a.locator('#message').inputValue(), partial)
  const backgroundPopup = three.tabs.find(tab => tab.id !== tabId && tab.id !== other.id)
  if (!core.client.settings.options.headless) {
    await conversation.target(other.id).page.bringToFront()
    await poll(async () => (await call('tabs', { action: 'list' })).activeTabId === other.id)
    await conversation.target(backgroundPopup.id).page.bringToFront()
    assert.equal((await call('snapshot')).tabId, backgroundPopup.id)
  }
  await call('tabs', { action: 'close', tabId: backgroundPopup.id })
  await call('tabs', { action: 'select', tabId })
  await call('tabs', { action: 'close', tabId: other.id })
  const manual = await conversation.context.newPage()
  await manual.goto(origin + '/next')
  assert.ok((await call('tabs', { action: 'list' })).tabs.some(tab => tab.url === manual.url()))
  const nativeId = conversation.pages.get(manual).id
  if (!core.client.settings.options.headless) {
    await conversation.target(tabId).page.bringToFront()
    await poll(async () => (await call('tabs', { action: 'list' })).activeTabId === tabId)
    await manual.bringToFront()
    await poll(async () => (await call('tabs', { action: 'list' })).activeTabId === nativeId)
    assert.equal((await call('state')).title, '第二页')
  }
  await manual.close()
  await call('tabs', { action: 'new' })
  await call('tabs', { action: 'select', tabId })
  assert.equal((await call('eval', { expression: "navigator.permissions.query({name:'geolocation'}).then(p => p.state)", tabId })).value, 'denied')

  const pending = async kind => poll(async () => (await call('requests')).requests.find(r => r.kind === kind))
  // Synchronous prompt() holds the page operation until the approval arrives.
  await assert.rejects(call('eval', { expression: "document.querySelector('#dialog').click()", tabId }), /pending/)
  const dialog = await pending('prompt')
  assert.equal(dialog.url, origin + '/')
  const duringDialog = Promise.all([{ tabId }, {}].map(target => assert.rejects(
    call('eval', { expression: 'window.unexpectedAction = true', ...target }), /request is pending/,
  )))
  // Release the real modal even on failure, so a queued command cannot hang the test.
  const outcome = await Promise.race([
    duringDialog.then(() => 'rejected', error => error.message),
    sleep(1000, 'still queued'),
  ])
  assert.equal((await call('respond', { requestId: dialog.id, accept: true, value: '已批准' })).accepted, true)
  assert.equal(outcome, 'rejected')
  assert.equal((await call('assert', { js: "out.textContent === '已批准' && !window.unexpectedAction", tabId })).pass, true)
  await assert.rejects(call('click', { ref: ref('#upload'), tabId }), /pending/)
  const upload = await pending('upload')
  const file = join(directory, 'upload.txt')
  writeFileSync(file, 'upload fixture')
  assert.equal((await call('upload', { requestId: upload.id, paths: [file] })).files, 1)
  assert.ok(approvals.some(detail => detail.includes(file)))
  assert.equal((await call('assert', { js: "upload.files[0]?.name === 'upload.txt'", tabId })).pass, true)
  await call('click', { ref: ref('#download'), tabId })
  const download = await poll(async () => (await call('downloads')).downloads.find(d => d.filename === 'fixture.txt' && (d.state === 'completed' || d.error)))
  assert.equal(download.state, 'completed', download.error)
  assert.equal(readFileSync(download.path, 'utf8'), 'download fixture')
  await call('open', { url: origin + '/next', tabId })
  await assert.rejects(call('click', { ref: ref('#commit'), tabId }), /stale/)
  assert.equal((await call('back', { tabId })).title, snapshot.title)
  assert.equal((await call('reload', { tabId })).title, snapshot.title)
  assert.equal((await call('snapshot', { tabId })).title, snapshot.title)
  await call('eval', { expression: "localStorage.setItem('session','A')", tabId })
  await assert.rejects(call('state', { tabId }, 'B'), /unknown or closed/)
  await call('open', { url: origin }, 'B')
  assert.equal((await call('eval', { expression: "localStorage.getItem('session')" }, 'B')).value, 'A')
  await call('reset', { confirm: true }, 'B')
  await call('close')
  await call('open', { url: origin })
  assert.equal((await call('eval', { expression: "localStorage.getItem('session')" })).value, 'A')
  // Emulate the user closing the last native window. The next command gets a fresh tab.
  const last = core.client.conversations.get('A').active.page
  await last.close()
  assert.deepEqual((await call('tabs', { action: 'list' })).tabs, [])
  assert.equal((await call('open', { url: origin })).title, snapshot.title)
  await core.client.conversations.get('A').context.browser().close()
  assert.equal((await call('open', { url: origin })).title, snapshot.title)
  await checkReview()
  await checkBeforeUnload()
  await checkSharedWindows()
  await checkIndependentWindows()
  await checkPrivateProfiles()
  await checkTabLifecycle()
  await checkFrameInputs()
  await checkFilePickersAndNames()
  await checkToolArguments()
  await checkSlowNavigation()
  if (core.client.settings.options.headless) {
    await Promise.all([checkNavigationDeadline(false), checkNavigationDeadline(true), checkScriptDeadline()])
    console.log('PASS: stalled promise and pre/post-commit navigation deadlines, draft preservation, no late writes, tab recovery')
  }
  assert.equal(covered.size, 25)
  console.log('PASS: beforeunload stay/leave, cancelled script across tabs, native selection after close, frame-scoped upload, closed-shadow editor, partial fast input, initial print')
  console.log('PASS: all 25 browser tools, A/B/A native tab selection, serialized page actions, navigation timeout ordering across tabs, interrupted input, background popup routing, dialogs, files and session isolation')
} finally {
  for (const response of heldDownloads) response.end()
  await core?.dispose()
  server.closeAllConnections()
  await new Promise(resolve => server.close(resolve))
  rmSync(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
}
