/**
 * Reads files from torrents that are still downloading, and gets the pieces that the
 * player needs first so that videos don't stall.
 */
module.exports = {
  createFileStream
}

const { Readable } = require('stream')

const { cancelOtherRequests, rushPieces } = require('./torrent-rush')

const MB = 1024 * 1024

// How far ahead of the playback position pieces are urgent. Slow peers lose their
// requests for urgent pieces to faster peers.
const URGENT_BYTES = 16 * MB

// Pieces can be large (16 MB or more), so pass them on in smaller chunks
const CHUNK_BYTES = 256 * 1024

// While the player waits for a piece, get that and this much after it as soon as possible
const RUSH_BYTES = 3 * MB

// The pieces that the player needs now, for each torrent: a set of { file, from, to }. It can read
// several parts of a video at once.
const playerRanges = new WeakMap()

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

  const playerRange = { file, from: firstPiece, to: Math.min(firstPiece + numAhead, lastPiece) }
  let hasSwitched = false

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
  const select = (from, to, priority = 1) => {
    deselect()
    selection = [from, to]
    torrent._select(from, to, priority, null, true)
  }
  const deselect = () => {
    if (selection && !torrent.destroyed) torrent._deselect(...selection, true)
    selection = null
  }

  try {
    if (!background) {
      if (!playerRanges.has(torrent)) playerRanges.set(torrent, new Set())
      playerRanges.get(torrent).add(playerRange)
      select(firstPiece, lastPiece)
    }

    for (let piece = firstPiece; piece <= lastPiece; piece++) {
      if (signal.aborted || torrent.destroyed) return

      playerRange.from = piece
      playerRange.to = Math.min(piece + numAhead, lastPiece)
      const isMissing = !torrent.bitfield.get(piece)
      if (background && isMissing) {
        // The poster of another video can wait while the user is watching this one
        const isOtherPlaying = [...playerRanges.get(torrent) || []].some(range => range.file !== file)
        select(piece, piece, isOtherPlaying ? 0 : 1)
      }
      if (!background) markUrgent(piece)
      if (isMissing) {
        const focus = { from: piece, to: Math.min(piece + numRush, lastPiece) }
        // Only at the first missing piece. After that, peers know what the player needs.
        if (!background && !hasSwitched) {
          switchToPlayerRanges(torrent)
          torrent.focus = focus // See webtorrent-patches.js
          hasSwitched = true
        }
        const stopRushing = background ? null : rushPieces(torrent, focus.from, focus.to)
        const isThere = await waitForPiece(torrent, piece, signal)
        stopRushing?.()
        if (torrent.focus === focus) torrent.focus = null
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
    // The player can ask for the new position before it stops reading the previous one
    if (playerRanges.get(torrent)?.delete(playerRange)) switchToPlayerRanges(torrent)
  }
}

// If the player has to wait for a piece, only download what it needs
function switchToPlayerRanges (torrent) {
  if (torrent.destroyed) return
  const ranges = [...playerRanges.get(torrent)]
  if (ranges.some(({ from }) => !torrent.bitfield.get(from))) cancelOtherRequests(torrent, ranges)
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
