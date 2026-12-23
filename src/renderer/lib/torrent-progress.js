/**
 * Tracks download progress. Only looks at the pieces of torrents that received new
 * ones, and only reports torrents that changed since the last call.
 */
module.exports = class TorrentProgress {
  constructor () {
    this.trackers = new WeakMap() // torrent -> { files, isStale, last }
    this.lastOverall = null
  }

  // Returns null if nothing changed
  getChanges (client) {
    const torrents = []
    for (const torrent of client.torrents) {
      const progress = this._getTorrentChanges(torrent)
      if (progress) torrents.push(progress)
    }

    const overall = {
      progress: client.progress,
      hasActiveTorrents: client.torrents.some(torrent => torrent.progress !== 1)
    }
    if (!torrents.length && isShallowEqual(overall, this.lastOverall)) return null
    this.lastOverall = overall
    return { torrents, ...overall }
  }

  _getTorrentChanges (torrent) {
    let tracker = this.trackers.get(torrent)
    if (!tracker) {
      tracker = { files: null, isStale: true, last: null }
      this.trackers.set(torrent, tracker)
      torrent.on('verified', () => { tracker.isStale = true })
      torrent.on('metadata', () => { tracker.isStale = true })
    }
    if (tracker.isStale) {
      tracker.files = getFileProgress(torrent)
      tracker.isStale = false
    }

    const progress = {
      torrentKey: torrent.key,
      ready: torrent.ready,
      progress: torrent.progress,
      downloaded: torrent.downloaded,
      downloadSpeed: torrent.downloadSpeed,
      uploadSpeed: torrent.uploadSpeed,
      numPeers: torrent.numPeers,
      length: torrent.length,
      bitfield: torrent.bitfield,
      files: tracker.files
    }
    if (isShallowEqual(progress, tracker.last)) return null
    tracker.last = progress
    return progress
  }
}

function getFileProgress (torrent) {
  return torrent.files.map(file => {
    let numPiecesPresent = 0
    // Before the metadata is complete there are no pieces yet
    if (torrent.bitfield) {
      for (let piece = file._startPiece; piece <= file._endPiece; piece++) {
        if (torrent.bitfield.get(piece)) numPiecesPresent++
      }
    }
    return {
      startPiece: file._startPiece,
      endPiece: file._endPiece,
      numPieces: file._endPiece - file._startPiece + 1,
      numPiecesPresent
    }
  })
}

function isShallowEqual (a, b) {
  return !!b && Object.keys(a).every(key => Object.is(a[key], b[key]))
}
