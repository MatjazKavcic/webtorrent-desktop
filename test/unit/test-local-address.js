const test = require('tape')

const getLocalAddress = require('../../src/renderer/lib/local-address')

test('local-address: depends on the host', t => {
  t.plan(2)
  t.timeoutAfter(10000)
  getLocalAddress('127.0.0.1', address => t.equal(address, '127.0.0.1'))
  getLocalAddress('host.invalid', address => t.equal(address, null))
})
