import test from 'node:test'
import assert from 'node:assert/strict'
import { getEventListeners } from 'node:events'
import { createClientHarness } from './helpers/client-harness.mjs'

const message = (id, op = 'state', conversationId = 'A') => ({ id, op, conversationId })
const respond = (socket, id, result = id === 0 ? { electronVersion: '44.10.0' } : {}) => socket.emit('data', JSON.stringify({ id, ok: true, result }) + '\n')

test('component configuration stays lazy and tool calls wait for host acknowledgement', async t => {
  const h = await createClientHarness(t)
  h.client.configureComponents(['basic'])
  assert.equal(h.children.length, 0)
  const starting = h.client.ensureStarted()
  assert.equal(h.children[0].options.env.BROWSER_USE_COMPONENTS, '["basic"]')
  const socket = await h.connect()
  respond(socket, 0)
  await h.flush()
  const initial = socket.writes.at(-1)
  assert.equal(initial.op, 'components')
  h.client.configureComponents(['basic', 'read'])
  respond(socket, initial.id)
  await h.flush()
  const latest = socket.writes.at(-1)
  assert.deepEqual(latest.enabled, ['basic', 'read'])
  respond(socket, latest.id)
  await starting
  h.client.configureComponents(['basic'])
  const update = socket.writes.at(-1)
  const action = h.client.call('state', { conversationId: 'A', component: 'basic' })
  await h.flush()
  assert.equal(socket.writes.at(-1).op, 'components')
  respond(socket, update.id)
  await h.flush()
  const state = socket.writes.at(-1)
  assert.equal(state.op, 'state')
  respond(socket, state.id)
  await action
})

test('component configuration failure rejects waiting work and disposes the stale host', async t => {
  const h = await createClientHarness(t)
  const socket = await h.ready()
  h.client.configureComponents(['basic'])
  const update = socket.writes.at(-1)
  const work = h.client.call('state', { conversationId: 'A', component: 'basic' })
  const rejected = assert.rejects(work, /configuration refused/)
  socket.emit('data', JSON.stringify({ id: update.id, ok: false, error: 'configuration refused' }) + '\n')
  await rejected
  assert.equal(socket.destroyed, true)
  assert.equal(socket.writes.some(item => item.op === 'state'), false)
  assert.equal(h.client.pending.size, 0)
})

test('component configuration changing on the startup boundary is applied before page work', async t => {
  const h = await createClientHarness(t)
  h.client.configureComponents(['basic', 'read'])
  const starting = h.client.ensureStarted()
  const socket = await h.connect()
  respond(socket, 0)
  await h.flush()
  respond(socket, socket.writes.at(-1).id)
  await starting
  const action = h.client.call('state', { conversationId: 'A', component: 'basic' })
  h.client.configureComponents(['basic'])
  const update = socket.writes.at(-1)
  await h.flush()
  assert.equal(update.op, 'components')
  assert.equal(socket.writes.some(item => item.op === 'state'), false)
  respond(socket, update.id)
  await h.flush()
  const command = socket.writes.at(-1)
  assert.equal(command.op, 'state')
  respond(socket, command.id)
  await action
})

test('construction is lazy and invalid or pre-aborted calls never start a host', async t => {
  const h = await createClientHarness(t)
  assert.equal(h.children.length, 0)
  for (const conversationId of [undefined, null, '', '   ', 42]) {
    await assert.rejects(h.client.call('state', { conversationId }), /conversationId/)
  }
  const controller = new AbortController()
  controller.abort()
  await assert.rejects(h.client.call('state', { conversationId: 'A' }, controller.signal), /aborted/)
  assert.equal(h.children.length, 0)
})

test('concurrent calls share startup and wait for hello, preserving captured routing', async t => {
  const h = await createClientHarness(t)
  const payload = { conversationId: 'A', op: 'close', id: 999 }
  const a = h.client.call('state', payload)
  const b = h.client.call('state', { conversationId: 'B' })
  payload.conversationId = 'changed'
  assert.equal(h.children.length, 1)
  const child = h.children[0]
  assert.equal(child.options.env.ELECTRON_RUN_AS_NODE, undefined)
  assert.equal(child.options.env.BROWSER_USE_WIDTH, '1200')
  const socket = await h.connect()
  assert.deepEqual(socket.writes.map(item => item.op), ['hello'])
  assert.equal(socket.writes[0].token, child.options.env.BROWSER_USE_TOKEN)
  respond(socket, 0)
  await h.flush()
  assert.deepEqual(socket.writes.slice(1).map(item => [item.id, item.op, item.conversationId]), [[1, 'state', 'A'], [2, 'state', 'B']])
  respond(socket, 2, 'B')
  respond(socket, 1, 'A')
  assert.deepEqual(await Promise.all([a, b]), ['A', 'B'])
  assert.equal(h.client.pending.size, 0)
  assert.equal(h.timers.size, 0)
})

test('canceling one startup waiter does not cancel shared startup or send its operation', async t => {
  const h = await createClientHarness(t)
  const controller = new AbortController()
  const a = h.client.call('click', { conversationId: 'A' }, controller.signal)
  const rejected = assert.rejects(a, /aborted/)
  const b = h.client.call('state', { conversationId: 'B' })
  controller.abort()
  await rejected
  const socket = await h.connect()
  respond(socket, 0)
  await h.flush()
  assert.deepEqual(socket.writes.map(item => item.op), ['hello', 'state'])
  respond(socket, 1, 'B')
  assert.equal(await b, 'B')
  assert.equal(h.children[0].kills.length, 0)
})

for (const line of ['not-json\n', '{"port":0}\n', '{"port":65536}\n', '{"port":"123"}\n']) {
  test(`invalid ready output fails fast: ${JSON.stringify(line)}`, async t => {
    const h = await createClientHarness(t)
    const rejected = assert.rejects(h.client.ensureStarted(), /invalid ready line/)
    h.children[0].stdout.emit('data', line)
    await rejected
    assert.equal(h.sockets.length, 0)
    assert.deepEqual(h.children[0].kills, ['SIGTERM'])
    assert.equal(h.children[0].stdout.listenerCount('data'), 0)
    assert.equal(h.timers.size, 0)
  })
}

test('ready output has a size limit and readiness timeout releases startup resources', async t => {
  for (const oversized of [true, false]) {
    const h = await createClientHarness(t)
    const rejected = assert.rejects(h.client.ensureStarted(), oversized ? /exceeded/ : /did not become ready/)
    if (oversized) h.children[0].stdout.emit('data', ' '.repeat(65537))
    else h.expire()
    await rejected
    assert.equal(h.client.starting, null)
    assert.equal(h.timers.size, 0)
    assert.equal(h.children[0].stdout.listenerCount('data'), 0)
  }
})

test('failed authentication rejects callers and never sends page operations', async t => {
  const h = await createClientHarness(t)
  const rejected = assert.rejects(h.client.call('click', { conversationId: 'A' }), /bad token/)
  const socket = await h.connect()
  socket.emit('data', '{"id":0,"ok":false,"error":"bad token"}\n')
  await rejected
  assert.deepEqual(socket.writes.map(item => item.op), ['hello'])
  assert.equal(socket.destroyed, true)
  assert.equal(h.timers.size, 0)
})

for (const version of ['43.3.0', '44.9.99', '45.0.0', '44.11.6-beta.1', '44.11', undefined]) {
  test(`startup rejects actual Electron ${version} before sending any work and permits a corrected restart`, async t => {
    const h = await createClientHarness(t)
    h.client.configureComponents(['basic'])
    const rejected = assert.rejects(h.client.call('state', { conversationId: 'A' }), error => {
      assert.equal(error.code, 'BROWSER_USE_ELECTRON_VERSION_MISMATCH')
      assert.ok(error.message.includes('/test/electron'))
      assert.ok(error.message.includes(version ?? '(unreported)'))
      assert.match(error.message, /\^44\.10\.0/)
      return true
    })
    const failed = await h.connect()
    respond(failed, 0, { electronVersion: version })
    await rejected
    assert.deepEqual(failed.writes.map(item => item.op), ['hello'])
    assert.ok(failed.destroyed)
    assert.deepEqual(h.children[0].kills, ['SIGTERM'])

    h.env.ELECTRON_PATH = '/fixed/electron'
    const retry = h.client.call('state', { conversationId: 'A' })
    const socket = await h.connect()
    assert.equal(h.children[1].path, '/fixed/electron')
    respond(socket, 0, { electronVersion: '44.11.6+build.1' })
    await h.flush()
    assert.equal(socket.writes.at(-1).op, 'components')
    respond(socket, socket.writes.at(-1).id)
    await h.flush()
    assert.equal(socket.writes.at(-1).op, 'state')
    respond(socket, socket.writes.at(-1).id, 'ok')
    assert.equal(await retry, 'ok')
  })
}

test('split and coalesced responses route by id, ignoring invalid and unknown frames', async t => {
  const h = await createClientHarness(t)
  const socket = await h.ready()
  const a = h.client.request(message(1), 1000)
  const b = h.client.request(message(2), 1000)
  socket.emit('data', '\nnot-json\nnull\n42\n{"id":999,"ok":true}\n{"id":2,"ok":true,"res')
  assert.equal(h.client.pending.size, 2)
  socket.emit('data', 'ult":"second"}\n{"id":1,"ok":true,"result":"first"}\n')
  assert.deepEqual(await Promise.all([a, b]), ['first', 'second'])
  assert.equal(h.client.pending.size, 0)
  assert.equal(h.timers.size, 0)
})

test('RPC error is propagated and does not dispose a healthy connection', async t => {
  const h = await createClientHarness(t)
  const socket = await h.ready()
  const rejected = assert.rejects(h.client.request(message(1), 1000), /page failure/)
  socket.emit('data', '{"id":1,"ok":false,"error":"page failure"}\n')
  await rejected
  assert.equal(socket.destroyed, false)
  assert.equal(h.client.pending.size, 0)
  assert.equal(h.timers.size, 0)
})

test('sent cancellation notifies once, clears listeners, ignores late response and never retries', async t => {
  const h = await createClientHarness(t)
  const socket = await h.ready()
  const controller = new AbortController()
  const rejected = assert.rejects(h.client.request(message(1, 'click'), 1000, controller.signal), /aborted/)
  controller.abort()
  await rejected
  respond(socket, 1, 'late')
  assert.deepEqual(socket.writes.map(item => item.op), ['hello', 'click', 'cancel'])
  assert.equal(socket.writes[2].requestId, 1)
  assert.equal(socket.writes[2].conversationId, 'A')
  assert.equal(getEventListeners(controller.signal, 'abort').length, 0)
  assert.equal(h.client.pending.size, 0)
  assert.equal(h.timers.size, 0)
  assert.equal(socket.destroyed, false)
})

test('fast input cancellation and timeout warn about uncertain partial insertion', async t => {
  for (const timeout of [false, true]) {
    const h = await createClientHarness(t)
    const socket = await h.ready()
    const controller = new AbortController()
    const request = { ...message(1, 'type'), mode: 'fast', text: 'abc' }
    const pending = h.client.request(request, 10, controller.signal)
    const rejected = assert.rejects(pending, /fast input may be partially inserted.*do not retry automatically/)
    if (timeout) h.expire()
    else controller.abort()
    await rejected
    assert.deepEqual(socket.writes.map(item => item.op), ['hello', 'type', 'cancel'])
    assert.equal(h.client.pending.size, 0)
  }
})

test('request timeout notifies host without closing or automatically retrying mutations', async t => {
  const h = await createClientHarness(t)
  const socket = await h.ready()
  const rejected = assert.rejects(h.client.request(message(1, 'type'), 10), /timed out after 10ms on type/)
  h.expire()
  await rejected
  respond(socket, 1)
  assert.deepEqual(socket.writes.map(item => item.op), ['hello', 'type', 'cancel'])
  assert.equal(socket.destroyed, false)
  assert.equal(h.client.pending.size, 0)
})

test('cancellation during serialization sends neither the original operation nor cancel', async t => {
  const h = await createClientHarness(t)
  const socket = await h.ready()
  const controller = new AbortController()
  const rejected = assert.rejects(h.client.request({ ...message(1), value: { toJSON() { controller.abort(); return 1 } } }, 1000, controller.signal), /aborted/)
  await rejected
  assert.deepEqual(socket.writes.map(item => item.op), ['hello'])
  assert.equal(h.timers.size, 0)
})

test('cancellation during socket write is delivered after the submitted operation even under backpressure', async t => {
  const h = await createClientHarness(t)
  const socket = await h.ready()
  const controller = new AbortController()
  const write = socket.write.bind(socket)
  socket.write = (line, callback) => {
    write(line, callback)
    if (JSON.parse(line).op === 'click') controller.abort()
    return false
  }
  await assert.rejects(h.client.request(message(1, 'click'), 1000, controller.signal), /aborted/)
  assert.deepEqual(socket.writes.map(item => item.op), ['hello', 'click', 'cancel'])
  assert.equal(h.client.pending.size, 0)
})

for (const mode of ['throw', 'callback']) {
  test(`socket write ${mode} error rejects and clears request`, async t => {
    const h = await createClientHarness(t)
    const socket = await h.ready()
    socket.write = (_line, callback) => {
      if (mode === 'throw') throw new Error('write failed')
      callback(new Error('write failed'))
    }
    await assert.rejects(h.client.request(message(1), 1000), /write failed/)
    assert.equal(h.client.pending.size, 0)
    assert.equal(h.timers.size, 0)
  })
}

test('closed socket and replaced lifecycle reject before sending', async t => {
  const h = await createClientHarness(t)
  const socket = await h.ready()
  socket.writable = false
  await assert.rejects(h.client.request(message(1), 1000), /connection closed/)
  assert.equal(socket.writes.length, 1)
  socket.writable = true
  const payload = { ...message(2), value: { toJSON() { h.client.lifecycle = new AbortController(); return 1 } } }
  await assert.rejects(h.client.request(payload, 1000), /connection closed/)
  assert.equal(socket.writes.length, 1)
  assert.equal(h.timers.size, 0)
})

for (const event of ['close', 'error', 'exit']) {
  test(`${event} disposes all pending requests once and permits a fresh host`, async t => {
    const h = await createClientHarness(t)
    const socket = await h.ready()
    const child = h.children[0]
    const a = assert.rejects(h.client.request(message(1), 1000), /closed|fixture failure|exited/)
    const b = assert.rejects(h.client.request(message(2), 1000), /closed|fixture failure|exited/)
    if (event === 'exit') child.emit('exit', 1, null)
    else socket.emit(event, ...(event === 'error' ? [new Error('fixture failure')] : []))
    await Promise.all([a, b])
    h.client.dispose()
    assert.equal(h.client.pending.size, 0)
    assert.equal(h.timers.size, 0)
    assert.deepEqual(child.kills, ['SIGTERM'])
    const fresh = await h.ready()
    child.emit('exit', 1, null)
    socket.emit('error', new Error('old socket'))
    assert.equal(h.client.socket, fresh)
    assert.equal(fresh.destroyed, false)
    assert.equal(h.children.length, 2)
  })
}

test('oversized response buffer disposes host and rejects pending calls', async t => {
  const h = await createClientHarness(t)
  const socket = await h.ready()
  const rejected = assert.rejects(h.client.request(message(1), 1000), /buffer limit/)
  socket.emit('data', 'x'.repeat(16 * 1024 * 1024 + 1))
  await rejected
  assert.equal(socket.destroyed, true)
  assert.equal(h.client.buffer, '')
  assert.equal(h.client.pending.size, 0)
})

test('old startup failure cannot dispose the new lifecycle', async t => {
  const h = await createClientHarness(t)
  const oldRejected = assert.rejects(h.client.ensureStarted(), /disposed/)
  h.client.dispose()
  const fresh = await h.ready()
  await oldRejected
  assert.equal(h.client.socket, fresh)
  assert.equal(fresh.destroyed, false)
})

test('cold concurrent calls share one approval and install, and each action runs exactly once', async t => {
  const h = await createClientHarness(t)
  delete h.env.ELECTRON_PATH
  let asks = 0
  let allow
  const approve = () => { asks++; return new Promise(resolve => { allow = resolve }) }
  const a = h.client.call('click', { conversationId: 'A' }, undefined, approve)
  const b = h.client.call('state', { conversationId: 'B' }, undefined, approve)
  assert.equal(asks, 1)
  assert.equal(h.children.length, 0)
  assert.equal(h.client.isReady(), false)
  allow(true)
  await h.flush()
  assert.equal(h.children.length, 1)
  assert.equal(h.children[0].path, '/managed/electron')
  const socket = await h.connect()
  respond(socket, 0, { electronVersion: '44.11.6' })
  await h.flush()
  assert.deepEqual(socket.writes.map(frame => frame.op), ['hello', 'click', 'state'])
  respond(socket, 1)
  respond(socket, 2)
  await Promise.all([a, b])
  assert.equal(h.client.isReady(), true)
  const hot = h.client.call('state', { conversationId: 'C' }, undefined, approve)
  await h.flush()
  respond(socket, 3)
  await hot
  assert.equal(asks, 1)
  assert.equal(h.children.length, 1)
})

test('denial, a late approval after cancellation, and disposal while waiting never spawn a host', async t => {
  const h = await createClientHarness(t)
  delete h.env.ELECTRON_PATH
  await assert.rejects(h.client.call('click', { conversationId: 'A' }, undefined, () => false), /拒绝/)
  for (const dispose of [false, true]) {
    const controller = new AbortController()
    let allow
    const pending = h.client.call('click', { conversationId: 'A' }, controller.signal, () => new Promise(resolve => { allow = resolve }))
    const rejected = assert.rejects(pending)
    if (dispose) h.client.dispose()
    else controller.abort()
    allow(true)
    await rejected
    await h.flush()
    assert.equal(h.children.length, 0)
  }
})

test('version mismatch can switch to an approved runtime once before any page command', async t => {
  const h = await createClientHarness(t)
  const reasons = []
  const pending = h.client.call('click', { conversationId: 'A' }, undefined, (_plan, reason) => { reasons.push(reason); return true })
  const first = await h.connect()
  respond(first, 0, { electronVersion: '43.3.0' })
  await h.flush()
  assert.equal(reasons.length, 0)
  h.children[0].emit('exit', 0)
  await h.flush()
  assert.match(reasons[0], /43\.3\.0/)
  assert.deepEqual(first.writes.map(frame => frame.op), ['hello'])
  assert.equal(first.destroyed, true)
  assert.equal(h.env.ELECTRON_PATH, '/test/electron')
  const replacement = await h.connect()
  respond(replacement, 0, { electronVersion: '44.11.6' })
  await h.flush()
  assert.deepEqual(replacement.writes.map(frame => frame.op), ['hello', 'click'])
  respond(replacement, 1)
  await pending
})

test('a replacement host reporting a different compatible build fails without a second installation prompt', async t => {
  const h = await createClientHarness(t)
  delete h.env.ELECTRON_PATH
  let asks = 0
  const rejected = assert.rejects(h.client.call('click', { conversationId: 'A' }, undefined, () => { asks++; return true }), /requires 44\.11\.6/)
  await h.flush()
  const socket = await h.connect()
  respond(socket, 0, { electronVersion: '44.10.0' })
  await rejected
  assert.equal(asks, 1)
  assert.deepEqual(socket.writes.map(frame => frame.op), ['hello'])
})
