import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

// Run the shipped entry points in a temporary install, isolated from the checkout and real DSH profiles.
function fixture(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'browser-runtime-')))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  for (const file of ['package.json', 'src/client.js', 'src/runtime.js', 'src/integrity.js', 'scripts/check-runtime.mjs']) {
    mkdirSync(dirname(join(root, file)), { recursive: true })
    copyFileSync(new URL('../' + file, import.meta.url), join(root, file))
  }
  const env = { ...process.env, DSH_HOME: 'profiles home', ELECTRON_PATH: '', NODE_PATH: '' }
  const options = { cwd: root, env, encoding: 'utf8' }
  const pkg = join(root, env.DSH_HOME, 'profiles', "Owner's $desktop", 'node_modules', 'electron')
  const installer = join(pkg, 'install.js')
  function installPackage(version) {
    mkdirSync(pkg, { recursive: true })
    writeFileSync(join(pkg, 'package.json'), JSON.stringify({ version }))
  }
  function failure() {
    const source = `import { resolveElectronPath } from './src/client.js'
      try { resolveElectronPath() } catch ({ code, message }) { console.log(JSON.stringify({ code, message })) }`
    return JSON.parse(execFileSync(process.execPath, ['--input-type=module', '-e', source], options))
  }
  function diagnostic() {
    const result = spawnSync(process.execPath, ['scripts/check-runtime.mjs', '--json'], options)
    assert.equal(result.status, 1, result.stderr)
    return JSON.parse(result.stdout)
  }
  return { root, pkg, env, installer, options, installPackage, failure, diagnostic }
}

test('missing executable reports a copyable local installer command in both the tool error and diagnostic', t => {
  const h = fixture(t)
  h.installPackage('44.11.6')
  writeFileSync(h.installer, "require('node:fs').writeFileSync(__dirname + '/ran', 'yes'); process.stdout.write(__filename)")
  const error = h.failure()
  const report = h.diagnostic()
  assert.equal(error.code, 'BROWSER_USE_ELECTRON_BINARY_MISSING')
  assert.ok(error.message.includes(h.pkg))
  assert.ok(error.message.includes('44.11.6'))
  const command = error.message.split('\n').at(-1)
  assert.match(command, /^node /)
  assert.equal(report.packages[0].installScript, h.installer)
  assert.equal(report.packages[0].repairCommand, command)
  assert.ok(report.repair.binaryMissing.endsWith('\n' + command))
  assert.equal(existsSync(join(h.pkg, 'ran')), false)
  const output = process.platform === 'win32'
    ? execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', command], h.options)
    : execFileSync('sh', ['-c', command], h.options)
  assert.equal(output.trimEnd(), h.installer)
  assert.ok(existsSync(join(h.pkg, 'ran')))
})

test('missing package, invalid override and missing or incompatible installers have distinct repair guidance', t => {
  const h = fixture(t)
  assert.equal(h.failure().code, 'BROWSER_USE_ELECTRON_PACKAGE_MISSING')
  h.installPackage('44.11.6')
  const incomplete = h.failure()
  assert.equal(incomplete.code, 'BROWSER_USE_ELECTRON_BINARY_MISSING')
  assert.match(incomplete.message, /Reinstall electron@\^44\.10\.0/)
  assert.equal(h.diagnostic().packages[0].installScript, null)
  h.installPackage('43.3.0')
  writeFileSync(h.installer, '')
  assert.equal(h.diagnostic().packages[0].repairCommand, null)
  h.env.ELECTRON_PATH = join(h.root, 'missing')
  assert.equal(h.failure().code, 'BROWSER_USE_ELECTRON_PATH_INVALID')
})

test('present POSIX executable with missing execute permission gets a permission repair', { skip: process.platform === 'win32' }, t => {
  const h = fixture(t)
  h.installPackage('44.10.0')
  const relative = process.platform === 'darwin' ? 'Electron.app/Contents/MacOS/Electron' : 'electron'
  const binary = join(h.pkg, 'dist', relative)
  mkdirSync(dirname(binary), { recursive: true })
  writeFileSync(binary, '', { mode: 0o600 })
  const command = h.failure().message.split('\n').at(-1)
  assert.match(command, /^chmod u\+x /)
  execFileSync('sh', ['-c', command], h.options)
  const report = JSON.parse(execFileSync(process.execPath, ['scripts/check-runtime.mjs', '--json'], h.options))
  assert.equal(report.path, binary)
  assert.equal(report.status, 'ready')
})
