const test = require('tape')

const { isSupportedNode } = require('../../bin/check-deps')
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
