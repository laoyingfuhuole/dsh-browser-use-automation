import test from 'node:test'
import assert from 'node:assert/strict'
import { request } from 'node:http'
import { startReview, reviewInput } from '../src/review.js'
import { pageHarness } from './helpers/page-harness.mjs'

async function fixture(t) {
  const events = []
  let ended = 0
  const review = await startReview({
    id: 'only-tab', async run(op, args) {
      events.push([op, args])
      return op === 'reviewFrame' ? { revision: 7, base64: 'pixels' } : {}
    },
  }, new AbortController().signal, () => { ended++ })
  t.after(review.close)
  const { origin, hash } = new URL(review.info.url)
  function post(token, type, data = {}, headers = {}) {
    const body = JSON.stringify({ type, ...data })
    return new Promise((resolve, reject) => {
      const req = request(origin + '/review', {
        method: 'POST', headers: { origin, authorization: 'Bearer ' + token, 'content-type': 'application/json',
          'content-length': Buffer.byteLength(body), ...headers },
      }, res => {
        let result = ''
        res.on('data', part => { result += part })
        res.on('end', () => resolve({ status: res.statusCode, data: JSON.parse(result) }))
      })
      req.on('error', reject)
      req.end(body)
    })
  }
  return { review, origin, invite: hash.slice(1), events, post, ended: () => ended }
}

test('only a same-origin viewer with the one-use fragment can access review frames', async t => {
  const { origin, invite, events, post } = await fixture(t)
  assert.match(origin, /^http:\/\/127\.0\.0\.1:\d+$/)
  const shell = await fetch(origin)
  assert.match(shell.headers.get('content-security-policy'), /frame-ancestors 'none'/)
  assert.equal(shell.headers.get('cache-control'), 'no-store')
  assert.equal((await shell.text()).includes(invite), false)
  assert.equal((await fetch(origin + '/json')).status, 403)
  for (const headers of [{ origin: 'https://elsewhere.test' }, { host: 'other.test' }, { 'content-type': 'text/plain' }]) {
    assert.equal((await post(invite, 'claim', {}, headers)).status, 403)
  }
  assert.equal((await post('bad', 'claim')).status, 403)
  assert.equal((await post(invite, 'frame')).status, 403)
  const [first, second] = await Promise.all([post(invite, 'claim'), post(invite, 'claim')])
  assert.deepEqual([first.status, second.status].sort(), [200, 403])
  const token = first.data.viewer ?? second.data.viewer
  assert.notEqual(token, invite)
  assert.equal((await post(invite, 'frame')).status, 403)
  assert.equal((await post(token, 'click')).status, 403)
  assert.deepEqual(events, [])
  assert.equal((await post(token, 'frame')).data.base64, 'pixels')
  assert.equal(events.length, 1)
})

test('review cannot cross sessions, dispatch arbitrary operations or continue after finish', async t => {
  const a = await fixture(t)
  const b = await fixture(t)
  const { viewer } = (await a.post(a.invite, 'claim')).data
  assert.equal((await b.post(viewer, 'frame')).status, 403)
  assert.equal((await a.post(viewer, 'control', { enabled: true })).status, 409)
  await a.post(viewer, 'frame')
  assert.equal((await a.post(viewer, 'control', { enabled: true, revision: 7 })).status, 200)
  for (const op of ['eval', 'upload', 'navigate', 'respond', 'close', 'reviewInput']) {
    assert.equal((await a.post(viewer, op)).status, 403)
  }
  assert.equal((await a.post(viewer, 'text', { text: 'hello', revision: 6 })).status, 409)
  assert.equal((await a.post(viewer, 'text', { text: 'hello', revision: 7 })).status, 200)
  assert.deepEqual(a.events, [['reviewFrame', { type: 'frame' }], ['reviewInput', { type: 'text', text: 'hello', revision: 7 }]])
  await a.post(viewer, 'control', { enabled: false })
  assert.equal((await a.post(viewer, 'key', { key: 'Enter' })).status, 403)
  assert.equal((await a.post(viewer, 'finish')).status, 200)
  a.review.close()
  assert.equal(a.ended(), 1)
  assert.equal(b.ended(), 0)
  await assert.rejects(a.post(viewer, 'frame'))
})

test('expired and cancelled handoffs release their listener without operating the page', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1000 })
  const a = await fixture(t)
  const ttl = a.review.info.expiresAt - Date.now()
  assert.equal(ttl, 1800000)
  t.mock.timers.tick(ttl)
  assert.equal(a.ended(), 1)
  assert.deepEqual(a.events, [])
  await assert.rejects(startReview({}, AbortSignal.abort(), () => {}), /abort/i)
})

test('review input enforces bounds, a small key set and the captured viewport', async () => {
  const events = []
  const log = (...args) => { events.push(args) }
  const page = {
    viewportSize: () => ({ width: 1400, height: 900 }),
    mouse: { click: log, move: log, wheel: log }, keyboard: { press: log, insertText: log },
  }
  for (const args of [{ type: 'click', x: -1, y: 0 }, { type: 'click', x: 1, y: 0 }, { type: 'key', key: 'Control+v' },
    { type: 'wheel', dx: NaN, dy: 100, x: 0, y: 0 }, { type: 'text', text: 'a'.repeat(8193) }, { type: 'eval' }]) {
    await assert.rejects(reviewInput(page, args, () => {}))
  }
  assert.deepEqual(events, [])
  await reviewInput(page, { type: 'click', x: 0.1, y: 0.5 })
  await reviewInput(page, { type: 'wheel', x: 0.2, y: 0.3, dx: 5, dy: 10 }, () => {})
  await reviewInput(page, { type: 'text', text: '校对' })
  assert.deepEqual(events, [[140, 450], [280, 270], [5, 10], ['校对']])
})

test('old review input cannot be applied to a different document or a non-web page', async () => {
  const h = pageHarness()
  h.conversation.active = h.tab
  const frame = await h.run('reviewFrame')
  h.page.emit('framenavigated', h.page.mainFrame())
  await assert.rejects(h.run('reviewInput', { type: 'click', revision: frame.revision }), /Stale review frame/)
  h.location.href = 'file:///local'
  await assert.rejects(h.run('reviewFrame'), /supported web protocols/)
})
