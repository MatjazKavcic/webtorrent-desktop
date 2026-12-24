const test = require('tape')

const {
  getDownloadRanges,
  getFastStartRanges,
  setDownloadOrder
} = require('../../src/renderer/lib/download-order')
const { loadWebTorrent } = require('../../src/renderer/lib/webtorrent-patches')

const MB = 1024 * 1024

const file = (name, length, offset = 0) => ({
  name,
  length,
  offset,
  done: false,
  _startPiece: Math.floor(offset / MB),
  _endPiece: Math.floor((offset + length - 1) / MB)
})

test('download order: start of each video, and the end of formats that need it', t => {
  t.deepEqual(getFastStartRanges(file('a.mp4', 100 * MB), MB), [[0, 3], [99, 99]])
  t.deepEqual(getFastStartRanges(file('a.MKV', 100 * MB, 10.5 * MB), MB), [[10, 14]])
  t.deepEqual(getFastStartRanges(file('a.mp4', MB), MB), [[0, 0]])
  t.deepEqual(getFastStartRanges(file('a.txt', 100 * MB), MB), [])
  t.deepEqual(getFastStartRanges(file('a.mp4', 0), MB), [])
  t.end()
})

// A season with 1 MB pieces. The files share pieces 100 and 201.
const INFO = file('info.nfo', 0.5 * MB)
const EPISODE_1 = file('1.mkv', 100 * MB, 0.5 * MB)
const SAMPLES = file('samples.zip', 101 * MB, 100.5 * MB)
const EPISODE_2 = file('2.mkv', 100 * MB, 201.5 * MB)
const EPISODE_3 = file('3.mkv', 100 * MB, 301.5 * MB)
const FILES = [INFO, EPISODE_1, SAMPLES, EPISODE_2, EPISODE_3]

test('download order: videos first, other files last', t => {
  t.deepEqual(getDownloadRanges(FILES, null, MB), [
    [0, 4], [201, 205], [301, 305], // Start of each video
    [0, 100], [201, 401], // Videos
    [0, 0], [100, 201]
  ])
  const songs = [file('1.mp3', 5 * MB), file('cover.jpg', 5 * MB, 5 * MB), file('2.mp3', 5 * MB, 10 * MB)]
  t.deepEqual(getDownloadRanges(songs, null, MB), [[0, 14]], 'listed order without videos')
  t.deepEqual(getDownloadRanges([], null, MB), [])
  t.deepEqual(getDownloadRanges(FILES.map(file => ({ ...file, done: true })), null, MB), [], 'complete')
  t.end()
})

test('download order: only the file that is being watched', t => {
  t.deepEqual(getDownloadRanges(FILES, EPISODE_2, MB), [[201, 301]])
  t.deepEqual(getDownloadRanges([EPISODE_1], EPISODE_2, MB), [], 'not selected')
  const done = { ...EPISODE_2, done: true }
  t.deepEqual(getDownloadRanges([EPISODE_1, done, EPISODE_3], done, MB),
    getDownloadRanges([EPISODE_1, EPISODE_3], null, MB), 'the others when it is complete')
  t.end()
})

test('download order: replaces the earlier order, but not what the player needs', async t => {
  await loadWebTorrent()
  const { default: Torrent } = await import('webtorrent/lib/torrent.js')
  const { Selections } = await import('webtorrent/lib/selections.js')
  const torrent = Object.assign(Object.create(Torrent.prototype), {
    pieceLength: MB,
    pieces: { length: 402 },
    _selections: new Selections(),
    _debug: () => {},
    _updateSelections: () => {}
  })
  const getSelections = () => [...torrent._selections].map(({ from, to, priority }) => [from, to, priority])

  setDownloadOrder(torrent, FILES)
  setDownloadOrder(torrent, FILES)
  t.deepEqual(getSelections(), getDownloadRanges(FILES, null, MB).map(range => [...range, 0]))

  torrent._select(201, 301, 1, null, true) // By the player
  setDownloadOrder(torrent, FILES, EPISODE_2)
  t.deepEqual(getSelections(), [[201, 301, 1], [201, 301, 0]])
  setDownloadOrder(torrent, [], EPISODE_2)
  t.deepEqual(getSelections(), [[201, 301, 1]])
})
