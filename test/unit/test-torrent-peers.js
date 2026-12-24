const test = require('tape')

const { isRejected, replaceSlowPeers } = require('../../src/renderer/lib/torrent-peers')

const SECOND = 1000

// A stand-in for a torrent that has peers with these speeds, in bytes per second
function createTorrent (speeds, numQueued = 10) {
  const torrent = {
    ready: true,
    client: { maxConns: speeds.length },
    pieces: [{}, null],
    wires: [],
    _peers: new Map(),
    _queue: new Array(numQueued).fill({}),
    _numConns: speeds.length,
    _numPending: 0,
    _rarityMap: { _pieces: [speeds.length, 1] }
  }
  speeds.forEach((speed, i) => {
    const wire = { speed, downloaded: 0, amInterested: true, requests: [{}], peerPieces: { get: () => true } }
    torrent.wires.push(wire)
    torrent._peers.set(i, { wire, addr: `1.1.1.${i}:1`, destroy: () => torrent._peers.delete(i) })
  })
  return torrent
}

function run (torrent, seconds) {
  for (let time = 0; time <= seconds; time += 5) {
    replaceSlowPeers(torrent, time * SECOND)
    for (const wire of torrent.wires) wire.downloaded += wire.speed * 5
  }
  return [...torrent._peers.keys()]
}

test('peers: replaces the slowest ones, a few at a time', t => {
  const speeds = [1000, 900, 20, 10, 600, 30, 800, 700, 650, 1000, 1000]
  t.equal(run(createTorrent(speeds), 5).length, 11, 'they get some time first')

  const torrent = createTorrent(speeds)
  t.deepEqual(run(torrent, 10), [0, 1, 4, 5, 6, 7, 8, 9, 10], 'the two slowest')
  t.ok(isRejected(torrent, '1.1.1.3:1', 20 * SECOND))
  t.notOk(isRejected(torrent, '1.1.1.4:1', 20 * SECOND))
  t.notOk(isRejected(torrent, '1.1.1.3:1', 3600 * SECOND), 'tries it again later')

  torrent._numConns = 5
  t.notOk(isRejected(torrent, '1.1.1.2:1', 20 * SECOND), 'or if there is room')
  t.end()
})

test('peers: keeps slow ones if replacing them does not help', t => {
  const speeds = [1000, 1000, 1000, 10]
  const isKept = (change, numQueued) => {
    const torrent = createTorrent(speeds, numQueued)
    change(torrent)
    return run(torrent, 30).length === 4
  }
  t.notOk(isKept(() => {}))
  t.ok(isKept(() => {}, 0), 'no other peers')
  t.ok(isKept(torrent => { torrent._numConns = 3 }), 'there is room for more')
  t.ok(isKept(torrent => { torrent.done = true }), 'seeding')
  t.ok(isKept(torrent => { torrent._rarityMap._pieces[0] = 1 }), 'nobody else has a piece')
  t.ok(isKept(torrent => torrent.wires.forEach(wire => { wire.requests = [] })), 'nothing left to request')
  t.ok(isKept(torrent => { torrent.wires[3].type = 'webSeed' }), 'web seed')
  t.ok(isKept(torrent => { torrent.wires[3].speed = 600 }), 'not much slower')
  t.end()
})
