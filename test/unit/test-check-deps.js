const fs = require('fs')
const os = require('os')
const path = require('path')
const test = require('tape')

const { isInstalled, isSupportedNode } = require('../../bin/check-deps')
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
  const install = (name, version) => write(`node_modules/${name}/package.json`, JSON.stringify({ version }))
  const dependencies = { electron: '45.0.0', webtorrent: '^3.0.0' }

  write('package.json', JSON.stringify({ dependencies }))
  write('package-lock.json', JSON.stringify({
    packages: {
      '': { dependencies },
      'node_modules/electron': { version: '45.0.0' },
      'node_modules/webtorrent': { version: '3.0.21' },
      'node_modules/other-platform': { version: '1.0.0', optional: true }
    }
  }))
  t.notOk(isInstalled(root, 'x64'), 'nothing installed')

  install('electron', '45.0.0')
  install('webtorrent', '3.0.21')
  t.notOk(isInstalled(root, 'x64'), 'no Electron binary')

  write('node_modules/electron/path.txt', 'electron.exe')
  write('node_modules/electron/.installed-arch', 'x64')
  t.ok(isInstalled(root, 'x64'), 'all installed')
  t.notOk(isInstalled(root, 'arm64'), 'Electron for another CPU')

  install('webtorrent', '1.9.7')
  t.notOk(isInstalled(root, 'x64'), 'packages of another branch')
  install('webtorrent', '3.0.21')

  fs.rmSync(path.join(root, 'node_modules/webtorrent'), { recursive: true })
  t.notOk(isInstalled(root, 'x64'), 'a package was removed')
  install('webtorrent', '3.0.21')

  write('package.json', JSON.stringify({ dependencies: { ...dependencies, added: '1.0.0' } }))
  t.notOk(isInstalled(root, 'x64'), 'package.json changed')
  t.end()
})
