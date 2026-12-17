import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync, unlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'

const paths = [
  'package.json', 'index.js', 'src/tools.js', 'src/integrity.js', 'cordis.patch.yml',
  'src/playwright-client.js', 'src/playwright-page.js', 'src/playwright-browser.js', 'src/playwright-downloads.js',
  'src/page-actions.js', 'src/page-requests.js', 'src/download-quota.js',
  'src/review.js', 'src/review-ui.js',
  'src/native-window.js', 'src/window-helper/manifest.json', 'src/window-helper/worker.js',
  'src/core.js', 'src/component.js', 'src/components.json', 'src/prompts.js',
  'src/basic.js', 'src/read.js', 'src/files.js', 'src/requests.js', 'src/eval.js',
  'README.md', 'LICENSE',
]

async function fixture(t, changeManifest) {
  const root = mkdtempSync(join(tmpdir(), 'browser-use-integrity-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const files = {}
  for (const path of paths) {
    const content = path === 'package.json'
      ? JSON.stringify({ name: 'dsh-browser-use-automation', version: '0.3.5', type: 'module' })
      : path === 'src/integrity.js'
        ? readFileSync(new URL('../src/integrity.js', import.meta.url), 'utf8')
        : `fixture ${path}\n`
    mkdirSync(dirname(join(root, path)), { recursive: true })
    writeFileSync(join(root, path), content)
    files[path] = createHash('sha256').update(content).digest('hex')
  }
  const manifest = { schema: 1, name: 'dsh-browser-use-automation', version: '0.3.5', files }
  changeManifest?.(manifest)
  writeFileSync(join(root, 'integrity.json'), JSON.stringify(manifest))
  const module = await import(pathToFileURL(join(root, 'src/integrity.js')).href + `?fixture=${randomUUID()}`)
  return { root, module }
}

const mismatch = error => error.code === 'BROWSER_USE_INSTALLATION_MISMATCH'

test('complete package verifies independently of the checkout', async t => {
  const h = await fixture(t)
  const result = h.module.verifyInstallation()
  assert.equal(result.version, '0.3.5')
  assert.equal(result.filesChecked, paths.length - 2)
  assert.equal(result.manifestFiles, paths.length)
})

test('modified or missing runtime files are rejected', async t => {
  for (const missing of [false, true]) {
    const h = await fixture(t)
    if (missing) unlinkSync(join(h.root, 'src/page-actions.js'))
    else writeFileSync(join(h.root, 'src/page-actions.js'), 'modified')
    assert.throws(() => h.module.verifyInstallation(), mismatch)
  }
})

test('non-runtime documentation may change while runtime code changes still fail', async t => {
  const h = await fixture(t)
  writeFileSync(join(h.root, 'README.md'), 'documentation changed')
  assert.doesNotThrow(() => h.module.verifyInstallation())
  writeFileSync(join(h.root, 'src/playwright-client.js'), 'runtime code changed')
  assert.throws(() => h.module.verifyInstallation(), mismatch)
})

test('changing manifest after module load requires reload', async t => {
  const h = await fixture(t)
  writeFileSync(join(h.root, 'integrity.json'), '{}')
  assert.throws(() => h.module.verifyInstallation(), error => mismatch(error) && /reload required/.test(error.message))
})

for (const [name, mutate] of [
  ['required runtime omitted', value => { delete value.files['src/page-actions.js'] }],
  ['unsupported schema', value => { value.schema = 99 }],
  ['invalid checksum', value => { value.files['index.js'] = 'not-a-hash' }],
  ['parent traversal', value => { value.files['../outside'] = 'a'.repeat(64) }],
  ['version mismatch', value => { value.version = '0.3.6' }],
]) {
  test(`invalid installation rejects ${name}`, async t => {
    const h = await fixture(t, mutate)
    assert.throws(() => h.module.verifyInstallation(), mismatch)
  })
}

test('release attestation consumes the tarball tested on macOS and Windows', () => {
  const workflow = readFileSync(new URL('../.github/workflows/ci.yml', import.meta.url), 'utf8')
  const smoke = workflow.split('\n  packed-playwright:\n')[1].split('\n  attest-release:\n')[0]
  assert.match(smoke, /needs: package/)
  for (const os of ['macos-latest', 'windows-latest']) assert.ok(smoke.includes(os))
  assert.match(smoke, /name: tested-npm-tarball/)
  assert.match(smoke, /npm install .*release\/\*\.tgz/)
  const attest = workflow.split('\n  attest-release:\n')[1]
  assert.match(attest, /needs: \[test, package, packed-playwright\]/)
  assert.match(attest, /name: tested-npm-tarball/)
})
