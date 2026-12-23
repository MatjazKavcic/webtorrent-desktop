const fs = require('fs')
const os = require('os')
const path = require('path')
const test = require('tape')

const { getTarget, isInstalled, isSupportedNode } = require('../../bin/check-deps')
const { engines } = require('../../package.json')

test('check-deps: supported Node.js versions', t => {
  for (const version of ['22.18.0', '22.20.1', '24.11.0', '24.24.0', '26.2.0']) {
    t.ok(isSupportedNode(version, engines.node), version)
  }
  for (const version of ['20.19.0', '22.12.0', '23.11.0', '24.10.9']) {
    t.notOk(isSupportedNode(version, engines.node), version)
  }
  t.end()
})

test('check-deps: finds missing and outdated packages', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'check-deps-'))
  t.teardown(() => fs.rmSync(root, { recursive: true }))

  const write = (name, content) => {
    fs.mkdirSync(path.dirname(path.join(root, name)), { recursive: true })
    fs.writeFileSync(path.join(root, name), content)
  }
  const dependencies = { electron: '45.0.0', webtorrent: '^3.0.0', fromGit: 'a/b', vendored: 'file:v' }
  const packages = {
    'node_modules/electron': { version: '45.0.0' },
    'node_modules/webtorrent': { version: '3.0.21' },
    'node_modules/fromGit': { version: '1.0.0', resolved: 'git#2' },
    'node_modules/vendored': { resolved: 'v', link: true }
  }
  const optional = { 'node_modules/other-platform': { version: '1.0.0', optional: true } }
  const saveInstalled = changes => {
    write('node_modules/.package-lock.json', JSON.stringify({ packages: { ...packages, ...changes } }))
  }
  const saveTarget = () => write('node_modules/electron/.installed-for', getTarget(root))

  write('package.json', JSON.stringify({ dependencies }))
  t.notOk(isInstalled(root), 'no lockfile')

  write('package-lock.json', JSON.stringify({ packages: { '': { dependencies }, ...packages, ...optional } }))
  t.notOk(isInstalled(root), 'nothing installed')

  saveInstalled()
  for (const location of Object.keys(packages)) write(`${location}/package.json`, '{}')
  saveTarget()
  t.notOk(isInstalled(root), 'no Electron binary')

  write('node_modules/electron/path.txt', 'electron.exe')
  t.ok(isInstalled(root), 'all installed')

  saveInstalled({ 'node_modules/webtorrent': { version: '1.9.7' } })
  t.notOk(isInstalled(root), 'packages of another branch')
  saveInstalled({ 'node_modules/fromGit': { version: '1.0.0', resolved: 'git#1' } })
  t.notOk(isInstalled(root), 'another Git revision with the same version')
  saveInstalled({ 'node_modules/vendored': { version: '1.0.0', resolved: 'https://registry' } })
  t.notOk(isInstalled(root), 'the original instead of the vendored package')
  saveInstalled({ 'node_modules/webtorrent': { version: '3.0.21', integrity: 'other' } })
  t.notOk(isInstalled(root), 'other contents with the same version')
  saveInstalled({ 'node_modules/webtorrent/node_modules/debug': { version: '1.0.0' } })
  t.notOk(isInstalled(root), 'an extra package')
  write('node_modules/.package-lock.json', '{"pack')
  t.notOk(isInstalled(root), 'damaged file')
  saveInstalled()

  fs.rmSync(path.join(root, 'node_modules/webtorrent'), { recursive: true })
  t.notOk(isInstalled(root), 'a package was removed')
  write('node_modules/webtorrent/package.json', '{}')

  const arch = process.env.ELECTRON_INSTALL_ARCH
  process.env.ELECTRON_INSTALL_ARCH = 'other'
  t.notOk(isInstalled(root), 'Electron for another CPU')
  if (arch === undefined) delete process.env.ELECTRON_INSTALL_ARCH
  else process.env.ELECTRON_INSTALL_ARCH = arch
  t.ok(isInstalled(root), 'all installed again')

  write('package.json', JSON.stringify({ dependencies, overrides: { a: '1.0.0' } }))
  t.notOk(isInstalled(root), 'overrides changed')
  write('package.json', JSON.stringify({ dependencies: { ...dependencies, added: '1.0.0' } }))
  t.notOk(isInstalled(root), 'dependencies changed')
  t.end()
})
