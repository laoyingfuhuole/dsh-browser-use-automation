import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { reviewPage } from './review-ui.js'

const secret = () => randomBytes(32).toString('hex')
const lifetimeMs = 30 * 60_000

// One short-lived loopback listener per handoff. The initial fragment is
// exchanged once for a viewer credential. Never proxy protocol commands.
export async function startReview(tab, signal, onEnd) {
  signal.throwIfAborted()
  const id = secret()
  let invitation = secret()
  let viewer
  let editing = false
  let revision
  let busy = false
  let timer
  const lifetime = new AbortController()
  const expiresAt = Date.now() + lifetimeMs
  const server = createServer({ requestTimeout: 10000, headersTimeout: 5000 }, (req, res) => {
    res.setHeader('Cache-Control', 'no-store')
    res.setHeader('Referrer-Policy', 'no-referrer')
    res.setHeader('X-Content-Type-Options', 'nosniff')
    res.setHeader('Cross-Origin-Opener-Policy', 'same-origin')
    res.setHeader('Cross-Origin-Resource-Policy', 'same-origin')
    res.setHeader('X-Frame-Options', 'DENY')
    const reply = (code, data = {}) => {
      res.writeHead(code, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify(data))
    }
    if (req.headers.host !== host || lifetime.signal.aborted || Date.now() >= expiresAt) return reply(403)
    if (req.method === 'GET' && req.url === '/') {
      const nonce = secret()
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Content-Security-Policy': "default-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'; img-src data:; connect-src 'self'; script-src 'nonce-" + nonce + "'; style-src 'nonce-" + nonce + "'",
      })
      return res.end(reviewPage(nonce))
    }
    if (req.method !== 'POST' || req.url !== '/review' || req.headers.origin !== origin ||
      req.headers['content-type'] !== 'application/json') return reply(403)
    const auth = req.headers.authorization
    const matches = token => token && auth === 'Bearer ' + token
    if (!matches(invitation) && !matches(viewer)) return reply(403)
    if (!(Number(req.headers['content-length']) <= 65536)) return reply(413)
    let body = ''
    req.setEncoding('utf8')
    req.on('data', part => { body += part })
    req.on('error', () => {})
    req.on('end', async () => {
      if (lifetime.signal.aborted || Date.now() >= expiresAt) return reply(410)
      let action
      try { action = JSON.parse(body) } catch { return reply(400) }
      if (action?.type === 'claim' && matches(invitation)) {
        invitation = undefined
        viewer = secret()
        return reply(200, { viewer, expiresAt })
      }
      if (!matches(viewer)) return reply(403)
      if (action?.type === 'finish') {
        reply(200)
        close()
        return
      }
      if (busy) return reply(409)
      if (action?.type === 'control' && typeof action.enabled === 'boolean') {
        if (action.enabled && (revision === undefined || action.revision !== revision)) return reply(409)
        editing = action.enabled
        return reply(200)
      }
      const frame = action?.type === 'frame'
      if (!frame && (!editing || !['click', 'wheel', 'text', 'key'].includes(action?.type))) return reply(403)
      if (!frame && action.revision !== revision) return reply(409)
      busy = true
      try {
        const result = await tab.run(frame ? 'reviewFrame' : 'reviewInput', action, lifetime.signal)
        if (frame && result.revision !== revision) {
          revision = result.revision
          editing = false
        }
        reply(200, result)
      } catch {
        // A navigation, dialog or lost selection must never replay an input.
        editing = false
        reply(409)
      } finally { busy = false }
    })
  })
  function close() {
    if (lifetime.signal.aborted) return
    lifetime.abort(new Error('Browser review ended'))
    clearTimeout(timer)
    server.close()
    server.closeAllConnections()
    onEnd()
  }
  server.maxConnections = 12
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  server.unref()
  const host = '127.0.0.1:' + server.address().port
  const origin = 'http://' + host
  if (signal.aborted) { close(); signal.throwIfAborted() }
  timer = setTimeout(close, lifetimeMs)
  timer.unref()
  return { id, close, info: { tabId: tab.id, url: origin + '/#' + invitation, expiresAt } }
}

const keys = new Set(['Enter', 'Tab', 'Shift+Tab', 'Backspace', 'Delete', 'Escape', 'Home', 'End',
  'ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'ControlOrMeta+a'])

// Only allow a small set of physical interactions on the captured viewport.
// In particular no navigation API, script execution, filesystem or clipboard.
export async function reviewInput(page, input, guard) {
  if (input.type === 'text' && typeof input.text === 'string' && input.text.length > 0 && input.text.length <= 8192) {
    await page.keyboard.insertText(input.text)
  } else if (input.type === 'key' && keys.has(input.key)) {
    await page.keyboard.press(input.key)
  } else if (['click', 'wheel'].includes(input.type) &&
    [input.x, input.y].every(n => Number.isFinite(n) && n >= 0 && n < 1)) {
    const size = page.viewportSize()
    const x = input.x * size.width
    const y = input.y * size.height
    if (input.type === 'click') await page.mouse.click(x, y)
    else {
      if (![input.dx, input.dy].every(n => Number.isFinite(n) && Math.abs(n) <= 5000)) throw new Error('Invalid scroll')
      await page.mouse.move(x, y)
      guard()
      await page.mouse.wheel(input.dx, input.dy)
    }
  } else throw new Error('Invalid review input')
}
