// Deliberately restores a window. Keep this on the disposable Windows runner,
// outside the foreground sampler and out of the end-user native smoke test.
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'

if (process.platform !== 'win32' || process.env.GITHUB_ACTIONS !== 'true' || process.env.RUNNER_ENVIRONMENT !== 'github-hosted') {
  throw new Error('This test deliberately restores Edge and requires a GitHub-hosted Windows runner.')
}
const root = pathToFileURL(resolve(process.argv[2]) + sep)
const { PlaywrightClient } = await import(new URL('src/playwright-client.js', root))
const { NativeWindows } = await import(new URL('src/native-window.js', root))
const home = mkdtempSync(join(tmpdir(), 'dsh-native-restore-'))
const client = new PlaywrightClient({ windowMode: 'native', channel: 'msedge' }, { DSH_HOME: home })
client.configureComponents(['basic'])
const call = (op, args = {}) => client.call(op, { conversationId: 'test', component: 'basic', ...args }, AbortSignal.timeout(20000))
const server = createServer((req, res) => {
  res.setHeader('Content-Type', 'text/html')
  res.end('<!doctype html><title>Draft</title><style>body{background:#1060e0}</style><input>')
})
async function change(session, windowId, windowState) {
  await session.send('Browser.setWindowBounds', { windowId, bounds: { windowState } })
  for (let i = 0; i < 40; i++) {
    if ((await session.send('Browser.getWindowBounds', { windowId })).bounds.windowState === windowState) return
    await wait(50)
  }
  assert.fail('Edge did not enter ' + windowState)
}
const settle = NativeWindows.prototype.settleEdgeWindow
let forced = 0
try {
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  // Reproduce the reported transition on the real blank window, before the
  // first state check. All observations and recovery commands use real CDP.
  NativeWindows.prototype.settleEdgeWindow = async function (worker, page, url, windowId, targetId) {
    assert.equal(page.url(), url)
    await change(this.host.session, windowId, 'normal')
    forced++
    return settle.call(this, worker, page, url, windowId, targetId)
  }
  assert.equal((await call('navigate', { url: 'http://127.0.0.1:' + server.address().port })).title, 'Draft')
  assert.equal(forced, 1)
  const owner = client.conversations.get('test')
  const { browserSession, windowId } = owner
  const state = async () => (await browserSession.send('Browser.getWindowBounds', { windowId })).bounds.windowState
  assert.equal(await state(), 'minimized')
  await change(browserSession, windowId, 'normal')
  await assert.rejects(call('state'), /manual use/)
  await wait(600)
  assert.equal(await state(), 'normal')
  await change(browserSession, windowId, 'minimized')
  assert.equal((await call('state')).title, 'Draft')
  const shot = await call('screenshot')
  assert.equal(Buffer.from(shot.base64, 'base64').readUInt16BE(0), 0xffd8)
  assert.equal(await state(), 'minimized')
  console.log('PASS: recovered real Edge startup restore, paused on later manual restore, resumed and captured after minimize')
} finally {
  NativeWindows.prototype.settleEdgeWindow = settle
  server.closeAllConnections()
  server.close()
  await client.dispose()
  rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
}
