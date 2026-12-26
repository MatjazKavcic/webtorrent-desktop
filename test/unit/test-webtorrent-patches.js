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

test('web seeds: stop when a request is cancelled', async t => {
  await loadWebTorrent()
  const { default: WebConn } = await import('webtorrent/lib/webconn.js')
  const http = require('http')
  let onClose
  const isClosed = new Promise(resolve => { onClose = resolve })
  const server = http.createServer((req, res) => {
    res.write('a')
    res.on('close', onClose)
    conn.emit('cancel', 1, 0, 2)
    conn.emit('cancel', 0, 0, 2)
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.teardown(() => server.close())

  const conn = Object.assign(Object.create(WebConn.prototype), {
    url: `http://127.0.0.1:${server.address().port}/`,
    _torrent: { path: '/x', pieceLength: 2, files: [{ path: 'a', offset: 0, length: 4 }] }
  })
  const { timeout } = AbortSignal
  conn.httpRequest(0, 0, 2, () => t.fail('an error would disable the web seed for a while'))
  t.equal(AbortSignal.timeout, timeout)
  await isClosed
  await new Promise(resolve => setTimeout(resolve, 20))
  t.equal(conn.listenerCount('cancel'), 0)
})

test('web seeds: only get blocks that are available', async t => {
  await loadWebTorrent()
  const { default: Piece } = await import('torrent-piece')
  const BLOCK = Piece.BLOCK_LENGTH
  const piece = new Piece(9 * BLOCK + 1)

  for (let i = 0; i < 5; i++) t.equal(piece.reserve(), i)
  piece.cancel(1)
  piece.cancel(4)
  t.deepEqual(piece.getLongestRow(), { first: 4, count: 6 })

  piece.maxRow = 2
  t.equal(piece.reserveRemaining(), 4)
  t.equal(piece.chunkLengthRemaining(4), 2 * BLOCK)
  piece.maxRow = null
  t.equal(piece.reserveRemaining(), 6)
  t.equal(piece.chunkLengthRemaining(6), 3 * BLOCK + 1, 'the last block is shorter')
  t.equal(piece.reserveRemaining(), 1)
  t.equal(piece.chunkLengthRemaining(1), BLOCK)
  t.equal(piece.reserveRemaining(), -1)
  t.equal(piece.reserve(), -1)

  piece.cancelRemaining(6)
  t.deepEqual(piece.getLongestRow(), { first: 6, count: 4 })
  piece.set(0, new Uint8Array(4 * BLOCK))
  piece.set(4, new Uint8Array(2 * BLOCK))
  t.equal(piece.reserveRemaining(), 6)
  t.ok(piece.set(6, new Uint8Array(3 * BLOCK + 1)), 'complete')
  t.equal(piece.flush().length, piece.length)

  t.equal(new Piece(100 * BLOCK).reserveRemaining(), 0)
  const large = new Piece(100 * BLOCK)
  large.reserveRemaining()
  t.equal(large.chunkLengthRemaining(0), MB, 'at most 1 MB')
})

// Returns a torrent with one piece that has a single block, and a function that creates peers
async function createSmallTorrent () {
  const { default: Wire } = await import('bittorrent-protocol')
  const { default: Piece } = await import('torrent-piece')
  const torrent = await createTorrent({
    destroyed: false,
    ready: true,
    bitfield: { get: () => false },
    pieces: [new Piece(16384)],
    _reservations: [],
    _debug: () => {},
    _update: () => {}
  })
  const createWire = (speed, type = 'tcpOutgoing') => {
    const wire = new Wire(type)
    wire.peerChoking = false
    wire.downloaded = speed
    wire.downloadSpeed = () => speed
    return wire
  }
  return { torrent, createWire }
}

test('requests: a fast peer takes the block of a slow one, which stops', async t => {
  const { torrent, createWire } = await createSmallTorrent()
  const [slow, medium, fast] = [1024, 1536, MB].map(speed => createWire(speed))
  t.ok(torrent._request(slow, 0, false))
  t.ok(Number.isInteger(slow.requests[0].order), 'requests are numbered')
  t.notOk(torrent._request(medium, 0, true), 'not much faster')
  t.notOk(torrent._request(createWire(MB, 'webSeed'), 0, true), 'not for web seeds')

  t.ok(torrent._request(fast, 0, true))
  t.deepEqual([slow, fast].map(wire => wire.requests.length), [0, 1])
  t.equal(torrent.pieces[0].reserve(), -1, 'the block is reserved once')
  t.notOk(torrent._request(slow, 0, true), 'the slow peer does not get it back')
})

test('requests: web seeds leave a few blocks to peers, if there are any', async t => {
  const { torrent, createWire } = await createSmallTorrent()
  const webSeed = createWire(MB, 'webSeed')
  const peer = createWire(MB)
  peer.peerPieces.set(0)
  webSeed.requests.push({})
  webSeed.request = () => {}

  torrent.wires = [webSeed, peer]
  t.notOk(torrent._request(webSeed, 0, false))
  torrent.pieces[0].maxRow = 1
  t.ok(torrent._request(webSeed, 0, false), 'the player waits for it')

  torrent.pieces[0].cancelRemaining(0)
  torrent.pieces[0].maxRow = null
  peer.peerChoking = true
  t.ok(torrent._request(webSeed, 0, false), 'no peer can send it')
})

test('requests: new peers get some time', async t => {
  const { torrent, createWire } = await createSmallTorrent()
  const [newPeer, fast] = [0, MB].map(speed => createWire(speed))
  t.ok(torrent._request(newPeer, 0, false))
  t.notOk(torrent._request(fast, 0, true))
  newPeer.requests[0].sentAt -= 2000
  t.ok(torrent._request(fast, 0, true))
})

test('requests: peers only get what the player needs first', async t => {
  const torrent = await createTorrent({
    focus: { from: 1, to: 2 },
    bitfield: { get: piece => piece === 1 },
    _debug: () => {}
  })
  let requests = []
  torrent._request = (wire, piece) => {
    requests.push(piece)
    return requests.length < 3
  }
  const wire = { peerChoking: false, peerPieces: { get: () => true } }
  torrent._updateWire(wire)
  t.deepEqual(requests, [2, 2, 2])

  requests = []
  torrent._updateWire({ ...wire, peerChoking: true })
  t.deepEqual(requests, [])
})
