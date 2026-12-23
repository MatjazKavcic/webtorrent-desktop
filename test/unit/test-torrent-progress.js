const EventEmitter = require('events')
const test = require('tape')

const TorrentProgress = require('../../src/renderer/lib/torrent-progress')

function createTorrent (key) {
  const present = new Set()
  const torrent = Object.assign(new EventEmitter(), {
    key,
    ready: true,
    progress: 0,
    downloaded: 0,
    downloadSpeed: 0,
    uploadSpeed: 0,
    numPeers: 0,
    length: 100,
    numReads: 0,
    bitfield: { get: i => { torrent.numReads++; return present.has(i) } },
    files: [{ _startPiece: 0, _endPiece: 1 }, { _startPiece: 1, _endPiece: 3 }],
    receive: piece => {
      present.add(piece)
      torrent.progress += 0.25
      torrent.emit('verified', piece)
    }
  })
  return torrent
}

test('progress: only reports torrents that changed', t => {
  const a = createTorrent('a')
  const b = createTorrent('b')
  const client = { torrents: [a, b], progress: 0 }
  const progress = new TorrentProgress()

  t.deepEqual(progress.getChanges(client).torrents.map(p => p.torrentKey), ['a', 'b'])
  t.equal(progress.getChanges(client), null, 'nothing changed')

  a.receive(1)
  b.numReads = 0
  const { torrents } = progress.getChanges(client)
  t.equal(torrents.length, 1)
  t.deepEqual(torrents[0].files.map(f => f.numPiecesPresent), [1, 1], 'both files share piece 1')
  t.equal(b.numReads, 0, 'pieces of the other torrent not counted again')

  b.downloadSpeed = 5
  a.numReads = 0
  t.deepEqual(progress.getChanges(client).torrents.map(p => p.torrentKey), ['b'])
  t.equal(b.numReads, 0, 'no new pieces, so not counted again')
  t.end()
})

test('progress: reports when the last torrent is removed', t => {
  const client = { torrents: [createTorrent('a')], progress: 0 }
  const progress = new TorrentProgress()
  progress.getChanges(client)
  client.torrents = []
  t.deepEqual(progress.getChanges(client), { torrents: [], progress: 0, hasActiveTorrents: false })
  t.equal(progress.getChanges(client), null)
  t.end()
})
