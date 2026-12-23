/**
 * Decides in which order the files of a torrent are downloaded.
 */
module.exports = {
  getDownloadRanges,
  getFastStartRanges,
  setDownloadOrder
}

const path = require('path')

const mediaExtensions = require('./media-extensions')
const { isVideo } = require('./torrent-player')

const MB = 1024 * 1024

// How much of the start of each video to download before anything else
const FAST_START_BYTES = 4 * MB

// These formats often store their index at the end of the file. A video can't start to
// play without it.
const INDEX_AT_END_EXTENSIONS = ['.m4v', '.mov', '.mp4']

/**
 * Download files in this order. Replaces the order that was set before.
 * - While a file is being watched, only that one, until it's complete.
 * - Otherwise the start of each video, then the videos, then all other files.
 *
 * @param {Torrent} torrent
 * @param {File[]} files the files to download
 * @param {File=} watchedFile
 */
function setDownloadOrder (torrent, files, watchedFile) {
  for (const selection of torrent._selections) {
    if (selection.notify === isOrdered) selection.remove()
  }
  // WebTorrent downloads selections with the same priority in the order they were made. It
  // merges selections of files that are next to each other, but not selections for streams.
  getDownloadRanges(files, watchedFile, torrent.pieceLength)
    .forEach(([from, to]) => torrent._select(from, to, 0, isOrdered, true))
  torrent._updateSelections()
}

// Marks the selections that were made here. WebTorrent calls this when it has a new piece.
function isOrdered () {}

// Returns a list of [first piece, last piece]
function getDownloadRanges (files, watchedFile, pieceLength) {
  if (watchedFile && !watchedFile.done) {
    // If it isn't one of the files to download, the player still gets what it needs
    files = files.filter(file => file === watchedFile)
  }
  files = files.filter(file => file.length > 0 && !file.done)

  const videos = files.filter(isVideo)
  const others = files.filter(file => !isVideo(file))
  const ranges = videos.flatMap(file => getFastStartRanges(file, pieceLength))
  for (const { _startPiece: from, _endPiece: to } of [...videos, ...others]) {
    const last = ranges.at(-1)
    // Files can share a piece. Combine them, since a torrent can have thousands of files.
    if (last && from >= last[0] && from <= last[1] + 1) last[1] = Math.max(last[1], to)
    else ranges.push([from, to])
  }
  return ranges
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
