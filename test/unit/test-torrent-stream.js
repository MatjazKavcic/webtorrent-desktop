const EventEmitter = require('events')
const http = require('http')
const test = require('tape')

const createTorrentServer = require('../../src/renderer/lib/torrent-server')
const {
  createFileStream,
  getFastStartRanges,
  prioritizeFastStart
} = require('../../src/renderer/lib/torrent-stream')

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

test('fast start: start of each video, and the end of formats that need it', t => {
  const file = (name, length, offset = 0) => ({
    name,
    length,
    offset,
    _startPiece: Math.floor(offset / MB),
    _endPiece: Math.floor((offset + length - 1) / MB)
  })
  t.deepEqual(getFastStartRanges(file('a.mp4', 100 * MB), MB), [[0, 3], [99, 99]])
  t.deepEqual(getFastStartRanges(file('a.MKV', 100 * MB, 10.5 * MB), MB), [[10, 14]])
  t.deepEqual(getFastStartRanges(file('a.mp4', MB), MB), [[0, 0]])
  t.deepEqual(getFastStartRanges(file('a.txt', 100 * MB), MB), [])
  t.deepEqual(getFastStartRanges(file('a.mp4', 0), MB), [])
  t.end()
})

test('fast start: replaces the earlier ranges', t => {
  const torrent = createTorrent([])
  prioritizeFastStart(torrent, torrent.files)
  prioritizeFastStart(torrent, torrent.files)
  t.deepEqual(torrent.selections, [[0, 9, 0]])
  prioritizeFastStart(torrent, [])
  t.deepEqual(torrent.selections, [])
  t.end()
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
