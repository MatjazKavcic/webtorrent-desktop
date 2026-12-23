const test = require('tape')

const { sendOnAllNetworks } = require('../../src/renderer/lib/multicast')

test('multicast: sends on all networks', async t => {
  const sent = []
  const socket = {
    setMulticastInterface (address) {
      if (address === 'broken') throw new Error('EADDRNOTAVAIL')
      this.network = address
    },
    // Like the real one, this sends later
    send: sendOnAllNetworks(function (message, port, address, cb) {
      setImmediate(() => {
        sent.push([message, address, this.network])
        if (cb) cb(null, message.length)
      })
    }, () => ['broken', 'wsl', 'lan'])
  }
  const send = (...args) => new Promise(resolve => socket.send(...args, (...result) => resolve(result)))

  const results = await Promise.all([
    send('a', 1900, '239.255.255.250'),
    send('bc', 5353, '224.0.0.251')
  ])
  t.deepEqual(results, [[null, 1], [null, 2]], 'calls back once, without the error')
  t.deepEqual(sent, [
    ['a', '239.255.255.250', 'wsl'],
    ['a', '239.255.255.250', 'lan'],
    ['bc', '224.0.0.251', 'wsl'],
    ['bc', '224.0.0.251', 'lan']
  ])

  sent.length = 0
  await send('d', 80, '192.168.0.2')
  t.equal(sent.length, 1, 'other messages are sent once')
})
