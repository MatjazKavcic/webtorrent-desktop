/**
 * Reads files from torrents that are still downloading, and decides which pieces to
 * download first so that videos start quickly and don't stall.
 */
module.exports = {
  createFileStream,
  getFastStartRanges,
  prioritizeFastStart
}

const path = require('path')
const { Readable } = require('stream')

const mediaExtensions = require('./media-extensions')

const MB = 1024 * 1024

// How much of the start of each video to download before anything else
const FAST_START_BYTES = 4 * MB

// How far ahead of the playback position pieces are urgent. Slow peers lose their
// requests for urgent pieces to faster peers.
const URGENT_BYTES = 16 * MB

// Pieces can be large (16 MB or more), so pass them on in smaller chunks
const CHUNK_BYTES = 256 * 1024

// Peers send pieces in blocks of this size
const BLOCK_BYTES = 16 * 1024

// While the player waits for a piece, get that and this much after it as soon as possible
const RUSH_BYTES = 3 * MB

// While the player waits for a piece, check this often if another peer can send it sooner
const RUSH_INTERVAL = 200 // ms

// These formats often store their index at the end of the file. A video can't start to
// play without it.
const INDEX_AT_END_EXTENSIONS = ['.m4v', '.mov', '.mp4']

// Selections made by prioritizeFastStart, for each torrent
const fastStartRanges = new WeakMap()

/**
 * Create a stream of (part of) a file. Pieces that are missing are downloaded first.
 *
 * @param {File} file WebTorrent file
 * @param {Object} opts
 * @param {number} opts.start first byte
 * @param {number} opts.end last byte (inclusive)
 * @param {boolean=} opts.background true for posters and previews. These only request
 *   the pieces they need right now, so that they don't slow down the video being watched.
 */
function createFileStream (file, { start, end, background = false }) {
  const abortController = new AbortController()
  const stream = Readable.from(
    readFile(file, start, end, background, abortController.signal),
    // Read from disk only when the player needs more data
    { objectMode: false, highWaterMark: CHUNK_BYTES }
  )
  // Destroying the stream waits for the generator to finish, and a generator can't be
  // stopped while it waits for a piece. So end that wait first.
  const destroy = stream._destroy
  stream._destroy = function (err, cb) {
    abortController.abort()
    destroy.call(this, err, cb)
  }
  return stream
}

async function * readFile (file, start, end, background, signal) {
  const torrent = file._torrent
  if (!torrent || torrent.destroyed) return

  const { pieceLength } = torrent
  const firstByte = file.offset + start
  const lastByte = file.offset + end
  const firstPiece = Math.floor(firstByte / pieceLength)
  const lastPiece = Math.floor(lastByte / pieceLength)
  const numAhead = Math.ceil(URGENT_BYTES / pieceLength)
  const numRush = Math.floor(RUSH_BYTES / pieceLength)

  let urgentEnd = firstPiece - 1 // Last piece that was checked for urgency
  const markUrgent = piece => {
    const from = Math.max(piece, urgentEnd + 1)
    const to = Math.min(piece + numAhead, lastPiece)
    urgentEnd = Math.max(urgentEnd, to)
    // This is expensive, so only do it if there is something to download
    for (let i = from; i <= to; i++) {
      if (!torrent.bitfield.get(i)) return torrent.critical(i, to)
    }
  }

  let selection = null
  const select = (from, to) => {
    deselect()
    selection = [from, to]
    torrent._select(from, to, 1, null, true)
  }
  const deselect = () => {
    if (selection && !torrent.destroyed) torrent._deselect(...selection, true)
    selection = null
  }

  try {
    if (!background) {
      if (!torrent.bitfield.get(firstPiece)) {
        cancelOtherRequests(torrent, firstPiece, firstPiece + numAhead)
      }
      select(firstPiece, lastPiece)
    }

    for (let piece = firstPiece; piece <= lastPiece; piece++) {
      if (signal.aborted || torrent.destroyed) return

      const isMissing = !torrent.bitfield.get(piece)
      if (background && isMissing) select(piece, piece)
      if (!background) markUrgent(piece)
      if (isMissing) {
        const stopRushing = background ? null : rushPieces(torrent, piece, Math.min(piece + numRush, lastPiece))
        const isThere = await waitForPiece(torrent, piece, signal)
        stopRushing?.()
        if (!isThere) return
      }

      const pieceStart = piece * pieceLength
      const from = Math.max(firstByte - pieceStart, 0)
      const to = Math.min(lastByte - pieceStart + 1, pieceLength)
      const data = await getFromStore(torrent, piece, from, to - from)
      for (let i = 0; i < data.length; i += CHUNK_BYTES) {
        yield data.subarray(i, i + CHUNK_BYTES)
      }
    }
  } finally {
    deselect()
  }
}

// Peers send what they were asked for in order, which can take seconds. So when the viewer
// jumps to another position, cancel everything that isn't needed there. Otherwise, all peers
// would first finish the previous part of the video.
function cancelOtherRequests (torrent, firstPiece, lastPiece) {
  for (const wire of torrent.wires) {
    if (wire.type === 'webSeed') continue // Can't cancel its requests
    // Copy the list, since `cancel` removes requests from it
    for (const { piece, offset, length } of [...wire.requests]) {
      if (piece < firstPiece || piece > lastPiece) wire.cancel(piece, offset, length)
    }
  }
}

// Gets a piece that the player is waiting for, and those right after it, as soon as possible.
// WebTorrent asks every peer for some blocks, so the slowest peer decides when a piece is
// complete. Instead, ask the peers that can send each block first, and take blocks away from
// peers that are too slow. Returns a function that stops this.
function rushPieces (torrent, firstPiece, lastPiece) {
  const rush = () => {
    if (torrent.destroyed) return
    for (let piece = firstPiece; piece <= lastPiece; piece++) {
      if (!torrent.bitfield.get(piece)) requestFromFastest(torrent, piece)
    }
  }
  rush()
  const interval = setInterval(rush, RUSH_INTERVAL)
  return () => clearInterval(interval)
}

function requestFromFastest (torrent, piece) {
  const wires = torrent.wires.filter(wire =>
    wire.type !== 'webSeed' && !wire.destroyed && !wire.peerChoking && wire.peerPieces.get(piece))
  if (wires.length < 2) return

  cancelSlowRequests(wires, piece)
  while (wires.length > 0) {
    const wire = getSoonest(wires)
    // Fails if this peer has enough to do, or if all blocks have been requested
    if (!torrent._request(wire, piece, false)) wires.splice(wires.indexOf(wire), 1)
  }
}

function cancelSlowRequests (wires, piece) {
  const soonest = getSecondsUntilSent(getSoonest(wires))
  for (const wire of wires) {
    wire.requests
      .filter((request, i) =>
        request.piece === piece && getSecondsUntilSent(wire, i + 1) > 2 * soonest + 0.2)
      .forEach(({ offset, length }) => wire.cancel(piece, offset, length))
  }
}

function getSoonest (wires) {
  return wires.reduce((a, b) => getSecondsUntilSent(b) < getSecondsUntilSent(a) ? b : a)
}

// How long a peer needs to send a number of blocks, by default those it was asked for and
// one more
function getSecondsUntilSent (wire, numBlocks = wire.requests.length + 1) {
  return numBlocks * BLOCK_BYTES / Math.max(wire.downloadSpeed(), 1)
}

// Returns a promise for true when the piece is there, or false if it's never coming
function waitForPiece (torrent, piece, signal) {
  return new Promise(resolve => {
    const onVerified = index => { if (index === piece) done(true) }
    const onStop = () => done(false)
    const done = result => {
      torrent.removeListener('verified', onVerified)
      torrent.removeListener('close', onStop)
      signal.removeEventListener('abort', onStop)
      resolve(result)
    }
    torrent.on('verified', onVerified)
    torrent.on('close', onStop)
    signal.addEventListener('abort', onStop)
  })
}

function getFromStore (torrent, piece, offset, length) {
  return new Promise((resolve, reject) => {
    torrent.store.get(piece, { offset, length }, (err, data) => {
      if (err) reject(err)
      else resolve(data)
    })
  })
}

/**
 * Download the start of the given files first, and the end if a video may need it to
 * start. Replaces what an earlier call prioritized. Call this before selecting the
 * files themselves: WebTorrent downloads selections in the order they were made.
 */
function prioritizeFastStart (torrent, files) {
  const previous = fastStartRanges.get(torrent) || []
  previous.forEach(([from, to]) => torrent._deselect(from, to, true))

  const ranges = files.flatMap(file => getFastStartRanges(file, torrent.pieceLength))
  ranges.forEach(([from, to]) => torrent._select(from, to, 0, null, true))
  fastStartRanges.set(torrent, ranges)
}

// Returns a list of [first piece, last piece]
function getFastStartRanges (file, pieceLength) {
  const extension = path.extname(file.name).toLowerCase()
  if (file.length === 0 || !mediaExtensions.video.includes(extension)) return []

  const firstPiece = file._startPiece
  const lastPiece = file._endPiece
  const headBytes = Math.min(FAST_START_BYTES, file.length)
  const headEnd = Math.floor((file.offset + headBytes - 1) / pieceLength)

  const ranges = [[firstPiece, headEnd]]
  if (INDEX_AT_END_EXTENSIONS.includes(extension) && lastPiece > headEnd) {
    ranges.push([lastPiece, lastPiece])
  }
  return ranges
}
