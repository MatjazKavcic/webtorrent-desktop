const EventEmitter = require('events')
const http = require('http')
const test = require('tape')

const createTorrentServer = require('../../src/renderer/lib/torrent-server')
const { createFileStream } = require('../../src/renderer/lib/torrent-stream')

const MB = 1024 * 1024
const PIECE_LENGTH = 1000
const DATA = Buffer.from(Array.from({ length: 10000 }, (_, i) => i % 251))

// A stand-in for a torrent with 10 pieces and one file that starts at byte 500
function createTorrent (pieces) {
  const present = new Set(pieces)
  const torrent = Object.assign(new EventEmitter(), {
    pieceLength: PIECE_LENGTH,
    destroyed: false,
    bitfield: { get: i => present.has(i) },
    selections: [],
    wires: [],
    pieces: Array.from({ length: 10 }, () => ({ getLongestRow: () => ({ first: 0, count: 4 }) })),
    urgent: null,
    critical: (from, to) => { torrent.urgent = [from, to] },
    _select: (from, to, priority) => torrent.selections.push([from, to, priority]),
    _deselect: (from, to) => {
      const i = torrent.selections.findIndex(s => s[0] === from && s[1] === to)
      if (i >= 0) torrent.selections.splice(i, 1)
    },
    store: {
      get: (piece, { offset, length }, cb) => {
        const start = piece * PIECE_LENGTH + offset
        process.nextTick(cb, null, DATA.subarray(start, start + length))
      }
    },
    receive: piece => {
      present.add(piece)
      torrent.emit('verified', piece)
    }
  })
  torrent.files = [{
    _torrent: torrent, name: 'a (1).mp4', type: 'video/mp4', offset: 500, length: 9000, _startPiece: 0, _endPiece: 9
  }]
  return torrent
}

const ALL = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9]
const tick = () => new Promise(resolve => setTimeout(resolve, 20))

async function read (stream) {
  const chunks = []
  for await (const chunk of stream) chunks.push(chunk)
  return Buffer.concat(chunks)
}

test('stream: returns exactly the requested bytes', async t => {
  for (const [start, end] of [[0, 8999], [0, 0], [499, 500], [1234, 5678], [8999, 8999]]) {
    const torrent = createTorrent(ALL)
    const data = await read(createFileStream(torrent.files[0], { start, end }))
    t.ok(data.equals(DATA.subarray(500 + start, 500 + end + 1)), `${start}-${end}`)
    t.equal(torrent.selections.length, 0, 'selection removed')
  }
})

test('stream: waits for missing pieces, which are prioritized', async t => {
  const torrent = createTorrent([0])
  const promise = read(createFileStream(torrent.files[0], { start: 0, end: 2499 }))
  await tick()
  t.deepEqual(torrent.selections, [[0, 2, 1]])
  t.deepEqual(torrent.urgent, [1, 2])
  torrent.receive(2)
  torrent.receive(1)
  t.ok((await promise).equals(DATA.subarray(500, 3000)))
  t.equal(torrent.listenerCount('verified'), 0)
})

test('stream: does not update priorities for pieces that are there', async t => {
  const torrent = createTorrent(ALL)
  await read(createFileStream(torrent.files[0], { start: 0, end: 8999 }))
  t.equal(torrent.urgent, null)
})

test('stream: a background stream requests one piece at a time', async t => {
  const torrent = createTorrent([0])
  const promise = read(createFileStream(torrent.files[0], { start: 0, end: 2499, background: true }))
  await tick()
  t.deepEqual(torrent.selections, [[1, 1, 1]])
  t.equal(torrent.urgent, null)
  torrent.receive(1)
  await tick()
  t.deepEqual(torrent.selections, [[2, 2, 1]])
  torrent.receive(2)
  await promise
  t.equal(torrent.selections.length, 0)
})

test('stream: stops waiting when it is closed, or the torrent is', async t => {
  const torrent = createTorrent([])
  const stream = createFileStream(torrent.files[0], { start: 0, end: 100 })
  stream.resume()
  await tick()
  t.equal(torrent.selections.length, 1)
  stream.destroy()
  await tick()
  t.equal(torrent.selections.length, 0)
  t.equal(torrent.listenerCount('verified'), 0)

  const promise = read(createFileStream(torrent.files[0], { start: 0, end: 100 }))
  await tick()
  torrent.destroyed = true
  torrent.emit('close')
  t.equal((await promise).length, 0)
})

test('server: ranges, errors and shutdown', async t => {
  const torrent = createTorrent(ALL)
  const server = createTorrentServer(torrent)
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()

  const get = (path, headers = {}, method = 'GET') => new Promise((resolve, reject) => {
    http.request({ port, host: '127.0.0.1', path, headers, method, agent: false }, async res => {
      resolve({ status: res.statusCode, headers: res.headers, body: await read(res) })
    }).on('error', reject).end()
  })
  const file = DATA.subarray(500, 9500)

  let res = await get('/0/a.mp4')
  t.equal(res.status, 200)
  t.ok(res.body.equals(file))
  t.equal(res.headers['content-disposition'], "inline; filename*=UTF-8''a%20%281%29.mp4")

  res = await get('/0/a.mp4', { Range: 'bytes=100-199' })
  t.equal(res.status, 206)
  t.equal(res.headers['content-range'], 'bytes 100-199/9000')
  t.ok(res.body.equals(file.subarray(100, 200)))

  res = await get('/0/a.mp4', { Range: 'bytes=-10' })
  t.ok(res.body.equals(file.subarray(-10)))
  res = await get('/0/a.mp4', { Range: 'bytes=8990-99999' })
  t.equal(res.headers['content-range'], 'bytes 8990-8999/9000')

  res = await get('/0/a.mp4', { Range: 'bytes=9000-' })
  t.equal(res.status, 416)
  t.equal(res.headers['content-range'], 'bytes */9000')

  res = await get('/0/a.mp4', {}, 'HEAD')
  t.equal(res.headers['content-length'], '9000')
  t.equal(res.body.length, 0)

  t.equal((await get('/1/a.mp4')).status, 404)
  t.equal((await get('/')).status, 404)
  t.equal((await get('/length')).status, 404)
  t.equal((await get('/0/a.mp4', {}, 'POST')).status, 405)

  torrent.emit('close')
  t.notOk(server.listening, 'closes together with the torrent')
})

// A stand-in for a peer that was asked for one block of each of these pieces
function createWire (pieces, bytesPerSecond, type = 'tcpOutgoing') {
  const wire = {
    type,
    requests: pieces.map(piece => ({ piece, offset: 0, length: 16384 })),
    peerPieces: { get: () => true },
    downloadSpeed: () => bytesPerSecond,
    cancel: piece => { wire.requests = wire.requests.filter(request => request.piece !== piece) }
  }
  return wire
}
const getPieces = wire => wire.requests.map(request => request.piece)

test('stream: peers stop sending the previous part when jumping', async t => {
  const torrent = createTorrent([0])
  torrent._request = () => false
  torrent.wires = [createWire([0, 1, 6], 1e6), createWire([2, 7], 1e6), createWire([1], 1e6, 'webSeed')]

  const start = 6 * PIECE_LENGTH - 500
  const preview = createFileStream(torrent.files[0], { start, end: 8999, background: true })
  preview.resume()
  await tick()
  t.deepEqual(torrent.wires.map(getPieces), [[0, 1, 6], [2, 7], [1]], 'not for previews')
  preview.destroy()

  const stream = createFileStream(torrent.files[0], { start, end: 8999 })
  stream.resume()
  await tick()
  t.deepEqual(torrent.wires.map(getPieces), [[6], [7], []])
  stream.destroy()
  await tick()

  // Two parts at once, until the player stops reading the first one
  torrent.pieceLength = 16 * MB // So that only one more piece is needed in advance
  torrent.files[0].offset = 0
  torrent.files[0].length = 160 * MB
  const read = piece => {
    const stream = createFileStream(torrent.files[0], { start: piece * 16 * MB, end: 160 * MB - 1 })
    stream.resume()
    return stream
  }
  torrent.wires = [createWire([1, 2, 3, 7, 8, 9], 1e6)]
  const first = read(2)
  await tick()
  t.deepEqual(torrent.wires.map(getPieces), [[2, 3]])
  torrent.wires = [createWire([1, 2, 3, 7, 8, 9], 1e6)]
  const second = read(7)
  await tick()
  t.deepEqual(torrent.wires.map(getPieces), [[2, 3, 7, 8]])
  first.destroy()
  await tick()
  t.deepEqual(torrent.wires.map(getPieces), [[7, 8]])
  second.destroy()
})

test('stream: asks the fastest peers for the piece that the player needs', async t => {
  const torrent = createTorrent([])
  const [slow, fast, medium] = torrent.wires = [
    createWire([5], 1e3), createWire([], 1e6), createWire([], 6e5)
  ]
  let numBlocks = 3 // Of piece 5
  const cancel = slow.cancel
  slow.cancel = piece => {
    cancel(piece)
    if (piece === 5) numBlocks++
  }
  torrent._request = (wire, piece) => {
    if (piece !== 5 || numBlocks === 0) return false
    numBlocks--
    wire.requests.push({ piece, offset: 0, length: 16384 })
    return true
  }

  const stream = createFileStream(torrent.files[0], { start: 5 * PIECE_LENGTH - 500, end: 8999 })
  stream.resume()
  await tick()
  t.deepEqual([slow, medium, fast].map(wire => wire.requests.length), [0, 1, 3])
  stream.destroy()
})

test('stream: keeps slow requests if no other peer can take them', async t => {
  const torrent = createTorrent([])
  const slow = createWire([5], 1e3)
  const busy = createWire([6, 7, 8], 1e4) // As many as WebTorrent requests at this speed
  torrent.wires = [slow, busy]
  torrent._request = () => false // All blocks have been requested
  slow.cancel = () => t.fail('nothing to gain')

  const stream = createFileStream(torrent.files[0], { start: 5 * PIECE_LENGTH - 500, end: 8999 })
  stream.resume()
  await tick()
  t.deepEqual([getPieces(slow), getPieces(busy)], [[5], [6, 7, 8]])
  stream.destroy()

  const stalled = createWire([6, 7], 0)
  torrent.wires = [createWire([5, 5, 5, 5, 5, 5, 5], 0), stalled]
  torrent.wires[0].cancel = slow.cancel
  const stream2 = createFileStream(torrent.files[0], { start: 5 * PIECE_LENGTH - 500, end: 8999 })
  stream2.resume()
  await tick()
  t.deepEqual(getPieces(stalled), [6, 7], 'nor if they all stalled')
  stream2.destroy()
})

test('stream: peers switch when the player gets to the first missing piece', async t => {
  const torrent = createTorrent([6])
  torrent._request = () => false
  const useless = createWire([0], 1e6)
  useless.peerPieces.get = piece => piece < 5
  torrent.wires = [createWire([0, 1, 8], 1e6), useless]

  const start = 6 * PIECE_LENGTH - 500
  const stream = createFileStream(torrent.files[0], { start, end: 8999 })
  stream.resume()
  await tick()
  await tick()
  t.deepEqual(torrent.wires.map(getPieces), [[8], [0]], 'except those that have nothing it needs')
  stream.destroy()
})

test('stream: web seeds get as much of a piece as they can send in the same time', async t => {
  // Returns the number of blocks of piece 5 that each web seed is asked for
  const getRows = async (count, peerSpeeds, webSpeeds) => {
    const torrent = createTorrent([])
    let numFree = count
    torrent.pieces[5].getLongestRow = () => ({ first: 0, count: numFree })
    const webSeeds = webSpeeds.map(speed => createWire([], speed, 'webSeed'))
    torrent.wires = [...peerSpeeds.map(speed => createWire([], speed)), ...webSeeds]
    const rows = webSpeeds.map(() => 0)
    torrent._request = (wire, piece) => {
      if (piece !== 5 || numFree === 0) return false
      const isWebSeed = wire.type === 'webSeed'
      const numBlocks = isWebSeed ? Math.min(torrent.pieces[5].maxRow, numFree) : 1
      numFree -= numBlocks
      if (isWebSeed) rows[webSeeds.indexOf(wire)] += numBlocks
      wire.requests.push({ piece, offset: 0, length: 16384 })
      return true
    }
    const stream = createFileStream(torrent.files[0], { start: 5 * PIECE_LENGTH - 500, end: 8999 })
    stream.resume()
    await tick()
    stream.destroy()
    t.notOk(torrent.pieces[5].maxRow)
    return rows
  }
  t.deepEqual(await getRows(80, [1e6], [3e6]), [60])
  t.deepEqual(await getRows(32, [1e4], [3e6]), [32], 'everything if only a few blocks are left')
  t.deepEqual(await getRows(32, [1e6, 1e6], [1e6]), [0], 'nothing if it is only a few blocks')
  t.deepEqual(await getRows(32, [], [1e6, 3e6]), [0, 32], 'only the fastest one for a small piece')
  t.deepEqual(await getRows(256, [], [1e6, 3e6]), [64, 192], 'several for a large one')
  t.deepEqual(await getRows(5, [], [0]), [5], 'the last blocks, if there are no peers')
})

test('stream: only the first missing piece comes before anything else', async t => {
  const torrent = createTorrent([])
  torrent.pieceLength = 2 * MB
  Object.assign(torrent.files[0], { offset: 0, length: 20 * MB })
  torrent.store.get = (piece, { length }, cb) => process.nextTick(cb, null, Buffer.alloc(length))

  const preview = createFileStream(torrent.files[0], { start: 0, end: 20 * MB - 1, background: true })
  preview.resume()
  await tick()
  t.notOk(torrent.focus, 'not for previews')
  preview.destroy()

  const stream = createFileStream(torrent.files[0], { start: 0, end: 20 * MB - 1 })
  stream.resume()
  await tick()
  t.deepEqual(torrent.focus, { from: 0, to: 1 })
  torrent.receive(0)
  await tick()
  t.equal(torrent.focus, null, 'the first piece is there')
  stream.destroy()

  const stream2 = createFileStream(torrent.files[0], { start: 10 * MB, end: 20 * MB - 1 })
  stream2.resume()
  await tick()
  t.deepEqual(torrent.focus, { from: 5, to: 6 })
  stream2.destroy()
  await tick()
  t.equal(torrent.focus, null, 'the player does not need it anymore')
})

test('stream: posters of other videos wait for the player', async t => {
  const torrent = createTorrent([])
  const [file] = torrent.files
  const other = { ...file, name: 'b.mp4' }
  const read = (file, background) => {
    const stream = createFileStream(file, { start: 0, end: 8999, background })
    stream.resume()
    return stream
  }
  const poster = read(other, true)
  await tick()
  t.deepEqual(torrent.selections, [[0, 0, 1]], 'nothing is playing')
  poster.destroy()
  await tick()

  const streams = [read(file, false), read(other, true), read(file, true)]
  await tick()
  t.deepEqual(torrent.selections, [[0, 9, 1], [0, 0, 0], [0, 0, 1]])
  streams.forEach(stream => stream.destroy())
})
