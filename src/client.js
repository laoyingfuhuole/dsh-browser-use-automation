/**
 * 插件侧的浏览器客户端（JavaScript，不是 Java）。
 *
 * 本文件运行在 DSH 的 Node 环境；一个共享 Electron 子进程承载多个对话窗口。
 * 每个请求携带 conversationId，host 将它分配到对应窗口的独立操作队列；
 * TCP 连接、认证和进程生命周期共用，页面及 ref 不共用，登录存储共用。
 * 二者通过本机 TCP 交换一行一个的 JSON 消息，先用随机 token 认证，再执行操作。
 * 一次启动经历：创建进程 → 读取端口 → 连接 TCP → hello 认证 → 可执行工具。
 * 插件卸载、启动失败或连接断开时，统一释放子进程及未完成的调用。
 */

import { spawn } from 'node:child_process'
import { createRequire } from 'node:module'
import { randomBytes } from 'node:crypto'
import { connect } from 'node:net'
import { accessSync, constants, existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { verifyInstallation } from './integrity.js'

import { electronRange, managedVersion, findManagedRuntime, runtimeInstallPlan, installManagedRuntime } from './runtime.js'

export { electronRange }
const HOST_ENTRY = fileURLToPath(new URL('../host/main.cjs', import.meta.url))
const READY_TIMEOUT_MS = 20_000
const CALL_TIMEOUT_MS = 60_000
const READY_OUTPUT_LIMIT = 64 * 1024

/** 仅做文件系统检查，不启动程序；文件存在也不证明其架构/版本与包声明一致。 */
function accessibleFile(path, mode) {
  try {
    if (!statSync(path).isFile()) return false
    accessSync(path, mode)
    return true
  } catch { return false }
}

function runnableFile(path) {
  return accessibleFile(path, process.platform === 'win32' ? constants.F_OK : constants.X_OK)
}

// 插件声明采用 ^M.m.p（M >= 1）。只接受同一主版本的稳定版，构建标识不影响兼容性。
function compatibleElectron(version) {
  const floor = /^\^([1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.exec(electronRange)
  if (!floor) throw new Error(`Unsupported Electron dependency range in package.json: ${electronRange}`)
  const actual = typeof version === 'string' && /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:\+[\da-z-]+(?:\.[\da-z-]+)*)?$/i.exec(version)
  if (!actual || actual[1] !== floor[1]) return false
  if (actual[2] !== floor[2]) return Number(actual[2]) > Number(floor[2])
  return Number(actual[3]) >= Number(floor[3])
}

function shellPath(path) {
  // PowerShell doubles embedded quotes. POSIX shells close the literal and escape the quote.
  const escaped = process.platform === 'win32' ? path.replace(/['‘’‚‛]/g, "'$&") : path.replaceAll("'", "'\\''")
  return `'${escaped}'`
}

/**
 * 读取 Electron 安装状态，不触发下载或安装脚本。返回值可供维护命令使用，
 * 不把“npm 包存在”误当作“Electron 可执行文件就绪”。实际可运行性由启动握手验证。
 */
export function inspectElectronRuntime({ legacy = true } = {}) {
  const override = process.env.ELECTRON_PATH
  if (typeof override === 'string' && override.length > 0) {
    const path = resolve(override)
    return { status: runnableFile(path) ? 'ready' : 'invalid-override', source: 'ELECTRON_PATH', path, packages: [] }
  }
  const managed = findManagedRuntime()
  if (managed) return { status: 'ready', source: 'managed', path: managed, packages: [] }
  if (!legacy) return { status: 'managed-missing', source: null, path: null, packages: [] }
  const roots = new Map()
  try {
    const require = createRequire(import.meta.url)
    roots.set(dirname(require.resolve('electron')), 'package')
  } catch { /* 本包依赖不可解析时，继续查找明确的 profile 安装。 */ }
  const profiles = resolve(process.env.DSH_HOME || join(homedir(), '.dsh'), 'profiles')
  try {
    for (const name of readdirSync(profiles).sort()) {
      const root = join(profiles, name, 'node_modules', 'electron')
      if (existsSync(join(root, 'package.json')) && !roots.has(root)) roots.set(root, 'profile')
    }
  } catch { /* profiles 尚不存在或不可读取，不妨碍报告本包依赖的状态。 */ }
  const packages = []
  const expected = process.platform === 'darwin'
    ? join('Electron.app', 'Contents', 'MacOS', 'Electron')
    : process.platform === 'win32' ? 'electron.exe' : 'electron'
  for (const [root, source] of roots) {
    let version = null
    let relative = ''
    try { version = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).version ?? null } catch {}
    try { relative = readFileSync(join(root, 'path.txt'), 'utf8').trim() } catch {}
    const platformBinary = join(root, 'dist', expected)
    const candidates = [relative && join(root, 'dist', relative), platformBinary].filter(Boolean)
    const path = candidates.find(runnableFile)
    const installer = join(root, 'install.js')
    const installScript = accessibleFile(installer, constants.R_OK) ? installer : null
    let repairCommand = null
    if (!path && compatibleElectron(version)) {
      if (process.platform !== 'win32' && accessibleFile(platformBinary, constants.F_OK)) repairCommand = `chmod u+x ${shellPath(platformBinary)}`
      else if (installScript) repairCommand = `node ${shellPath(installScript)}`
    }
    packages.push({ root, version, ready: !!path, installScript, repairCommand })
    if (path) return { status: 'ready', source, path, packages }
  }
  return { status: packages.length > 0 ? 'binary-missing' : 'package-missing', source: null, path: null, packages }
}

export function binaryRepairMessage(runtime) {
  const pkg = runtime.packages.find(item => item.repairCommand) ?? runtime.packages[0]
  const detail = `Electron npm package ${pkg.version ?? '(unknown version)'} at ${pkg.root} has no runnable executable.`
  if (!pkg.repairCommand) return `${detail} Reinstall electron@${electronRange} using this DSH profile’s package manager to restore a compatible package and its installer.`
  const shell = process.platform === 'win32' ? 'PowerShell' : 'your terminal'
  return `${detail} To repair it, run in ${shell}:\n${pkg.repairCommand}`
}

/**
 * 保留原调用入口；失败时明确区分覆盖路径无效、包缺失和依赖安装产物缺失。
 * 诊断命令只读取状态，修复由用户/市场审批后执行，不私自下载、换镜像或改 profile。
 */
export function resolveElectronPath(runtime = inspectElectronRuntime()) {
  if (runtime.status === 'ready') return runtime.path
  const error = new Error(runtime.status === 'invalid-override'
    ? `dsh-browser-use-automation: ELECTRON_PATH (${runtime.path}) must point to a runnable bare Electron file. Correct or unset the override.`
    : runtime.status === 'binary-missing'
      ? `dsh-browser-use-automation: ${binaryRepairMessage(runtime)}`
      : 'dsh-browser-use-automation: no Electron package or executable found. Use a browser tool in DSH to approve installation of the managed runtime, or set ELECTRON_PATH to a runnable bare Electron executable. Run npm run check:runtime for details.')
  error.code = runtime.status === 'invalid-override' ? 'BROWSER_USE_ELECTRON_PATH_INVALID'
    : runtime.status === 'binary-missing' ? 'BROWSER_USE_ELECTRON_BINARY_MISSING' : 'BROWSER_USE_ELECTRON_PACKAGE_MISSING'
  error.runtime = runtime
  throw error
}

/**
 * 将一次事件等待转换为 Promise；readValue 返回 undefined 时表示数据尚未完整。
 * 事件完成、超时和取消共用 finish，避免遗留计时器或监听器。
 * signal 属于整次 host 启动，不是某个工具调用：销毁 host 时能立即中止等待。
 */
function waitForEvent(emitter, event, readValue, signal, timeoutMs, timeoutMessage) {
  return new Promise((resolve, reject) => {
    const finish = (error, value) => {
      clearTimeout(timer)
      emitter.off(event, onEvent)
      signal.removeEventListener('abort', onAbort)
      if (error) reject(error)
      else resolve(value)
    }
    const onEvent = (...args) => {
      try {
        const value = readValue(...args)
        if (value !== undefined) finish(null, value)
      } catch (error) {
        finish(error)
      }
    }
    const onAbort = () => finish(signal.reason)
    const timer = setTimeout(() => finish(new Error(timeoutMessage)), timeoutMs)
    emitter.on(event, onEvent)
    signal.addEventListener('abort', onAbort, { once: true })
    if (signal.aborted) onAbort()
  })
}

/**
 * 等待共享启动，但允许一个调用者提前离开。取消只结束本次等待，不会把其他
 * 调用共用的 Electron 启动一起取消。Promise 的成功/失败处理仍保留，接住后续结果。
 */
function waitForStartup(starting, signal) {
  if (!signal) return starting
  return new Promise((resolve, reject) => {
    const finish = (handler, value) => {
      signal.removeEventListener('abort', onAbort)
      handler(value)
    }
    const onAbort = () => finish(reject, new Error('browser operation aborted'))
    signal.addEventListener('abort', onAbort, { once: true })
    starting.then(value => finish(resolve, value), error => finish(reject, error))
    if (signal.aborted) onAbort()
  })
}

/** 管理一个按需启动的 host：构造对象不会启动进程，首次 call 才会启动。 */
export class HostClient {
  /** @param {{width?: number, height?: number}} [options] */
  constructor(options = {}) {
    this.options = options
    this.child = null
    this.socket = null
    this.nextId = 1
    // Map 用请求 id 保存尚未完成的 Promise；收到响应时找到对应调用者。
    this.pending = new Map()
    this.starting = null
    this.lifecycle = null
    this.buffer = ''
    this.stderr = ''
    this.configuration = Promise.resolve()
    this.componentRevision = 0
    this.appliedComponentRevision = -1
  }

  isReady() {
    return this.starting === null && this.socket !== null && !this.socket.destroyed
  }

  configureComponents(components) {
    this.options.components = [...components]
    this.componentRevision++
    // 未启动时只更新首次握手配置，不因界面开关启动 Electron。
    if (this.starting !== null || this.socket === null || this.socket.destroyed) return
    const lifecycle = this.lifecycle
    this.configuration = this.syncComponents(lifecycle.signal)
    this.configuration.catch(error => { if (this.lifecycle === lifecycle) this.dispose(error) })
  }

  async syncComponents(signal) {
    if (this.options.components === undefined) return
    while (this.appliedComponentRevision !== this.componentRevision) {
      const revision = this.componentRevision
      await this.request({ id: this.nextId++, op: 'components', enabled: [...this.options.components] }, 5000, signal)
      signal.throwIfAborted()
      this.appliedComponentRevision = revision
    }
  }

  /**
   * 发送一个工具操作。await 只等待异步结果，不会阻塞整个 Node 进程。
   * 已取消的调用不启动浏览器；启动中的取消也不会继续发送该操作。
   * 取消/超时立即结束客户端等待，并尽力通知 host 跳过排队操作，或在当前
   * CDP 调用结束后停止后续步骤；点击的按下/松开属于最小配对清理，可能完成。
   * 不会强行终止已运行的页面脚本，也不回滚已发生的导航、点击等页面效果，
   * 更不会自动关闭窗口、重置或重试。旧操作未真正结束时，其窗口队列仍会等待。
   * @param {string} op host 操作名，与工具名不同，例如 navigate。
   * @param {{conversationId: string} & Record<string, unknown>} payload 对话 ID 与操作参数。
   * @param {AbortSignal} [signal] 由工具执行器提供的取消信号。
   * @param {Function} [approveInstall] 由 DSH 发起的安装审批，只在冷启动需要修复时调用。
   * @returns {Promise<unknown>} host 返回的操作结果。
   */
  async call(op, payload = {}, signal, approveInstall) {
    if (signal?.aborted) throw new Error('browser operation aborted')
    const conversationId = payload?.conversationId
    if (typeof conversationId !== 'string' || conversationId.trim() === '') {
      throw new TypeError('browser operation requires a non-empty conversationId')
    }
    // 发起调用时捕获参数，避免等待 host 启动期间调用者修改对象而串到别的窗口。
    // request id/op 由客户端控制，conversationId 由工具的 exec.agent.id 提供。
    const message = { ...payload, conversationId, op }
    const starting = this.ensureStarted(approveInstall, signal)
    const lifecycle = this.lifecycle
    await waitForStartup(starting, signal)
    await waitForStartup(this.configuration, signal)
    // starting 收尾的微任务窗口仍可能卸载组件；发页面操作前补齐最后一代能力配置。
    if (this.appliedComponentRevision !== this.componentRevision) {
      await waitForStartup(this.syncComponents(lifecycle.signal), signal)
    }
    if (signal?.aborted) throw new Error('browser operation aborted')
    if (this.lifecycle !== lifecycle) throw new Error('browser host changed before the command was sent')
    // close/reset 只显式销毁此对话的窗口。共享 host 及其他对话继续运行；只有
    // dispose（插件卸载或连接故障）才释放子进程，不能在这里自动重建或杀掉它。
    return this.request({ ...message, id: this.nextId++ }, CALL_TIMEOUT_MS, signal)
  }

  ensureStarted(approveInstall, ownerSignal) {
    // 必须先等待 starting：TCP 已连接不代表 hello 认证已经完成。
    if (this.starting !== null) return this.starting
    if (this.socket !== null && !this.socket.destroyed) return Promise.resolve()
    const lifecycle = new AbortController()
    this.lifecycle = lifecycle
    const starting = this.start(lifecycle.signal, approveInstall, ownerSignal).catch(error => {
      // 旧启动稍后失败时，不能清理已经重启的新一代进程。
      if (this.lifecycle === lifecycle) this.dispose(error)
      throw error
    }).finally(() => {
      if (this.starting === starting) this.starting = null
    })
    this.starting = starting
    return starting
  }

  async start(signal, approveInstall, ownerSignal) {
    // 磁盘被市场换包后，旧实例不得悄悄启动新 host；由 DSH 完成重载后再使用。
    verifyInstallation()
    const runtime = inspectElectronRuntime({ legacy: !approveInstall })
    let reason = runtime.status === 'invalid-override'
      ? '指定的 ELECTRON_PATH 无法执行：' + runtime.path
      : '未找到版本与资源均完整的独立 Electron 运行时。'
    if (runtime.status === 'ready' || !approveInstall) {
      const electron = resolveElectronPath(runtime)
      try { return await this.launch(electron, signal, runtime.source === 'managed') } catch (error) {
        if (!approveInstall || error.code !== 'BROWSER_USE_ELECTRON_VERSION_MISMATCH') throw error
        reason = error.message
        signal.throwIfAborted()
        const stopped = waitForEvent(this.child, 'exit', () => true, signal, 5000, 'incompatible browser host did not exit')
        this.releaseTransport()
        await stopped
      }
    }
    const plan = runtimeInstallPlan()
    const installation = ownerSignal ? AbortSignal.any([signal, ownerSignal]) : signal
    installation.throwIfAborted()
    const approved = await approveInstall(plan, reason, installation)
    installation.throwIfAborted()
    if (approved !== true) throw new Error('已拒绝安装 Electron，本次浏览器操作已取消。')
    verifyInstallation()
    const electron = await installManagedRuntime(plan, installation, runtime.path)
    installation.throwIfAborted()
    verifyInstallation()
    await this.launch(electron, signal, true)
  }

  async launch(electron, signal, managed) {
    const token = randomBytes(24).toString('hex')
    const env = { ...process.env, BROWSER_USE_TOKEN: token }
    // DSH 自身可能设置此变量；子进程必须运行 Electron，而不是普通 Node。
    delete env.ELECTRON_RUN_AS_NODE
    env.BROWSER_USE_WIDTH = String(this.options.width || 1400)
    env.BROWSER_USE_HEIGHT = String(this.options.height || 900)
    if (this.options.components !== undefined) env.BROWSER_USE_COMPONENTS = JSON.stringify(this.options.components)
    this.buffer = ''
    this.stderr = ''

    const child = spawn(electron, [HOST_ENTRY], { env, stdio: ['ignore', 'pipe', 'pipe'] })
    this.child = child
    child.stderr.setEncoding('utf8')
    child.stderr.on('data', chunk => {
      if (this.child === child) this.stderr = (this.stderr + chunk).slice(-4000)
    })
    child.on('error', error => {
      if (this.child === child) this.dispose(error)
    })
    child.on('exit', (code, exitSignal) => {
      if (this.child !== child) return
      this.dispose(new Error(`browser host exited (code=${code}, signal=${exitSignal})${this.stderr ? `: ${this.stderr}` : ''}`))
    })

    // stdout 仅负责启动通知；真正的操作通过独立 TCP 通道传输。
    // 一行 JSON 可能分多块到达，必须等到换行后再解析。
    let output = ''
    let readyBytes = 0
    child.stdout.setEncoding('utf8')
    const port = await waitForEvent(child.stdout, 'data', chunk => {
      readyBytes += Buffer.byteLength(chunk, 'utf8')
      if (readyBytes > READY_OUTPUT_LIMIT) throw new Error(`browser host ready output exceeded ${READY_OUTPUT_LIMIT} bytes`)
      output += chunk
      let newline = output.indexOf('\n')
      while (newline >= 0) {
        const line = output.slice(0, newline).trim()
        output = output.slice(newline + 1)
        newline = output.indexOf('\n')
        // Windows Electron 可能在执行脚本前写 CRLF。只跳过空白行，不能把真实
        // 的非空错误输出也忽略，否则启动失败会被误报成普通 ready 超时。
        if (line === '') continue
        try {
          const value = JSON.parse(line)
          const port = value?.port
          if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('invalid port')
          return port
        } catch {
          throw new Error(`browser host sent invalid ready line: ${JSON.stringify(line.slice(0, 200))}`)
        }
      }
    }, signal, READY_TIMEOUT_MS, `browser host did not become ready in ${READY_TIMEOUT_MS}ms`)
    signal.throwIfAborted()

    const socket = connect({ host: '127.0.0.1', port })
    this.socket = socket
    socket.setEncoding('utf8')
    socket.on('data', chunk => {
      if (this.socket === socket) this.onData(chunk)
    })
    socket.on('error', error => {
      if (this.socket === socket) this.dispose(error)
    })
    socket.on('close', () => {
      if (this.socket === socket) this.dispose(new Error('browser host connection closed'))
    })
    await waitForEvent(socket, 'connect', () => true, signal, 5000, 'browser host connection timed out')
    signal.throwIfAborted()
    // id 0 留给认证；普通操作从 1 开始。认证也使用同一套请求清理逻辑。
    const hello = await this.request({ id: 0, op: 'hello', token }, 5000, signal)
    if (!compatibleElectron(hello?.electronVersion) || (managed && hello.electronVersion !== managedVersion)) {
      const actual = typeof hello?.electronVersion === 'string' && hello.electronVersion ? hello.electronVersion : '(unreported)'
      const error = new Error(`dsh-browser-use-automation: Electron at ${electron} reported version ${actual}. This plugin requires ${managed ? managedVersion : electronRange}. Use a compatible Electron or approve managed runtime setup in DSH.`)
      error.code = 'BROWSER_USE_ELECTRON_VERSION_MISMATCH'
      throw error
    }
    await this.syncComponents(signal)
    signal.throwIfAborted()
  }

  /**
   * 普通操作与 hello 共用的 RPC 请求。无论完成路径为何，都只能结算一次，
   * 且必须同时删除 pending、取消计时器、移除 abort 监听器。
   */
  request(message, timeoutMs, signal) {
    return new Promise((resolve, reject) => {
      const socket = this.socket
      const lifecycle = this.lifecycle
      const { id, op, conversationId } = message
      let settled = false
      let sent = false
      let cancellationRequested = false
      let cancellationSent = false
      // cancel 是无需响应的通知，不分配 id/pending，也不启动或重启 host。
      // 捕获原连接、生命周期和对话 ID，防止旧请求取消到后来创建的连接/窗口。
      const sendCancel = () => {
        if (!sent || cancellationSent || op === 'hello' || op === 'cancel') return
        if (this.socket !== socket || this.lifecycle !== lifecycle || lifecycle?.signal.aborted) return
        if (socket === null || socket.destroyed || socket.writable === false) return
        cancellationSent = true
        try {
          socket.write(`${JSON.stringify({ op: 'cancel', requestId: id, conversationId })}\n`, () => {})
        } catch {
          // 取消是尽力通知；发送失败不覆盖原来的取消/超时错误，也不重试操作。
        }
      }
      const settle = (handler, value) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        this.pending.delete(id)
        signal?.removeEventListener('abort', onAbort)
        handler(value)
      }
      const cancel = error => {
        if (settled) return
        cancellationRequested = true
        // 客户端取消先于 host 回报；无法知道在途块的精确结果，不能诱导重试整段输入。
        if (op === 'type' && message.mode === 'fast' && sent) {
          error.message += '; fast input may be partially inserted or still settling; inspect the field before continuing, do not retry automatically'
        }
        settle(reject, error)
        sendCancel()
      }
      const onAbort = () => cancel(new Error('browser operation aborted'))
      const timer = setTimeout(() => {
        cancel(new Error(`browser host timed out after ${timeoutMs}ms on ${op}`))
      }, timeoutMs)
      this.pending.set(id, {
        resolve: value => settle(resolve, value),
        reject: error => settle(reject, error),
      })
      signal?.addEventListener('abort', onAbort, { once: true })
      if (signal?.aborted) {
        onAbort()
        return
      }
      try {
        const line = `${JSON.stringify(message)}\n`
        // toJSON 也可能触发取消；尚未写入 socket 时不能发送原操作或 cancel。
        if (settled) return
        if (socket === null || socket.destroyed || socket.writable === false
          || this.socket !== socket || this.lifecycle !== lifecycle || lifecycle?.signal.aborted) {
          settle(reject, new Error('browser host connection closed before the command was sent'))
          return
        }
        socket.write(line, error => {
          if (error) settle(reject, error)
        })
        // write 返回 false 只表示背压，消息仍已提交；抛错则不会执行到这里。
        sent = true
        if (cancellationRequested) sendCancel()
      } catch (error) {
        settle(reject, error)
      }
    })
  }

  /** TCP 是字节流：可能收到半条消息或多条消息，buffer 保留尚未到换行的部分。 */
  onData(chunk) {
    this.buffer += chunk
    if (this.buffer.length > 16 * 1024 * 1024) {
      this.dispose(new Error('browser host response exceeded buffer limit'))
      return
    }
    let newline = this.buffer.indexOf('\n')
    while (newline >= 0) {
      const line = this.buffer.slice(0, newline)
      this.buffer = this.buffer.slice(newline + 1)
      newline = this.buffer.indexOf('\n')
      if (line.trim() === '') continue
      let message
      try {
        message = JSON.parse(line)
      } catch {
        continue
      }
      if (message === null || typeof message !== 'object') continue
      const pending = this.pending.get(message.id)
      // 超时/取消后的迟到响应没有调用者，应忽略而不是重用。
      if (pending === undefined) continue
      if (message.ok === true) pending.resolve(message.result)
      else pending.reject(new Error(message.error || 'browser host error'))
    }
  }

  /**
   * 统一释放连接和子进程，可以重复调用。先断开对象引用，再关闭实际资源，
   * 这样旧资源稍后触发的 exit/close 回调不会误伤新启动的 host。
   */
  dispose(error = new Error('browser host disposed')) {
    const { lifecycle } = this
    this.lifecycle = null
    this.starting = null
    this.configuration = Promise.resolve()
    this.appliedComponentRevision = -1
    this.buffer = ''
    this.stderr = ''
    // 先把原始错误交给请求，再取消启动等待，避免把断连误报成用户取消。
    for (const pending of this.pending.values()) pending.reject(error)
    this.pending.clear()
    this.releaseTransport()
    lifecycle?.abort(error)
  }

  releaseTransport() {
    const { child, socket } = this
    this.child = null
    this.socket = null
    socket?.destroy()
    if (child !== null) {
      try {
        child.kill('SIGTERM')
      } catch {
        // 进程可能已退出；重复释放不应掩盖原始错误。
      }
    }
  }
}
