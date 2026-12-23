const test = require('tape')

const {
  loadWebTorrent,
  getCacheSlots,
  getWindowsPaths,
  MAX_CONNECT_ATTEMPTS_ENTRIES
} = require('../../src/renderer/lib/webtorrent-patches')

const MB = 1024 * 1024

// Returns a stand-in for a torrent, with the patched methods
async function createTorrent (props) {
  await loadWebTorrent()
  const { default: Torrent } = await import('webtorrent/lib/torrent.js')
  return Object.assign(Object.create(Torrent.prototype), props)
}

test('update queue: many blocks cause a single update', async t => {
  const callbacks = []
  global.window = { requestIdleCallback: cb => callbacks.push(cb) }
  t.teardown(() => { delete global.window })

  let numUpdates = 0
  const torrent = await createTorrent({
    destroyed: false,
    _updateWireWrapper: () => { numUpdates++ }
  })

  for (let i = 0; i < 1000; i++) torrent._update()
  t.equal(callbacks.length, 1, 'one callback queued')

  callbacks.shift()()
  t.equal(numUpdates, 1, 'updated once')

  torrent._update()
  t.equal(callbacks.length, 1, 'can queue again after the update ran')
})

test('update queue: keeps working after an update throws', async t => {
  const callbacks = []
  global.window = { requestIdleCallback: cb => callbacks.push(cb) }
  t.teardown(() => { delete global.window })

  const torrent = await createTorrent({
    destroyed: false,
    _updateWireWrapper: () => { throw new Error('test') }
  })
  torrent._update()
  t.throws(callbacks.shift(), /test/)
  torrent._update()
  t.equal(callbacks.length, 1)

  const destroyed = await createTorrent({ destroyed: true })
  destroyed._update()
  t.equal(callbacks.length, 1, 'destroyed torrents queue nothing')
})

test('cache: limited by size', t => {
  t.equal(getCacheSlots(256 * 1024), 20)
  t.equal(getCacheSlots(4 * MB), 16)
  t.equal(getCacheSlots(16 * MB), 4)
  t.equal(getCacheSlots(64 * MB), 2)
  t.end()
})

test('file names: allowed on Windows, unique, and unchanged elsewhere', async t => {
  t.deepEqual(getWindowsPaths([
    'Show\\Episode: One.mp4',
    'Show\\Episode One.mp4',
    'Show\\episode? one.mp4',
    'What?\\a.txt',
    'Etc...\\???',
    'plain.mkv'
  ]), [
    'Show\\Episode One.mp4',
    'Show\\Episode One (2).mp4',
    'Show\\episode one (3).mp4',
    'What\\a.txt',
    'Etc\\_',
    'plain.mkv'
  ])

  const { default: getReservedRegex } = await import('filename-reserved-regex')
  t.equal('Episode: One?.mp4'.replace(getReservedRegex(), ''),
    process.platform === 'win32' ? 'Episode One.mp4' : 'Episode: One?.mp4')
})

test('file names: original paths survive processing the metadata twice', async t => {
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')
  Object.defineProperty(process, 'platform', { value: 'win32' })
  t.teardown(() => Object.defineProperty(process, 'platform', platform))

  const torrent = await createTorrent({ client: {}, private: true, _debug: () => {} })
  // Magnet links have no files at first
  torrent._processParsedTorrent({ files: [], announce: [], urlList: [], private: true })
  const parsed = { files: [{ path: 'Show\\a: b.mp4' }], pieceLength: 1, announce: [], urlList: [], private: true }
  torrent._processParsedTorrent(parsed)
  torrent._processParsedTorrent(torrent)
  t.equal(torrent.files[0].path, 'Show\\a b.mp4')
  t.deepEqual(torrent._originalPaths, ['Show\\a: b.mp4'])
})

test('web seeds: original file names, escaped', async t => {
  await loadWebTorrent()
  const { default: WebConn } = await import('webtorrent/lib/webconn.js')
  const http = require('http')
  const urls = []
  const server = http.createServer((req, res) => { urls.push(req.url); res.end('ab') })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.teardown(() => server.close())

  const torrent = {
    path: '/x',
    pieceLength: 4,
    files: [{ path: 'changed', offset: 0, length: 2 }, { path: 'b.mp4', offset: 2, length: 2 }],
    _originalPaths: [['a', 'Is it #1?.mp4'].join(require('path').sep)]
  }
  const conn = Object.assign(Object.create(WebConn.prototype), {
    url: `http://127.0.0.1:${server.address().port}/seed/`, _torrent: torrent
  })
  const data = await new Promise((resolve, reject) => {
    conn.httpRequest(0, 0, 4, (err, data) => err ? reject(err) : resolve(data))
  })
  t.equal(Buffer.from(data).toString(), 'abab')
  t.deepEqual(urls.sort(), ['/seed/a/Is%20it%20%231%3F.mp4', '/seed/b.mp4'])
  t.equal(conn._torrent, torrent)
})

test('peers: tries another connection method each time', async t => {
  const attempts = []
  const torrent = await createTorrent({
    client: { utp: true, secure: 1, torrentPort: 1, throttleGroups: {} },
    destroyed: false,
    paused: false,
    _peers: new Map(),
    _debug: () => {},
    _queue: { push: peer => attempts.push(`${peer.type} ${peer.secure}`) },
    _drain: () => {},
    _registerPeer: () => {}
  })
  const addr = '10.0.0.1:6881'
  for (let i = 0; i < 4; i++) torrent._addPeer(addr, 'utp')
  t.deepEqual(attempts, ['tcpOutgoing 1', 'utpOutgoing 1', 'tcpOutgoing 0', 'tcpOutgoing 1'])
  t.equal(torrent.client.secure, 1, 'setting restored')

  for (let i = 0; i < 2 * MAX_CONNECT_ATTEMPTS_ENTRIES; i++) torrent._addPeer(`10.1.${i >> 8}.${i & 255}:1`, 'utp')
  t.equal(torrent._connectAttempts.size, MAX_CONNECT_ATTEMPTS_ENTRIES, 'history is limited')

  attempts.length = 0
  for (let i = 0; i < 2; i++) torrent._addPeer('[::1]:6881', 'tcp')
  t.deepEqual(attempts, ['tcpOutgoing 1', 'tcpOutgoing 0'], 'no uTP for IPv6')
})

test('encryption: peers can connect, each with its own key', async t => {
  await loadWebTorrent()
  const { default: Wire } = await import('bittorrent-protocol')
  const infoHash = 'aa'.repeat(20)

  const publicKeys = []
  const connect = () => new Promise(resolve => {
    const out = new Wire('tcpOutgoing', 1)
    const incoming = new Wire('tcpIncoming', 1)
    incoming.on('crypto-infohash', () => incoming.setInfoHash(infoHash))
    out.once('data', data => publicKeys.push(Buffer.from(data.subarray(0, 96)).toString('hex')))
    out.once('crypto-handshake', () => out.handshake(infoHash, 'bb'.repeat(20)))
    incoming.once('handshake', hash => {
      resolve(hash)
      out.destroy()
      incoming.destroy()
    })
    out.pipe(incoming).pipe(out)
    out.startEncryption(infoHash)
  })
  t.deepEqual(await Promise.all([connect(), connect(), connect()]), [infoHash, infoHash, infoHash])
  t.equal(new Set(publicKeys).size, 3, 'keys differ')
})

test('requests: a slow peer that fails later does not cause a second download', async t => {
  const torrent = await createTorrent({
    destroyed: false,
    ready: true,
    bitfield: { get: () => false },
    _reservations: [],
    _debug: () => {},
    _update: () => {}
  })
  const { default: Wire } = await import('bittorrent-protocol')
  // A stand-in for a piece with a single block
  let isFree = true
  torrent.pieces = [{
    reserve: () => {
      if (!isFree) return -1
      isFree = false
      return 0
    },
    cancel: () => { isFree = true },
    chunkOffset: () => 0,
    chunkLength: () => 16384
  }]

  const [slow, fast] = [1024, MB].map(speed => {
    const wire = new Wire('tcpOutgoing')
    wire.peerChoking = false
    wire.downloadSpeed = () => speed
    return wire
  })
  t.ok(torrent._request(slow, 0, false))
  t.ok(Number.isInteger(slow.requests[0].order), 'requests are numbered')
  t.ok(torrent._request(fast, 0, true), 'the fast peer takes the block')
  t.ok(slow.requests[0].isReleased, 'the slow request is marked')

  slow._onChoke()
  t.equal(slow.requests.length, 0)
  t.notOk(torrent._request(fast, 0, false), 'the block is still reserved')
  slow.destroy()
  fast.destroy()
})
