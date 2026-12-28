// Page actions use the tab’s CDP session and operation queue.
import { randomBytes, createHmac } from 'node:crypto'
let nextElementRef = 0
const EVAL_RESULT_MAX_CHARS = 1_000_000
const READ_MAX_CHARS = 24_000

// Use the same checks before a tool starts Chrome and for direct page calls.
export function openURL(url) {
  const parsed = typeof url === 'string' && URL.parse(url)
  if (!parsed) throw new TypeError('open requires an absolute HTTP, HTTPS or data: URL')
  if (!['http:', 'https:', 'data:'].includes(parsed.protocol)) throw new Error('unsupported URL protocol')
  return url
}

export function scrollDeltas({ deltaX = 0, deltaY = 600 }) {
  if (!Number.isInteger(deltaX) || Math.abs(deltaX) > 10_000
    || !Number.isInteger(deltaY) || Math.abs(deltaY) > 10_000
    || (deltaX === 0 && deltaY === 0)) {
    throw new TypeError('scroll deltaX/deltaY must be integers within +/-10000 and cannot both be zero')
  }
  return { deltaX, deltaY }
}

export function waitConditions(args) {
  const conditions = {}
  for (const key of ['url', 'selector', 'text']) {
    const value = args[key]
    if (value === undefined) continue
    if (typeof value !== 'string' || !value.trim()) throw new TypeError(`wait ${key} must be a non-empty string`)
    // Leading and trailing whitespace can be part of the requested text.
    conditions[key] = value
  }
  return conditions
}

export function createPageActions({ id, versionOf, currentJob, cdp, send, assertLive, assertOperation, whileLive, delay, focusedFrame, evaluateFrame, beforeKeyDown, decorate = true }) {
  const refs = new Map()
  const elementRegistryKey = '__dsh_refs_' + randomBytes(16).toString('hex')
  const readCursorKey = randomBytes(32)
  // expression 是要交给网页执行的源码。returnByValue 取回值而非远程对象句柄；
  // awaitPromise 等待网页 Promise。网页异常转为主进程异常，再由 RPC 层处理。
  async function evaluate(expression, extra = {}) {
    const response = await cdp('Runtime.evaluate', {
      expression,
      returnByValue: true,
      awaitPromise: true,
      userGesture: true,
      ...extra,
    })
    if (response.exceptionDetails) {
      const description = response.exceptionDetails.exception?.description
      throw new Error(description || response.exceptionDetails.text || 'page evaluation failed')
    }
    return response.result ? response.result.value : undefined
  }

  // 整个模板字符串会在网页里执行：收集可交互、具有可见尺寸的元素，
  // 返回标签、视口坐标和可选选择器，不尝试跨进程传递 DOM 节点。
  // 最多收集 150 项；这是一份操作快照，不是完整的 DOM/无障碍树。
  const SNAPSHOT_SCRIPT = `(() => {
    const options = SNAPSHOT_OPTIONS
    const selectors = 'a[href],button,input:not([type="hidden"]),textarea,select,summary,[role="button"],[role="link"],[role="textbox"],[contenteditable="true"]'
    const root = options.selector ? document.querySelector(options.selector) : document
    if (!root) throw new Error('snapshot selector did not match an element')
    const visible = (el) => {
      const rect = el.getBoundingClientRect()
      if (rect.width < 4 || rect.height < 4) return false
      const style = getComputedStyle(el)
      return style.display !== 'none' && style.visibility !== 'hidden'
    }
    const labelOf = (el) => String(
      el.getAttribute('aria-label')
      || el.getAttribute('placeholder')
      || (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' ? '' : el.innerText)
      || el.getAttribute('name')
      || el.id
      || el.tagName,
    ).replace(/\\s+/g, ' ').trim().slice(0, 120)
    const selectorOf = (el) => {
      if (el.id) return '#' + CSS.escape(el.id)
      const name = el.getAttribute('name')
      if (name) return el.tagName.toLowerCase() + '[name="' + CSS.escape(name) + '"]'
      return ''
    }
    const out = []
    const nodes = new Map()
    // Map 保存实际 DOM 节点，不能用旧 selector 再匹配“长得一样”的替代节点。
    Object.defineProperty(globalThis, REGISTRY_KEY, { value: nodes, configurable: true })
    const seen = new Set()
    const candidates = root === document || !root.matches(selectors)
      ? root.querySelectorAll(selectors)
      : [root, ...root.querySelectorAll(selectors)]
    let truncated = false
    for (const el of candidates) {
      if (seen.has(el) || !visible(el)) continue
      seen.add(el)
      if (out.length >= options.maxElements) { truncated = true; break }
      const rect = el.getBoundingClientRect()
      const ref = FIRST_REF + out.length
      nodes.set(ref, el)
      out.push({
        ref,
        kind: el.getAttribute('role') || el.tagName.toLowerCase(),
        label: labelOf(el),
        x: Math.round(rect.left + rect.width / 2),
        y: Math.round(rect.top + rect.height / 2),
        ...options.includeSelectors ? { selector: selectorOf(el) } : {},
      })
    }
    return {
      url: location.href,
      title: document.title,
      elements: out,
      truncated,
      maxElements: options.maxElements,
      ...options.selector ? { selector: options.selector } : {},
    }
  })()`

  // 数字 ref 只属于这个标签的最近快照；任何新快照、主框架导航都会使旧 ref 失效。
  async function snapshot(options = {}) {
    const { selector, maxElements = 150, includeSelectors = true } = options
    if (selector !== undefined && (typeof selector !== 'string' || selector.trim() === '')) {
      throw new TypeError('snapshot selector must be a non-empty CSS selector when provided')
    }
    if (!Number.isInteger(maxElements) || maxElements < 1 || maxElements > 150) {
      throw new TypeError('snapshot maxElements must be an integer between 1 and 150')
    }
    if (typeof includeSelectors !== 'boolean') throw new TypeError('snapshot includeSelectors must be a boolean')
    refs.clear()
    const version = versionOf()
    const firstRef = nextElementRef + 1
    nextElementRef += 150
    if (!Number.isSafeInteger(nextElementRef)) throw new Error('snapshot ref space exhausted; restart host')
    const script = SNAPSHOT_SCRIPT.replace('REGISTRY_KEY', JSON.stringify(elementRegistryKey))
      .replace('FIRST_REF', String(firstRef))
      .replace('SNAPSHOT_OPTIONS', () => JSON.stringify({ selector, maxElements, includeSelectors }))
    const value = await evaluate(script)
    assertOperation()
    if (version !== versionOf()) throw new Error('page changed during snapshot; take a new snapshot')
    for (const element of value.elements) refs.set(element.ref, true)
    return { ...value, tabId: id }
  }

  const CURSOR_ID = '__dsh_browser_use_automation_cursor__'
  let cursorShown = false
  async function clearCursor() {
    if (!cursorShown) return
    cursorShown = false
    await evaluate(`document.querySelector('#${CURSOR_ID}[data-dsh-cursor]')?.remove()`, { userGesture: false }).catch(() => {})
  }

  // 光标和点击波纹只是页面内的视觉标记，不移动系统指针，也不激活原生窗口。
  // 模板插值发生在主进程；JSON.stringify 把字符串编码成带引号、转义的
  // JavaScript 数据字面量，再嵌入脚本文本。不能把 label/selector 等字符串
  // 直接拼作源码，否则引号、反斜杠或换行会改变脚本含义；它不是 HTML 转义。
  async function showCursor(x, y, label) {
    if (!decorate) return
    cursorShown = true
    await evaluate(`(() => {
      const id = ${JSON.stringify(CURSOR_ID)}
      let host = document.getElementById(id)
      if (host === null) {
        host = document.createElement('div')
        host.id = id
        host.setAttribute('data-dsh-cursor', '')
        host.style.cssText = 'position:fixed;left:0;top:0;width:0;height:0;z-index:2147483647;pointer-events:none;'
        ;(document.documentElement || document.body).appendChild(host)
      }
      // 先移动容器：即使网站阻止了部分装饰，位置仍应对应实际操作点。
      host.style.transform = 'translate3d(${Math.round(x)}px,${Math.round(y)}px,0)'
      try {
        let arrow = host.querySelector('[data-arrow]')
        if (arrow === null) {
          // 用 DOM API 创建节点而不是写 innerHTML。部分网站启用 Trusted Types，
          // 会拒绝给 innerHTML 赋字符串，导致光标容器为空。
          arrow = document.createElement('div')
          arrow.setAttribute('data-arrow', '')
          arrow.style.cssText = 'position:absolute;left:0;top:0;width:14px;height:20px;background:#111;clip-path:polygon(0 0,0 16px,4px 12px,7px 19px,10px 18px,7px 11px,13px 11px);filter:drop-shadow(0 1px 1px rgba(255,255,255,.9));'
          host.appendChild(arrow)
        }
      } catch {}
      try {
        let bubble = host.querySelector('[data-bubble]')
        if (bubble === null) {
          bubble = document.createElement('div')
          bubble.setAttribute('data-bubble', '')
          bubble.style.cssText = 'position:absolute;left:18px;top:14px;padding:3px 7px;border-radius:6px;background:#111;color:#fff;font-family:-apple-system,BlinkMacSystemFont,sans-serif;font-size:12px;line-height:1.3;white-space:nowrap;opacity:.92;'
          host.appendChild(bubble)
        }
        bubble.textContent = ${JSON.stringify(String(label || 'click'))}
      } catch {}
      return true
    })()`).catch(() => {})
  }

  async function showRipple(x, y) {
    if (!decorate) return
    await evaluate(`(() => {
      const host = document.getElementById(${JSON.stringify(CURSOR_ID)})
      if (host === null) return false
      const ring = document.createElement('div')
      ring.style.cssText = 'position:absolute;left:0;top:0;width:34px;height:34px;margin:-17px 0 0 -17px;border:2px solid #ff3b30;border-radius:50%;opacity:.9;'
      host.appendChild(ring)
      const animation = ring.animate(
        [{ transform: 'scale(.35)', opacity: .95 }, { transform: 'scale(1.6)', opacity: 0 }],
        { duration: 550, easing: 'cubic-bezier(.2,.7,.3,1)' },
      )
      animation.addEventListener('finish', () => ring.remove())
      return true
    })()`).catch(() => {})
  }

  async function resolveTarget(ref, mode = 'click') {
    assertOperation()
    if (!Number.isSafeInteger(ref) || !refs.has(ref)) throw new Error(`stale or unknown snapshot ref: ${ref}; take a new snapshot`)
    const version = versionOf()
    const point = await evaluate(`(() => {
      const el = globalThis[${JSON.stringify(elementRegistryKey)}]?.get(${JSON.stringify(ref)})
      if (!el || !el.isConnected || el.ownerDocument !== document) throw new Error('snapshot element was removed; take a new snapshot')
      // Hit-test the final position even on sites with CSS smooth scrolling.
      el.scrollIntoView({ behavior: 'instant', block: 'center', inline: 'center' })
      const rect = el.getBoundingClientRect()
      const style = getComputedStyle(el)
      if (rect.width < 4 || rect.height < 4 || style.display === 'none' || style.visibility !== 'visible' || Number(style.opacity) === 0 || el.disabled || el.closest('[inert]')) throw new Error('snapshot element is not interactable; take a new snapshot')
      const x = rect.left + rect.width / 2, y = rect.top + rect.height / 2
      const top = document.elementFromPoint(x, y)
      if (!top || (top !== el && !el.contains(top))) throw new Error('snapshot element is covered; take a new snapshot')
      const mode = ${JSON.stringify(mode)}
      if (mode !== 'click') {
        const editable = el.isContentEditable || el.tagName === 'TEXTAREA' || (el.tagName === 'INPUT' && ['text','search','email','url','tel','password','number'].includes(el.type))
        if (!editable || el.readOnly) throw new Error('snapshot element is not editable')
        if (mode === 'focus') el.focus()
        if (document.activeElement !== el && !(el.isContentEditable && el.contains(document.activeElement))) throw new Error('input focus changed; take a new snapshot')
      }
      return { x, y }
    })()`)
    if (version !== versionOf() || !refs.has(ref)) throw new Error('page changed before input; take a new snapshot')
    if (!point || !Number.isFinite(point.x) || !Number.isFinite(point.y)) throw new Error('snapshot target is unavailable; take a new snapshot')
    return point
  }

  async function hover(ref) {
    let target = await resolveTarget(ref)
    await showCursor(target.x, target.y, 'hover')
    target = await resolveTarget(ref)
    await cdp('Input.dispatchMouseEvent', { type: 'mouseMoved', x: target.x, y: target.y })
    return { dispatched: true, ref, x: target.x, y: target.y }
  }

  async function click(ref) {
    let target = await resolveTarget(ref)
    await showCursor(target.x, target.y, 'click')
    await cdp('Input.dispatchMouseEvent', { type: 'mouseMoved', x: target.x, y: target.y })
    target = await resolveTarget(ref) // hover 可能展开遮挡层，再次验证，不回退旧坐标。
    // 一旦按下已经发送，释放属于同一次点击的收尾，必须成对完成，不能留下鼠标长按。
    // 取消无法撤销已开始的点击；后续涟漪/等待及排队操作会按取消状态停止。
    await whileLive(async () => {
      assertOperation()
      const pointer = { x: target.x, y: target.y, button: 'left', clickCount: 1 }
      await send('Input.dispatchMouseEvent', { ...pointer, type: 'mousePressed' })
      assertLive()
      await send('Input.dispatchMouseEvent', { ...pointer, type: 'mouseReleased' })
    })
    assertOperation()
    await showRipple(target.x, target.y)
    await delay(160)
    return { clicked: true, ref, x: Math.round(target.x), y: Math.round(target.y) }
  }

  async function scroll(message) {
    const { deltaX, deltaY } = scrollDeltas(message)
    const metrics = await cdp('Page.getLayoutMetrics')
    const width = metrics.cssVisualViewport?.clientWidth
    const height = metrics.cssVisualViewport?.clientHeight
    if (!Number.isFinite(width) || width <= 0 || !Number.isFinite(height) || height <= 0) {
      throw new Error('scroll could not determine the page CSS viewport dimensions')
    }
    const x = message.x === undefined ? Math.floor(width / 2) : message.x
    const y = message.y === undefined ? Math.floor(height / 2) : message.y
    if (!Number.isInteger(x) || x < 0 || x >= width || !Number.isInteger(y) || y < 0 || y >= height) {
      throw new TypeError(`scroll x/y must be integer CSS viewport coordinates (0 <= x < ${width}, 0 <= y < ${height})`)
    }
    await cdp('Input.dispatchMouseEvent', {
      type: 'mouseWheel', x, y, deltaX, deltaY,
    })
    return { dispatched: true, x, y, deltaX, deltaY }
  }

  const KEY_DEFINITIONS = {
    Enter: { key: 'Enter', code: 'Enter', keyCode: 13, text: '\r' },
    Tab: { key: 'Tab', code: 'Tab', keyCode: 9 },
    Escape: { key: 'Escape', code: 'Escape', keyCode: 27 },
    Backspace: { key: 'Backspace', code: 'Backspace', keyCode: 8 },
    Delete: { key: 'Delete', code: 'Delete', keyCode: 46 },
    Insert: { key: 'Insert', code: 'Insert', keyCode: 45 },
    Home: { key: 'Home', code: 'Home', keyCode: 36 },
    End: { key: 'End', code: 'End', keyCode: 35 },
    PageUp: { key: 'PageUp', code: 'PageUp', keyCode: 33 },
    PageDown: { key: 'PageDown', code: 'PageDown', keyCode: 34 },
    ArrowUp: { key: 'ArrowUp', code: 'ArrowUp', keyCode: 38 },
    ArrowDown: { key: 'ArrowDown', code: 'ArrowDown', keyCode: 40 },
    ArrowLeft: { key: 'ArrowLeft', code: 'ArrowLeft', keyCode: 37 },
    ArrowRight: { key: 'ArrowRight', code: 'ArrowRight', keyCode: 39 },
    Space: { key: ' ', code: 'Space', keyCode: 32, text: ' ' },
    ...Object.fromEntries(Array.from({ length: 12 }, (_, index) => {
      const number = index + 1
      return [`F${number}`, { key: `F${number}`, code: `F${number}`, keyCode: 111 + number }]
    })),
  }
  const MODIFIER_DEFINITIONS = {
    Control: { key: 'Control', code: 'ControlLeft', keyCode: 17, bit: 2 },
    Alt: { key: 'Alt', code: 'AltLeft', keyCode: 18, bit: 1 },
    Shift: { key: 'Shift', code: 'ShiftLeft', keyCode: 16, bit: 8 },
    Meta: { key: 'Meta', code: 'MetaLeft', keyCode: 91, bit: 4 },
  }

  function parseKeyChord(input) {
    if (typeof input !== 'string' || input.trim() === '') throw new TypeError('key must be a non-empty supported key name or chord')
    const parts = input.split('+').map(part => part.trim())
    if (parts.some(part => part === '')) throw new TypeError('key chord contains an empty component')
    const modifiers = []
    for (const part of parts.slice(0, -1)) {
      let name = part
      if (name === 'Ctrl') name = 'Control'
      if (name === 'Cmd' || name === 'Command') name = 'Meta'
      if (name === 'Mod') name = process.platform === 'darwin' ? 'Meta' : 'Control'
      const definition = MODIFIER_DEFINITIONS[name]
      if (!definition || modifiers.some(modifier => modifier.name === name)) {
        throw new TypeError(`unsupported or repeated key modifier: ${part}`)
      }
      modifiers.push({ name, ...definition })
    }
    const key = parts.at(-1)
    if (MODIFIER_DEFINITIONS[key] || ['Ctrl', 'Cmd', 'Command', 'Mod'].includes(key)) {
      throw new TypeError('key chord must end with a non-modifier key')
    }
    const definition = KEY_DEFINITIONS[key]
    if (!definition) throw new TypeError(`unsupported key: ${key}`)
    return { modifiers, key: definition }
  }

  async function pressKeyChord(input) {
    const { modifiers, key } = parseKeyChord(input)
    let modifierMask = 0
    const release = []
    let operationError
    try {
      for (const modifier of modifiers) {
        assertOperation()
        modifierMask |= modifier.bit
        const params = {
          type: 'keyDown', key: modifier.key, code: modifier.code,
          windowsVirtualKeyCode: modifier.keyCode, nativeVirtualKeyCode: modifier.keyCode,
          modifiers: modifierMask,
        }
        const keyUp = { ...params, type: 'keyUp' }
        await whileLive(async () => {
          if (beforeKeyDown) await beforeKeyDown()
          assertOperation()
          release.unshift({ params: keyUp, modifierBit: modifier.bit })
          const command = send('Input.dispatchKeyEvent', params)
          return command
        })
        assertOperation()
      }
      assertOperation()
      const params = {
        type: 'keyDown', key: key.key, code: key.code,
        windowsVirtualKeyCode: key.keyCode, nativeVirtualKeyCode: key.keyCode,
        modifiers: modifierMask,
      }
      await whileLive(async () => {
        if (beforeKeyDown) await beforeKeyDown()
        assertOperation()
        release.unshift({ params: { ...params, type: 'keyUp', modifiers: modifierMask }, modifierBit: 0 })
        const producesText = key.text && (modifierMask === 0 || modifierMask === MODIFIER_DEFINITIONS.Shift.bit)
        return send('Input.dispatchKeyEvent',
          producesText ? { ...params, text: key.text } : params)
      })
      assertOperation()
    } catch (error) {
      operationError = error
    }
    const releaseErrors = []
    let releaseMask = modifierMask
    for (const item of release) {
      if (item.modifierBit) releaseMask &= ~item.modifierBit
      try {
        await whileLive(() => send('Input.dispatchKeyEvent', {
          ...item.params, modifiers: releaseMask,
        }))
      } catch (error) {
        releaseErrors.push(error)
      }
    }
    if (operationError && releaseErrors.length > 0) {
      throw new Error(`${operationError.message}; additionally failed to release ${releaseErrors.length} key(s)`, { cause: operationError })
    }
    if (operationError) throw operationError
    if (releaseErrors.length > 0) throw new Error(`failed to release ${releaseErrors.length} key(s): ${releaseErrors[0].message}`)
    return { pressed: input, key: key.key, modifiers: modifiers.map(modifier => modifier.name) }
  }

  // focus 仅改变页面内的输入位置，绝不激活原生窗口。每次插入前确认焦点仍在原元素，
  // 避免网站重渲染/用户切焦后把剩余文字写进其他输入框。
  async function type(ref, text, mode = 'human') {
    if (!['human', 'fast'].includes(mode)) throw new TypeError('type mode must be human or fast')
    let point = await resolveTarget(ref, 'focus')
    const characters = Array.from(text)
    if (mode === 'fast') {
      const progress = { typed: 0, total: characters.length, inFlight: false }
      const job = currentJob()
      if (job) job.inputProgress = progress
      // 小块保留取消和焦点重检边界；只统计已获 CDP 确认的部分，不猜测超时块的结果。
      for (let start = 0; start < characters.length; start += 256) {
        point = await resolveTarget(ref, 'typing')
        const chunk = characters.slice(start, start + 256)
        await whileLive(async () => {
          assertOperation()
          progress.inFlight = true
          await send('Input.insertText', { text: chunk.join('') })
          progress.typed += chunk.length
          progress.inFlight = false
        })
        assertOperation()
      }
      await showCursor(point.x, point.y, 'type')
      assertOperation()
      return { typed: progress.typed }
    }
    for (const character of characters) {
      point = await resolveTarget(ref, 'typing')
      await cdp('Input.insertText', { text: character })
      await delay(18)
    }
    await showCursor(point.x, point.y, 'type')
    await delay(50)
    return { typed: characters.length }
  }

  // 从页面绘制表面获取 JPEG，不截取整个桌面；透明、屏幕外窗口仍保留此表面。
  async function screenshot() {
    const response = await cdp('Page.captureScreenshot', {
      format: 'jpeg',
      quality: 80,
      fromSurface: true,
    })
    return { base64: response.data, mime: 'image/jpeg' }
  }

  // 每轮同时检查文档状态和调用方提供的选择器、文本、URL 前缀条件。
  // 超时返回 ready: false 而不是抛错，保留调用方可区分的业务结果。
  async function waitFor(args) {
    const timeoutMs = Math.min(Math.max(Number(args.timeoutMs) || 10_000, 250), 30_000)
    const deadline = Date.now() + timeoutMs
    const { selector, text, url = '' } = waitConditions(args)
    while (Date.now() < deadline) {
      try {
        const state = await evaluate(`(() => {
          const body = document.body
          return {
            url: location.href,
            ready: document.readyState,
            has: ${selector ? `!!document.querySelector(${JSON.stringify(selector)})` : 'true'},
            text: ${text ? `(body ? body.innerText : '').includes(${JSON.stringify(text)})` : 'true'},
          }
        })()`)
        if (state.ready === 'complete' && state.has === true && state.text === true
          && (url === '' || state.url.startsWith(url))) {
          return { ready: true, reason: 'ok' }
        }
      } catch (error) {
        assertOperation()
        // 仅导航切换执行上下文时重新查询；语法错误等永久错误应立即交还调用方。
        const contextLost = /^(?:Protocol error \(Runtime\.evaluate\): )?(?:execution context was destroyed|cannot find (?:default execution context|context with specified id)|inspected target navigated or closed)/i
        if (!contextLost.test(error.message)) throw error
      }
      await delay(150)
    }
    return { ready: false, reason: `timeout after ${timeoutMs}ms` }
  }

  // 轻量状态查询不重建 refs；只有 snapshot 会替换元素编号映射。
  async function pageState(options) {
    return evaluate(`(() => ({
      url: location.href,
      title: document.title,
      readyState: document.readyState,
      bodyText: document.body ? document.body.innerText.slice(0, 400) : '',
    }))()`, options)
  }

  async function readText(message) {
    const maxChars = message.maxChars === undefined ? 6000 : message.maxChars
    if (!Number.isInteger(maxChars) || maxChars < 1 || maxChars > READ_MAX_CHARS) {
      throw new TypeError('read maxChars must be an integer between 1 and 24000')
    }
    let selector = message.selector === undefined ? '' : message.selector
    if (typeof selector !== 'string' || (message.selector !== undefined && selector.trim() === '')) {
      throw new TypeError('read selector must be a non-empty CSS selector when provided')
    }
    let offset = 0
    let cursorToken
    if (message.cursor !== undefined) {
      if (typeof message.cursor !== 'string' || message.cursor.length > 4096
        || !/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(message.cursor)) throw new TypeError('read cursor is invalid')
      const [payload, signature] = message.cursor.split('.')
      if (createHmac('sha256', readCursorKey).update(payload).digest('base64url') !== signature) {
        throw new Error('stale read cursor; wrong window or invalid cursor, read again')
      }
      let token
      try { token = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) } catch { throw new TypeError('read cursor is invalid') }
      if (token?.format !== 1 || token.version !== versionOf() || typeof token.selector !== 'string'
        || (message.selector !== undefined && token.selector !== selector)
        || typeof token.fingerprint !== 'string' || !Number.isSafeInteger(token.offset) || token.offset < 1) {
        throw new Error('stale read cursor; page or selector changed, read again')
      }
      cursorToken = token
      selector = token.selector
      offset = token.offset
    }
    const version = versionOf()
    const result = await evaluate(`(() => {
      const selector = ${JSON.stringify(selector)}
      const root = selector ? document.querySelector(selector) : document.body
      if (!root) throw new Error(selector ? 'read selector did not match an element' : 'page has no body to read')
      if (!(root instanceof HTMLElement)) throw new Error('read target must be an HTML element')
      const style = getComputedStyle(root)
      let rendered = false
      if (style.display !== 'none' && style.visibility === 'visible' && Number(style.opacity) !== 0 && !root.closest('[hidden]')) {
        if (style.display === 'contents') {
          // 该容器没有自己的盒子，Range 也能检测直接文本节点的布局，不改动页面选区。
          const range = document.createRange()
          range.selectNodeContents(root)
          rendered = range.getClientRects().length > 0
        } else rendered = root.getClientRects().length > 0
      }
      // innerText on an unrendered root can fall back to textContent and expose hidden text.
      const text = rendered ? root.innerText : ''
      let hashA = 2166136261
      let hashB = 2654435769
      for (let index = 0; index < text.length; index++) {
        const code = text.charCodeAt(index)
        hashA = Math.imul(hashA ^ code, 16777619) >>> 0
        hashB = Math.imul(hashB ^ (code + index), 2246822519) >>> 0
        hashB ^= hashB >>> 13
      }
      const fingerprint = text.length.toString(36) + '.' + hashA.toString(36) + '.' + hashB.toString(36)
      const start = ${offset}
      const limit = ${maxChars}
      if (start > text.length) throw new Error('stale read cursor; page content became shorter, read again')
      let end = Math.min(start + limit, text.length)
      if (end > 0 && end < text.length
        && /[\\uD800-\\uDBFF]/.test(text[end - 1]) && /[\\uDC00-\\uDFFF]/.test(text[end])) end--
      if (start < text.length && end === start) throw new Error('read maxChars is too small for the next Unicode character; increase maxChars to at least 2')
      return {
        url: location.href, title: document.title, text: text.slice(start, end),
        totalChars: text.length, offset: start, returnedChars: end - start, truncated: end < text.length, fingerprint,
      }
    })()`)
    if (version !== versionOf()) throw new Error('page changed during read; read again')
    if (cursorToken && result.fingerprint !== cursorToken.fingerprint) {
      throw new Error('stale read cursor; page content changed, read again')
    }
    const nextOffset = result.offset + result.returnedChars
    const hasMore = result.offset + result.returnedChars < result.totalChars
    let nextCursor
    if (hasMore) {
      const payload = Buffer.from(JSON.stringify({ format: 1, version, selector, offset: nextOffset, fingerprint: result.fingerprint }), 'utf8').toString('base64url')
      nextCursor = payload + '.' + createHmac('sha256', readCursorKey).update(payload).digest('base64url')
      if (nextCursor.length > 4096) throw new Error('read selector is too long for a continuation cursor; use a shorter selector')
    }
    const { fingerprint, ...page } = result
    return { ...page, hasMore, ...hasMore ? { nextCursor } : {} }
  }


  async function insertText(text) {
    const frame = await focusedFrame()
    const version = versionOf()
    const editable = frame && await whileLive(() => evaluateFrame(frame, `(() => {
      let el = document.activeElement
      while (el?.shadowRoot?.activeElement) el = el.shadowRoot.activeElement
      if (!el || el.closest('[inert]') || el.matches(':disabled') || el.readOnly) return false
      if (el.tagName === 'INPUT') return ['text','search','email','url','tel','password','number'].includes(el.type)
      if (el.tagName === 'TEXTAREA' || el.isContentEditable || el.editContext) return true
      if (el === document.body || el === document.documentElement) return false
      // 封闭 shadow tree 内的选区会映射为宿主节点。单查编辑命令会误认已失焦编辑器的旧选区。
      const range = document.getSelection()?.getComposedRanges()[0]
      return !!range && range.startContainer === range.endContainer && range.endOffset === range.startOffset + 1
        && range.startContainer.childNodes[range.startOffset] === el && document.queryCommandEnabled('insertText')
    })()`))
    assertOperation()
    if (!editable) throw new Error('no focused editable target; focus a text field or editor before inserting text')
    await whileLive(async () => {
      assertOperation()
      if (frame !== await focusedFrame() || version !== versionOf()) throw new Error('input focus or page changed before text dispatch')
      assertOperation()
      return send('Input.insertText', { text })
    })
    assertOperation()
    return { typed: Array.from(text).length }
  }

  async function evaluateResult(expression, timeout) {
    try {
      const value = await evaluate(expression, { timeout })
      const serialized = typeof value === 'string' ? value : JSON.stringify(value ?? null)
      let end = Math.min(serialized.length, EVAL_RESULT_MAX_CHARS)
      if (end > 0 && end < serialized.length
        && /[\uD800-\uDBFF]/.test(serialized[end - 1])
        && /[\uDC00-\uDFFF]/.test(serialized[end])) end--
      return {
        ok: true,
        value: serialized.slice(0, end),
        truncated: end < serialized.length,
      }
    } catch (error) {
      assertOperation()
      return { ok: false, exception: String(error && error.message ? error.message : error) }
    }
  }

  return { invalidate: () => refs.clear(), evaluateResult, insertText, snapshot, click, hover, type, scroll, pressKeyChord, screenshot, clearCursor, waitFor, pageState, readText }
}

export function inputErrorMessage(error, progress) {
  const message = error.message || String(error)
  if (!progress) return message
  const pending = progress.inFlight ? ', an in-flight chunk may still complete' : ''
  return message + `; input progress: ${progress.typed}/${progress.total} Unicode code points acknowledged${pending}; inspect the field before continuing, do not retry automatically`
}
