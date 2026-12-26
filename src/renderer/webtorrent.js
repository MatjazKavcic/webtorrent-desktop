// To keep the UI snappy, we run WebTorrent in its own hidden window, a separate
// process from the main window.
console.time('init')

const crypto = require('crypto')
const { ipcRenderer } = require('electron')
const fs = require('fs')
const networkAddress = require('network-address')
const path = require('path')

const config = require('../config')
const { setDownloadOrder } = require('./lib/download-order')
const { TorrentKeyNotFoundError } = require('./lib/errors')
const createTorrentServer = require('./lib/torrent-server')
const { replaceSlowPeers } = require('./lib/torrent-peers')
const torrentPoster = require('./lib/torrent-poster')
const TorrentProgress = require('./lib/torrent-progress')
const { createFileStream } = require('./lib/torrent-stream')
const { loadWebTorrent } = require('./lib/webtorrent-patches')

/**
 * WebTorrent version.
 */
const VERSION = require('../../package.json').version

/**
 * Version number in Azureus-style. Generated from major and minor semver version.
 * For example:
 *   '0.16.1' -> '0016'
 *   '1.2.5' -> '0102'
 */
const VERSION_STR = VERSION
  .replace(/\d*./g, v => `0${v % 100}`.slice(-2))
  .slice(0, 4)

/**
 * Version prefix string (used in peer ID). WebTorrent uses the Azureus-style
 * encoding: '-', two characters for client id ('WW'), four ascii digits for version
 * number, '-', followed by random numbers.
 * For example:
 *   '-WW0102-'...
 */
const VERSION_PREFIX = '-WD' + VERSION_STR + '-'

/**
 * Generate an ephemeral peer ID each time.
 */
const PEER_ID = Buffer.from(VERSION_PREFIX + crypto.randomBytes(9).toString('base64'))

// Connect to the WebTorrent and BitTorrent networks. WebTorrent Desktop is a hybrid
// client, as explained here: https://webtorrent.io/faq
let client = null
let WebTorrent = null

// WebTorrent-to-HTTP streaming sever
let server = null

// What the user is watching or listening to: { infoHash, fileIndex }
let watching = null

const torrentProgress = new TorrentProgress()

window.addEventListener('error', (e) => sendUncaughtError(e.error || e), true)

// Peers to connect to, for each torrent. WebTorrent's default is 55, which is slow if many
// of them are.
const MAX_PEERS = 100

// How often to replace the slowest peers of each torrent
const REPLACE_PEERS_INTERVAL = 5000 // ms

init().catch(sendUncaughtError)

async function init () {
  WebTorrent = await loadWebTorrent()
  client = window.client = new WebTorrent({ peerId: PEER_ID, maxConns: MAX_PEERS })
  listenToClientEvents()

  ipcRenderer.on('wt-set-global-trackers', (e, globalTrackers) =>
    setGlobalTrackers(globalTrackers))
  ipcRenderer.on('wt-start-torrenting', (e, torrentKey, torrentID, path, fileModtimes, selections) =>
    startTorrenting(torrentKey, torrentID, path, fileModtimes, selections))
  ipcRenderer.on('wt-stop-torrenting', (e, infoHash) =>
    stopTorrenting(infoHash))
  ipcRenderer.on('wt-create-torrent', (e, torrentKey, options) =>
    createTorrent(torrentKey, options))
  ipcRenderer.on('wt-save-torrent-file', (e, torrentKey) =>
    saveTorrentFile(torrentKey))
  ipcRenderer.on('wt-generate-torrent-poster', (e, torrentKey) =>
    generateTorrentPoster(torrentKey))
  ipcRenderer.on('wt-get-audio-metadata', (e, infoHash, index) =>
    getAudioMetadata(infoHash, index))
  ipcRenderer.on('wt-start-server', (e, infoHash) =>
    startServer(infoHash))
  ipcRenderer.on('wt-stop-server', () => {
    stopServer()
    setWatching(null)
  })
  ipcRenderer.on('wt-watch-file', (e, infoHash, fileIndex) =>
    setWatching({ infoHash, fileIndex }))
  ipcRenderer.on('wt-select-files', (e, infoHash, selections) =>
    selectFiles(infoHash, selections))

  ipcRenderer.send('ipcReadyWebTorrent')

  setInterval(updateTorrentProgress, 1000)
  setInterval(() => client.torrents.forEach(torrent => replaceSlowPeers(torrent)), REPLACE_PEERS_INTERVAL)
  console.timeEnd('init')
}

function sendUncaughtError (err) {
  console.error(err)
  ipcRenderer.send('wt-uncaught-error', { message: err.message, stack: err.stack })
}

function listenToClientEvents () {
  client.on('warning', (err) => ipcRenderer.send('wt-warning', null, err.message))
  client.on('error', (err) => ipcRenderer.send('wt-error', null, err.message))
}

// Sets the default trackers
function setGlobalTrackers (globalTrackers) {
  globalThis.WEBTORRENT_ANNOUNCE = globalTrackers
}

// Starts a given TorrentID, which can be an infohash, magnet URI, etc.
// Returns a WebTorrent object. See https://git.io/vik9M
function startTorrenting (torrentKey, torrentID, path, fileModtimes, selections) {
  console.log('starting torrent %s: %s', torrentKey, torrentID)

  const isFilePath = typeof torrentID === 'string' && !/^https?:/i.test(torrentID)
  if (isFilePath && /\.torrent$/i.test(torrentID)) {
    if (!fs.existsSync(torrentID)) {
      ipcRenderer.send('wt-error', torrentKey, `Torrent file not found: ${torrentID}`)
      return
    }
  }

  const torrent = client.add(torrentID, {
    path,
    fileModtimes
  })
  torrent.key = torrentKey

  // Listen for ready event, progress notifications, etc
  addTorrentEvents(torrent)

  // Only download the files the user wants, not necessarily all files
  torrent.once('ready', () => selectFiles(torrent, selections))
}

function stopTorrenting (infoHash) {
  console.log('--- STOP TORRENTING: ', infoHash)
  const torrent = findTorrent(infoHash)
  if (torrent) torrent.destroy()
}

// Create a new torrent, start seeding
function createTorrent (torrentKey, options) {
  console.log('creating torrent', torrentKey, options)
  const paths = options.files.map((f) => f.path)
  const torrent = client.seed(paths, options)
  torrent.key = torrentKey
  addTorrentEvents(torrent)
  ipcRenderer.send('wt-new-torrent')
}

function addTorrentEvents (torrent) {
  torrent.on('warning', (err) =>
    ipcRenderer.send('wt-warning', torrent.key, err.message))
  torrent.on('error', (err) =>
    ipcRenderer.send('wt-error', torrent.key, err.message))
  torrent.on('infoHash', () =>
    ipcRenderer.send('wt-parsed', torrent.key, torrent.infoHash, torrent.magnetURI))
  torrent.on('metadata', torrentMetadata)
  torrent.on('ready', torrentReady)
  torrent.on('done', () => {
    checkSelectionDone(torrent)
    saveFileModtimes(torrent)
  })

  function torrentMetadata () {
    const info = getTorrentInfo(torrent)
    ipcRenderer.send('wt-metadata', torrent.key, info)

    updateTorrentProgress()
  }

  function torrentReady () {
    const info = getTorrentInfo(torrent)
    ipcRenderer.send('wt-ready', torrent.key, info)
    ipcRenderer.send('wt-ready-' + torrent.infoHash, torrent.key, info)

    updateTorrentProgress()
  }
}

// The app considers a torrent done when all files that the user selected are. WebTorrent's
// own `done` event waits for the other files too.
function checkSelectionDone (torrent) {
  const files = torrent.selectedFiles || torrent.files
  const wasDone = torrent.isSelectionDone
  torrent.isSelectionDone = files.length > 0 && files.every(file => file.done)
  if (torrent.isSelectionDone && !wasDone) torrentDone(torrent)
}

function torrentDone (torrent) {
  const info = getTorrentInfo(torrent)
  ipcRenderer.send('wt-done', torrent.key, info)

  updateTorrentProgress()
}

// If these didn't change, WebTorrent assumes on the next start that all files are complete.
// So only save them when that's true, not when just the selected files are.
function saveFileModtimes (torrent) {
  torrent.getFileModtimes((err, fileModtimes) => {
    if (err) return onError(err)
    ipcRenderer.send('wt-file-modtimes', torrent.key, fileModtimes)
  })
}

// Produces a JSON saveable summary of a torrent
function getTorrentInfo (torrent) {
  return {
    infoHash: torrent.infoHash,
    magnetURI: torrent.magnetURI,
    name: torrent.name,
    path: torrent.path,
    files: torrent.files.map(getTorrentFileInfo),
    bytesReceived: torrent.received
  }
}

// Produces a JSON saveable summary of a file in a torrent
function getTorrentFileInfo (file) {
  return {
    name: file.name,
    length: file.length,
    path: file.path
  }
}

// Every time we resolve a magnet URI, save the torrent file so that we can use
// it on next startup. Starting with the full torrent metadata will be faster
// than re-fetching it from peers using ut_metadata.
function saveTorrentFile (torrentKey) {
  const torrent = getTorrent(torrentKey)
  const torrentPath = path.join(config.TORRENT_PATH, torrent.infoHash + '.torrent')

  fs.access(torrentPath, fs.constants.R_OK, err => {
    const fileName = torrent.infoHash + '.torrent'
    if (!err) {
      // We've already saved the file
      return ipcRenderer.send('wt-file-saved', torrentKey, fileName)
    }

    // Otherwise, save the .torrent file, under the app config folder
    fs.mkdir(config.TORRENT_PATH, { recursive: true }, _ => {
      fs.writeFile(torrentPath, torrent.torrentFile, err => {
        if (err) return console.log('error saving torrent file %s: %o', torrentPath, err)
        console.log('saved torrent file %s', torrentPath)
        return ipcRenderer.send('wt-file-saved', torrentKey, fileName)
      })
    })
  })
}

// Save a JPG that represents a torrent.
// Auto chooses either a frame from a video file, an image, etc
function generateTorrentPoster (torrentKey) {
  const torrent = getTorrent(torrentKey)
  torrentPoster(torrent, (err, buf, extension) => {
    if (err) return console.log('error generating poster: %o', err)
    // save it for next time
    fs.mkdir(config.POSTER_PATH, { recursive: true }, err => {
      if (err) return console.log('error creating poster dir: %o', err)
      const posterFileName = torrent.infoHash + extension
      const posterFilePath = path.join(config.POSTER_PATH, posterFileName)
      fs.writeFile(posterFilePath, buf, err => {
        if (err) return console.log('error saving poster: %o', err)
        // show the poster
        ipcRenderer.send('wt-poster', torrentKey, posterFileName)
      })
    })
  })
}

function updateTorrentProgress () {
  const progress = torrentProgress.getChanges(client)
  if (progress) ipcRenderer.send('wt-progress', progress)
}

function startServer (infoHash) {
  const torrent = findTorrent(infoHash)
  if (torrent.ready) startServerFromReadyTorrent(torrent)
  else torrent.once('ready', () => startServerFromReadyTorrent(torrent))
}

function startServerFromReadyTorrent (torrent) {
  if (server) return

  // start the streaming torrent-to-http server
  server = createTorrentServer(torrent)
  server.listen(0, () => {
    if (!server) return // Stopped in the meantime
    const port = server.address().port
    const urlSuffix = ':' + port
    const info = {
      torrentKey: torrent.key,
      localURL: 'http://localhost' + urlSuffix,
      networkURL: 'http://' + networkAddress() + urlSuffix,
      networkAddress: networkAddress()
    }

    ipcRenderer.send('wt-server-running', info)
    ipcRenderer.send('wt-server-' + torrent.infoHash, info)
  })
}

function stopServer () {
  if (!server) return
  server.destroy()
  server = null
}

console.log('Initializing...')

function getAudioMetadata (infoHash, index) {
  const torrent = findTorrent(infoHash)
  const file = torrent.files[index]

  // Set initial matadata to display the filename first.
  const metadata = { title: file.name }
  ipcRenderer.send('wt-audio-metadata', infoHash, index, metadata)

  const options = {
    skipCovers: true,
    observer: ({ metadata }) => {
      ipcRenderer.send('wt-audio-metadata', infoHash, index, {
        common: metadata.common,
        format: metadata.format
      })
    }
  }
  const mm = require('music-metadata')
  let onMetadata
  if (file.done) {
    // If completed; use direct file access
    onMetadata = mm.parseFile(path.join(torrent.path, file.path), options)
  } else {
    const stream = createFileStream(file, { start: 0, end: file.length - 1, background: true })
    onMetadata = mm.parseStream(stream, { path: file.name, size: file.length }, options)
      .finally(() => stream.destroy())
  }

  onMetadata
    .then(
      metadata => {
        ipcRenderer.send('wt-audio-metadata', infoHash, index, metadata)
        console.log(`metadata for file='${file.name}' completed.`)
      },
      err => {
        console.log(
          `error getting audio metadata for ${infoHash}:${index}`,
          err
        )
      }
    )
}

function selectFiles (torrentOrInfoHash, selections) {
  // Get the torrent object
  let torrent
  if (typeof torrentOrInfoHash === 'string') {
    torrent = findTorrent(torrentOrInfoHash)
  } else {
    torrent = torrentOrInfoHash
  }
  if (!torrent) {
    throw new Error('selectFiles: missing torrent ' + torrentOrInfoHash)
  }

  // Selections not specified?
  // Load all files. We still need to replace the default whole-torrent
  // selection with individual selections for each file, so we can
  // select/deselect files later on
  if (!selections) {
    selections = new Array(torrent.files.length).fill(true)
  }

  // Selections specified incorrectly?
  if (selections.length !== torrent.files.length) {
    throw new Error('got ' + selections.length + ' file selections, ' +
      'but the torrent contains ' + torrent.files.length + ' files')
  }

  // Remove default selection (whole torrent)
  torrent.deselect(0, torrent.pieces.length - 1)

  if (!torrent.selectedFiles) {
    torrent.files.forEach((file, i) => file.on('done', () => {
      checkSelectionDone(torrent)
      if (isWatching(torrent, i)) updateDownloadOrder(torrent)
    }))
  }
  torrent.selectedFiles = torrent.files.filter((file, i) => selections[i])
  updateDownloadOrder(torrent)
  checkSelectionDone(torrent)
}

function setWatching (newWatching) {
  const previous = watching
  watching = newWatching
  client.torrents
    .filter(({ infoHash }) => infoHash === previous?.infoHash || infoHash === watching?.infoHash)
    .forEach(updateDownloadOrder)
}

function isWatching (torrent, fileIndex) {
  return watching?.infoHash === torrent.infoHash && watching.fileIndex === fileIndex
}

function updateDownloadOrder (torrent) {
  // If it isn't ready yet, selectFiles calls this later
  if (torrent.destroyed || !torrent.selectedFiles) return
  const watchedFile = torrent.files.find((file, i) => isWatching(torrent, i))
  setDownloadOrder(torrent, torrent.selectedFiles, watchedFile)
}

// Gets a WebTorrent handle by infoHash. Unlike client.get() this is synchronous.
function findTorrent (infoHash) {
  return client.torrents.find((x) => x.infoHash === infoHash)
}

// Gets a WebTorrent handle by torrentKey
// Throws an Error if we're not currently torrenting anything w/ that key
function getTorrent (torrentKey) {
  const ret = client.torrents.find((x) => x.key === torrentKey)
  if (!ret) throw new TorrentKeyNotFoundError(torrentKey)
  return ret
}

function onError (err) {
  console.log(err)
}

// TODO: remove this once the following bugs are fixed:
// https://bugs.chromium.org/p/chromium/issues/detail?id=490143
// https://github.com/electron/electron/issues/7212
window.testOfflineMode = () => {
  console.log('Test, going OFFLINE')
  client = window.client = new WebTorrent({
    peerId: PEER_ID,
    tracker: false,
    dht: false,
    webSeeds: false
  })
  listenToClientEvents()
}
