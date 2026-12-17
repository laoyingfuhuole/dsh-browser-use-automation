// This function runs exclusively in the reviewer's browser. No site HTML,
// URLs or scripts are interpolated into the viewer document.
function viewer() {
  const byId = id => document.getElementById(id)
  const image = byId('page')
  const keyboard = byId('keyboard')
  const control = byId('control')
  const finish = byId('finish')
  const status = byId('status')
  const invitation = location.hash.slice(1)
  history.replaceState(null, '', '/')
  let token = invitation || sessionStorage.getItem('viewer')
  let revision
  let editing = false
  let stopped = false
  let finishing = false
  let pending = Promise.resolve()
  let generation = 0
  let timer

  function mode(enabled, message) {
    generation++
    editing = enabled
    document.body.classList.toggle('active', editing)
    control.textContent = editing ? '切回预览' : '接手操作'
    status.textContent = message || (editing ? '正在操作原网页，提交会立即生效' : '只读预览，自动操作已暂停')
    keyboard.value = ''
    keyboard.blur()
  }

  function stop(message) {
    stopped = true
    clearTimeout(timer)
    mode(false, message)
    image.removeAttribute('src')
    image.hidden = control.hidden = finish.hidden = true
    byId('site').textContent = '浏览器审核'
    byId('until').textContent = ''
    if (sessionStorage.getItem('viewer') === token) sessionStorage.removeItem('viewer')
  }

  async function send(action) {
    const response = await fetch('/review', {
      method: 'POST', credentials: 'omit', redirect: 'error', signal: AbortSignal.timeout(8000),
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
      body: JSON.stringify(action),
    }).catch(error => {
      stop('审核连接已断开。请回到 DSH 检查网页状态，请勿重复提交。')
      throw error
    })
    if (response.status === 403 || response.status === 410) {
      stop('链接已使用或失效，请回到 DSH 重新申请审核。')
      throw new Error()
    }
    if (!response.ok) throw new Error()
    return response.json()
  }

  function queue(task) {
    pending = pending.then(() => { if (!stopped) return task() }).catch(() => {
      if (stopped) return
      mode(false, '已暂停，请核对页面或在 DSH 处理弹框。未自动重试操作。')
      control.disabled = true
    })
    return pending
  }

  function schedule(ms) {
    clearTimeout(timer)
    if (!stopped && !finishing) timer = setTimeout(refresh, ms)
  }
  function refresh() {
    if (document.hidden || finishing || finish.disabled) return
    queue(async () => {
      const frame = await send({ type: 'frame' })
      if (stopped || finishing) return
      const next = new Image()
      next.src = 'data:image/jpeg;base64,' + frame.base64
      await next.decode()
      if (stopped || finishing) return
      if (revision !== frame.revision || control.disabled) mode(false)
      revision = frame.revision
      byId('site').textContent = frame.origin
      image.src = next.src
      image.hidden = control.disabled = false
    }).then(() => schedule(control.disabled ? 1500 : editing ? 320 : 1000))
  }

  control.onclick = () => queue(async () => {
    const enabled = !editing
    await send({ type: 'control', enabled, revision })
    mode(enabled && !document.hidden)
    if (editing) keyboard.focus({ preventScroll: true })
  })
  finish.onclick = () => {
    finishing = true
    control.disabled = finish.disabled = true
    queue(async () => {
      await send({ type: 'finish' })
      stop('审核已结束。网页仍保留在 DSH 中，结束审核不会提交表单。')
    }).finally(() => {
      if (stopped) return
      finishing = finish.disabled = false
      schedule(0)
    })
  }

  function input(action) {
    if (!editing || document.hidden || finishing) return
    const current = generation
    queue(async () => {
      if (!editing || current !== generation) return
      await send({ ...action, revision })
      schedule(35)
    })
  }
  function point(event) {
    const rect = image.getBoundingClientRect()
    return { x: (event.clientX - rect.left) / rect.width, y: (event.clientY - rect.top) / rect.height }
  }
  image.onclick = event => {
    if (!editing) return
    keyboard.focus({ preventScroll: true })
    input({ type: 'click', ...point(event) })
  }
  image.addEventListener('wheel', event => {
    if (!editing || event.ctrlKey) return
    event.preventDefault()
    const scale = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? 600 : 1
    const delta = n => Math.max(-5000, Math.min(5000, n * scale))
    input({ type: 'wheel', ...point(event), dx: delta(event.deltaX), dy: delta(event.deltaY) })
  }, { passive: false })
  keyboard.onkeydown = event => {
    if (!editing || event.isComposing || event.keyCode === 229) return
    let key = event.key
    if ((event.ctrlKey || event.metaKey) && key.toLowerCase() === 'a') key = 'ControlOrMeta+a'
    else if (event.altKey || event.ctrlKey || event.metaKey ||
      !['Enter', 'Tab', 'Backspace', 'Delete', 'Escape', 'Home', 'End', 'ArrowLeft', 'ArrowRight',
        'ArrowUp', 'ArrowDown', 'PageUp', 'PageDown'].includes(key)) return
    else if (key === 'Tab' && event.shiftKey) key = 'Shift+Tab'
    event.preventDefault()
    input({ type: 'key', key })
  }
  function enterText() {
    if (keyboard.value) input({ type: 'text', text: keyboard.value })
    keyboard.value = ''
  }
  keyboard.oninput = event => { if (!event.isComposing) enterText() }
  keyboard.oncompositionend = () => setTimeout(enterText, 0)
  document.addEventListener('visibilitychange', () => {
    if (stopped) return
    if (document.hidden) mode(false)
    else schedule(0)
  })

  async function connect() {
    if (!token) return stop('缺少审核凭据，请使用 DSH 提供的完整链接。')
    if (invitation) {
      const data = await send({ type: 'claim' })
      token = data.viewer
      sessionStorage.setItem('viewer', token)
      sessionStorage.setItem('expiresAt', String(data.expiresAt))
    }
    const expiry = Number(sessionStorage.getItem('expiresAt'))
    byId('until').textContent = new Date(expiry).toLocaleTimeString('zh-CN') + ' 到期'
    setTimeout(() => { if (!stopped) stop('审核已到期，可回到 DSH 获取新链接。') }, expiry - Date.now())
    finish.disabled = false
    refresh()
  }
  connect().catch(() => { if (!stopped) stop('无法连接，请检查 DSH 是否仍在运行。') })
}

export function reviewPage(nonce) {
  return `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>浏览器审核 · DSH</title>
<style nonce="${nonce}">
*{box-sizing:border-box}body{margin:0;background:#f1f4f7;color:#182839;font:14px/1.5 system-ui,sans-serif}
header,footer,.row{display:flex;align-items:center;gap:14px;flex-wrap:wrap}
header{position:sticky;top:0;padding:16px 3%;background:white;border-bottom:1px solid #d8e1e7;z-index:1}
strong{font-size:16px}#site{flex:1 1 170px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:#476074;font-family:monospace}
button{border:1px solid #c7d1db;color:#223d53;background:white;cursor:pointer;border-radius:8px;padding:9px 17px;font:inherit;font-weight:600}
button:disabled{opacity:.55;cursor:default}#control{background:#106555;color:white;border-color:#106555}
button:hover{filter:brightness(.95)}main{width:94%;max-width:1550px;margin:18px auto}
.row,footer{justify-content:space-between;color:#4a6073}#status{color:#205c57;font-weight:600}
#status:before{display:inline-block;content:'';border-radius:50%;background:#279684;width:8px;height:8px;margin-right:8px}
.active #status{color:#944200}.active #status:before{background:#db7700}
img{width:100%;margin:15px 0;background:white;box-shadow:0 3px 18px #151e2b12;outline:1px solid #d4dfe6;border-radius:5px;user-select:none}
.active img{cursor:pointer;outline:2px solid #de922a}textarea{position:fixed;left:0;top:0;width:1px;height:1px;opacity:0;pointer-events:none}
footer{font-size:13px} [hidden]{display:none}
</style></head><body>
<header><strong>DSH · 网页审核</strong><span id="site">正在连接原网页…</span>
<button id="control" disabled>接手操作</button><button id="finish" disabled>结束审核</button></header>
<main><div class="row"><span id="status" role="status">正在建立本机连接</span><span id="until"></span></div>
<img id="page" draggable="false" alt="原标签页实时画面" hidden>
<textarea id="keyboard" aria-label="向原网页输入" tabindex="-1" autocomplete="off" spellcheck="false"></textarea>
<footer><span>接手后可点击、滚动、输入或粘贴文字。网页弹框和文件请求请在 DSH 处理。</span><span>结束审核不会自动提交</span></footer></main>
<script nonce="${nonce}">(${viewer.toString()})()</script></body></html>`
}
