// Exercise the actual plugin entry, Cordis component registrations and DSH tool definitions.
// The local registry and approval responder stand in for an interactive DSH conversation.
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs'
import { createServer } from 'node:http'
import { createRequire, registerHooks } from 'node:module'
import { spawnSync } from 'node:child_process'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { pathToFileURL, fileURLToPath } from 'node:url'
import { setTimeout as sleep } from 'node:timers/promises'

const require = createRequire(import.meta.url)
try {
  require.resolve('@deepseek-ai/dsh-tools')
} catch {
  // On a developer Mac the official SDK can also be loaded from the installed desktop app.
  const app = '/Applications/DeepSeek Harness.app/Contents'
  const binary = join(app, 'MacOS/DeepSeek Harness')
  if (!existsSync(binary)) throw new Error('Install the DSH peer dependencies before running this smoke test.')
  if (!process.versions.electron) {
    const result = spawnSync(binary, [fileURLToPath(import.meta.url)], {
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, stdio: 'inherit',
    })
    if (result.error) throw result.error
    process.exit(result.status ?? 1)
  }
  const sdk = createRequire(join(app, 'Resources/app.asar/dsh/package.json')).resolve('@deepseek-ai/dsh-tools')
  registerHooks({ resolve(name, context, next) {
    return name === '@deepseek-ai/dsh-tools' ? { url: pathToFileURL(sdk).href, shortCircuit: true } : next(name, context)
  } })
}

const { apply } = await import('../index.js')
const { mountComponent } = await import('../src/component.js')
const directory = mkdtempSync(join(tmpdir(), 'dsh-playwright-smoke-'))
Object.assign(process.env, {
  DSH_HOME: directory, BROWSER_USE_USER_DATA_DIR: directory, BROWSER_USE_DOWNLOAD_DIR: join(directory, 'downloads'),
  BROWSER_USE_SESSION_MODE: 'conversation',
})
const fixture = `<!doctype html><meta charset="utf-8"><title>DSH Playwright 验证</title>
<h1>浏览器操作验证</h1><p>这是在本机提供的测试页。</p>
<label>消息 <input id="message"></label><button id="commit" onclick="out.textContent=message.value">保存</button>
<output id="out"></output><a id="popup" href="/next" target="_blank">新标签</a>
<button id="dialog" onclick="out.textContent=prompt('请输入备注','')">备注</button>
<input type="file" id="upload"><a id="download" href="/file" download>下载</a>`
const server = createServer((req, res) => {
  if (req.url === '/file') {
    res.writeHead(200, { 'Content-Disposition': 'attachment; filename="fixture.txt"', 'Content-Type': 'application/octet-stream' })
    return res.end('download fixture')
  }
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
  res.end(req.url === '/next' ? '<title>第二页</title><h1>第二页</h1>' : fixture)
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
const call = (name, args = {}, id = 'A') => {
  covered.add(name)
  return registry.get('browser_use_' + name).execute(args, { agent: { id }, signal: AbortSignal.timeout(20_000) })
}
async function poll(check) {
  for (let i = 0; i < 100; i++) {
    const value = await check()
    if (value) return value
    await sleep(40)
  }
  throw new Error('fixture condition timed out')
}
try {
  apply(ctx, { backend: 'playwright' })
  for (const group of ['basic', 'read', 'files', 'requests', 'eval']) mountComponent(ctx, group)
  assert.equal(registry.size, 24)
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
  const pdf = await call('pdf', { tabId })
  assert.equal(readFileSync(pdf.path).subarray(0, 5).toString(), '%PDF-')

  await call('click', { ref: ref('#popup'), tabId })
  const tabs = await poll(async () => { const value = await call('tabs', { action: 'list' }); return value.tabs.length === 2 && value })
  const other = tabs.tabs.find(tab => tab.id !== tabId)
  assert.equal(other.url, origin + '/next')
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
  await assert.rejects(call('click', { ref: ref('#dialog'), tabId }), /pending/)
  const dialog = await pending('prompt')
  assert.equal(dialog.url, origin + '/')
  assert.equal((await call('respond', { requestId: dialog.id, accept: true, value: '已批准' })).accepted, true)
  assert.equal((await call('assert', { js: "out.textContent === '已批准'", tabId })).pass, true)
  await assert.rejects(call('click', { ref: ref('#upload'), tabId }), /pending/)
  const upload = await pending('upload')
  const file = join(directory, 'upload.txt')
  writeFileSync(file, 'upload fixture')
  assert.equal((await call('upload', { requestId: upload.id, paths: [file] })).files, 1)
  assert.ok(approvals.some(detail => detail.includes(file)))
  assert.equal((await call('assert', { js: "upload.files[0]?.name === 'upload.txt'", tabId })).pass, true)
  await call('click', { ref: ref('#download'), tabId })
  const download = await poll(async () => (await call('downloads')).downloads.find(d => d.state === 'completed' || d.error))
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
  assert.equal((await call('eval', { expression: "localStorage.getItem('session')" }, 'B')).value, 'null')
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
  assert.equal(covered.size, 24)
  console.log('PASS: all 24 registered browser tools, popup and native tabs, approvals, downloads, PDF, session isolation and login persistence')
} finally {
  await core?.dispose()
  server.closeAllConnections()
  await new Promise(resolve => server.close(resolve))
  rmSync(directory, { recursive: true, force: true })
}
