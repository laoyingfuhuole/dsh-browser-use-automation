/**
 * Electron 运行环境预检：不启动浏览器、不下载文件、不改 profile。
 * Electron 的 npm 包与二进制是两项独立产物；npm registry 镜像不等同于二进制镜像。
 * 不要求完整性清单已更新，方便开发者在修改源码后仍能检查本机依赖。
 */
import { dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { binaryRepairMessage, electronRange, inspectElectronRuntime } from '../src/client.js'

const args = process.argv.slice(2)
try {
  if (args.length > 1 || (args.length === 1 && args[0] !== '--json')) throw new Error('Usage: npm run check:runtime -- [--json]')
  const runtime = inspectElectronRuntime()
  const result = {
    ...runtime, requiredElectron: electronRange,
    interactiveStatus: runtime.source === 'managed' || runtime.source === 'ELECTRON_PATH' && runtime.status === 'ready'
      ? 'ready-for-handshake' : 'approval-needed',
    platform: process.platform, arch: process.arch,
    statusMeaning: runtime.status === 'ready' ? 'Executable file found; actual Electron version and launch still require the host handshake.'
      : runtime.status === 'binary-missing' ? 'Electron package installed, but binary download/install is incomplete or not executable.'
        : runtime.status === 'invalid-override' ? 'ELECTRON_PATH is explicit but invalid; it is not silently ignored.'
          : 'No declared package or profile executable found.',
    repair: {
      automaticChanges: false,
      packageMissing: 'Run a browser tool in DSH and choose 安装并继续 to prepare the independent runtime.',
      binaryMissing: runtime.status === 'binary-missing' ? binaryRepairMessage(runtime)
        : 'When a compatible package is missing its executable, the startup error includes the local repair command if its installer is available.',
      mirror: 'npm --registry only controls package metadata/downloads. Configure ELECTRON_MIRROR explicitly if an Electron binary mirror is required, and verify the chosen source. No mirror is selected automatically.',
      override: 'Set ELECTRON_PATH to an actual compatible bare Electron executable, not a .cmd shim, app directory, packaged DSH executable, or an archive.',
    },
    packageDirectory: dirname(fileURLToPath(new URL('../package.json', import.meta.url))),
  }
  if (args[0] === '--json') console.log(JSON.stringify(result, null, 2))
  else {
    console.log(`${runtime.status === 'ready' ? 'READY' : 'NOT READY'}: ${runtime.status}`)
    if (runtime.path) console.log(`Executable: ${runtime.path}`)
    for (const pkg of runtime.packages) {
      console.log(`Package: ${pkg.root} (npm metadata ${pkg.version ?? 'unknown'})`)
    }
    console.log(result.statusMeaning)
    if (result.interactiveStatus === 'approval-needed') console.log(result.repair.packageMissing)
    console.log(result.repair.mirror)
    if (runtime.status === 'binary-missing') console.log(result.repair.binaryMissing)
    if (runtime.status === 'invalid-override') console.log(result.repair.override)
    console.log('Read-only filesystem diagnosis; no browser, download, or profile update was started.')
  }
  process.exitCode = runtime.status === 'ready' ? 0 : 1
} catch (error) {
  if (args.includes('--json')) console.log(JSON.stringify({ status: 'diagnostic-error', error: error.message }))
  else console.error(`ERROR: ${error.message}`)
  process.exitCode = 2
}
