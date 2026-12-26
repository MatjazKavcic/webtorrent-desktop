/**
 * Loads WebTorrent and fixes performance problems in it.
 *
 * WebTorrent is an ES module that uses top-level await, so it can only be loaded
 * with `import()`, not with `require()`.
 */
const crypto = require('crypto')
const path = require('path')

const {
  MAX_WEB_SEED_BLOCKS, MIN_WEB_SEED_BLOCKS, cancelRequest, getExpectedBlocksPerSecond, getSecondsForNext,
  getSortedRequests, isMuchSooner
} = require('./peer-speed')
const { isRejected } = require('./torrent-peers')

const MAX_CACHE_SLOTS = 20 // WebTorrent's own default
const MAX_CACHE_BYTES = 64 * 1024 * 1024

// 160 bits, as the specification of the protocol encryption recommends
const DH_PRIVATE_KEY_BYTES = 20

// How to connect to a peer, in the order to try. `secure` is WebTorrent's setting for
// protocol encryption: 1 to use it, 0 for peers that don't support it.
const CONNECTION_METHODS = [
  { type: 'tcp', secure: 1 },
  { type: 'utp', secure: 1 },
  { type: 'tcp', secure: 0 }
]

// How many peers to remember the connection attempts of, for each torrent
const MAX_CONNECT_ATTEMPTS_ENTRIES = 1000

module.exports = {
  loadWebTorrent,
  getCacheSlots,
  getWindowsPaths,
  MAX_CONNECT_ATTEMPTS_ENTRIES
}

async function loadWebTorrent () {
  const [
    { default: WebTorrent }, { default: Torrent }, { default: WebConn }, { default: Wire }, { default: Piece }
  ] = await Promise.all([
    import('webtorrent'),
    import('webtorrent/lib/torrent.js'),
    import('webtorrent/lib/webconn.js'),
    import('bittorrent-protocol'),
    import('torrent-piece')
  ])
  patchPieces(Piece.prototype)
  patchTorrent(Torrent.prototype)
  patchWebSeeds(WebConn.prototype)
  patchEncryption(Wire)
  patchRequests(Wire.prototype)
  return WebTorrent
}

function patchTorrent (proto) {
  if (proto._isPatched) return

  // Fail loudly if a new version of WebTorrent changes the code patched below
  if (!/IDLE_CALLBACK\(/.test(proto._update) ||
      typeof proto._updateWireWrapper !== 'function' ||
      typeof proto._updateWire !== 'function' ||
      !/this\._reservations\[index\]/.test(proto._hotswap) ||
      !/self\._hotswap\(wire, index\)/.test(proto._request) ||
      !/this\._storeCacheSlots/.test(proto._onMetadata) ||
      typeof proto._processParsedTorrent !== 'function' ||
      !/client\.secure/.test(proto._addPeer) ||
      typeof proto._onWire !== 'function') {
    throw new Error('webtorrent-patches.js does not match the installed version of webtorrent')
  }

  proto._isPatched = true

  // `_update()` runs after every block that arrives (16 KB) and queues an update of
  // every peer. WebTorrent doesn't check whether an update is already waiting, so on
  // fast downloads the queue, and with it memory and CPU use, grows without limit.
  // One queued update is enough: it reads the latest state when it runs.
  proto._update = function () {
    if (this._isUpdateQueued || this.destroyed) return
    this._isUpdateQueued = true
    window.requestIdleCallback(() => {
      // Clear the flag first, so an error below can't block updates permanently
      this._isUpdateQueued = false
      this._updateWireWrapper()
    }, { timeout: 250 })
  }

  // WebTorrent caches 20 pieces per torrent, whatever their size: 320 MB for 16 MB
  // pieces. Limit the cache by size instead. The piece length is known only once the
  // torrent has been parsed, which is right before WebTorrent creates the cache.
  const processParsedTorrent = proto._processParsedTorrent
  proto._processParsedTorrent = function (parsedTorrent) {
    processParsedTorrent.call(this, parsedTorrent)
    if (this.pieceLength) this._storeCacheSlots = getCacheSlots(this.pieceLength)

    // WebTorrent leaves out characters that Windows doesn't allow when it writes a file,
    // but doesn't change `file.path`. The app needs the real path to find the file.
    if (process.platform === 'win32' && this.files?.length) {
      // This runs twice, so don't overwrite the original paths. For magnet links there are
      // no files yet the first time.
      if (!this._originalPaths) this._originalPaths = this.files.map(file => file.path)
      const paths = getWindowsPaths(this._originalPaths)
      this.files.forEach((file, i) => { file.path = paths[i] })
    }
  }

  // WebTorrent tries a peer four times over uTP before it tries TCP. For peers that only
  // accept TCP that takes 20 to 40 seconds. It also never tries without encryption. Use
  // another method each time instead.
  const addPeer = proto._addPeer
  proto._addPeer = function (peer, type, source) {
    // Not an address, but a connection that already exists (WebRTC)
    if (typeof peer !== 'string') return addPeer.call(this, peer, type, source)
    if (this.client && isRejected(this, peer)) return null

    const { client } = this
    const methods = CONNECTION_METHODS.filter(({ type }) => type === 'tcp' || canUseUtp(this, peer))
    if (!this._connectAttempts) this._connectAttempts = new Map()
    const attempt = this._connectAttempts.get(peer) || 0
    const method = methods[attempt % methods.length]

    // WebTorrent reads this setting when it creates the peer
    const { secure } = client || {}
    if (client) client.secure = method.secure
    try {
      const newPeer = addPeer.call(this, peer, method.type, source)
      if (newPeer) rememberAttempts(this._connectAttempts, peer, attempt + 1)
      return newPeer
    } finally {
      if (client) client.secure = secure
    }
  }

  // When all blocks of a piece were requested, WebTorrent can give those of a slow peer to a
  // faster one. It doesn't cancel the requests though, so they arrive twice. It also takes them
  // from new peers, that didn't have the time to send anything. So choose by the time that the
  // block would arrive, and cancel the request.
  proto._hotswap = function (wire, index) {
    if (wire.type === 'webSeed') return false // One block isn't worth a request
    const seconds = getSecondsForNext(wire)
    let slowest = null
    for (const other of new Set(this._reservations[index])) {
      // Web seeds send many blocks at once
      if (!other || other === wire || other.type === 'webSeed') continue
      const blocksPerSecond = getExpectedBlocksPerSecond(other)
      if (!isMuchSooner(seconds, other.requests.length / blocksPerSecond)) continue // Its last one
      getSortedRequests(other).forEach((request, i) => {
        const otherSeconds = (i + 1) / blocksPerSecond
        if (request.piece !== index || !isMuchSooner(seconds, otherSeconds)) return
        if (!slowest || otherSeconds > slowest.seconds) slowest = { wire: other, request, seconds: otherSeconds }
      })
    }
    if (!slowest) return false
    cancelRequest(slowest.wire, slowest.request)
    return true
  }

  // While the player waits after a start or a jump, peers only get what it needs first. Requests
  // for later parts would slow that down if the internet connection is the limit.
  const updateWire = proto._updateWire
  proto._updateWire = function (wire) {
    const pieces = getFocusPieces(this).filter(piece => wire.peerPieces.get(piece))
    if (pieces.length === 0) return updateWire.call(this, wire)
    if (wire.destroyed || wire.peerChoking) return
    for (const piece of pieces) {
      while (this._request(wire, piece, false)) {
        // Request as many blocks as possible
      }
    }
  }

  // Every request to a web seed takes a while to start. So leave a few blocks to peers if it has
  // something else to do, but not if the player waits for them or no peer can send them.
  const request = proto._request
  proto._request = function (wire, index, hotswap) {
    if (wire.type === 'webSeed' && wire.requests.length > 0) {
      const piece = this.pieces[index]
      if (piece && !piece.maxRow && piece.getLongestRow().count < MIN_WEB_SEED_BLOCKS &&
          this.wires.some(other => other.type !== 'webSeed' && !other.peerChoking && other.peerPieces.get(index))) {
        return false
      }
    }
    return request.call(this, wire, index, hotswap)
  }

  const onWire = proto._onWire
  proto._onWire = function (wire, addr) {
    // This method works, so use it again to reconnect
    const attempts = this._connectAttempts?.get(addr)
    if (attempts) rememberAttempts(this._connectAttempts, addr, attempts - 1)
    onWire.call(this, wire, addr)
  }
}

// The missing pieces that the player needs before anything else, see torrent-stream.js
function getFocusPieces (torrent) {
  const pieces = []
  if (!torrent.focus) return pieces
  for (let piece = torrent.focus.from; piece <= torrent.focus.to; piece++) {
    if (!torrent.bitfield.get(piece)) pieces.push(piece)
  }
  return pieces
}

function rememberAttempts (connectAttempts, addr, attempts) {
  connectAttempts.delete(addr) // Move it to the end
  if (attempts > 0) connectAttempts.set(addr, attempts)
  if (connectAttempts.size > MAX_CONNECT_ATTEMPTS_ENTRIES) {
    connectAttempts.delete(connectAttempts.keys().next().value) // The oldest one
  }
}

// WebTorrent asks a web seed for everything from the first available block to the end of the
// piece, also for blocks in between that peers sent already, or were asked for. Then most data
// is downloaded twice. Only ask for available blocks: (part of) the longest row of them.
function patchPieces (proto) {
  if (proto._isPatched) return
  if (!/this\._cancellations\.pop/.test(proto.reserveRemaining) || !/this\._reservations = i/.test(proto.cancelRemaining)) {
    throw new Error('webtorrent-patches.js does not match the installed version of torrent-piece')
  }

  proto._isPatched = true

  // Returns the longest row of available blocks
  proto.getLongestRow = function () {
    const row = { first: -1, count: 0 }
    if (!this.init()) return row
    const available = [...this._cancellations].sort((a, b) => a - b)
    for (let i = this._reservations; i < this._chunks; i++) available.push(i)
    for (let start = 0, i = 1; i <= available.length; i++) {
      if (available[i] === available[i - 1] + 1) continue
      if (i - start > row.count) Object.assign(row, { first: available[start], count: i - start })
      start = i
    }
    return row
  }

  // `maxRow` is set in torrent-rush.js
  proto.reserveRemaining = function () {
    const row = this.getLongestRow()
    if (row.count === 0) return -1
    const { first } = row
    const count = Math.min(row.count, this.maxRow ?? MAX_WEB_SEED_BLOCKS)
    this._cancellations = this._cancellations.filter(i => i < first || i >= first + count)
    this._reservations = Math.max(this._reservations, first + count)
    if (!this._rows) this._rows = new Map() // First block -> number of blocks
    this._rows.set(first, count)
    return first
  }

  proto.chunkLengthRemaining = function (i) {
    return Math.min(this._rows.get(i) * this.constructor.BLOCK_LENGTH, this.length - this.chunkOffset(i))
  }

  proto.cancelRemaining = function (i) {
    if (!this.init()) return
    for (let j = i; j < i + this._rows.get(i); j++) this._cancellations.push(j)
  }
}

// WebTorrent doesn't escape file names in the URLs of web seeds, so names with characters
// such as # or ? don't work. Also use the original names, see getWindowsPaths.
function patchWebSeeds (proto) {
  if (proto._isPatched) return
  if (!/requestedFile\.path/.test(proto.httpRequest)) {
    throw new Error('webtorrent-patches.js does not match the installed version of webtorrent')
  }

  proto._isPatched = true

  const httpRequest = proto.httpRequest
  proto.httpRequest = function (piece, offset, length, cb) {
    const torrent = this._torrent
    if (!torrent._webSeedInfo) torrent._webSeedInfo = getWebSeedInfo(torrent)
    // It reads everything it needs from the torrent before it returns
    this._torrent = torrent._webSeedInfo

    // WebTorrent goes on with requests that were cancelled. It doesn't have an option to stop
    // them, but creates a signal for the timeout, also before it returns.
    const controller = new AbortController()
    const { timeout } = AbortSignal
    AbortSignal.timeout = ms => AbortSignal.any([timeout.call(AbortSignal, ms), controller.signal])
    const onCancel = (...request) => {
      if (request[0] === piece && request[1] === offset) controller.abort()
    }
    this.on('cancel', onCancel)
    try {
      return httpRequest.call(this, piece, offset, length, (err, data) => {
        this.removeListener('cancel', onCancel)
        // After an error, WebTorrent doesn't use the web seed for this piece for a while
        if (!controller.signal.aborted) cb(err, data)
      })
    } finally {
      AbortSignal.timeout = timeout
      this._torrent = torrent
    }
  }
}

// The properties of a torrent that web seeds need, with escaped paths
function getWebSeedInfo (torrent) {
  return {
    path: torrent.path,
    pieceLength: torrent.pieceLength,
    files: torrent.files.map(({ offset, length, path: filePath }, i) => ({
      offset,
      length,
      path: (torrent._originalPaths?.[i] ?? filePath)
        .split(path.sep)
        .map(encodeURIComponent)
        .join('/')
    }))
  }
}

// To connect to a peer with encryption, WebTorrent creates a Diffie-Hellman object. That
// checks each time whether the (constant) prime is one, which blocks the window for 30 ms
// per peer. Share one object between all peers, but use a new private key for each.
function patchEncryption (Wire) {
  // The class isn't exported, so get it from an instance
  const wire = new Wire('tcpOutgoing', 1)
  const encryptor = wire._encryptor
  const proto = Object.getPrototypeOf(encryptor)
  if (proto._isPatched) return wire.destroy()

  const sharedDh = encryptor.dh
  wire.destroy()
  if (typeof sharedDh?.setPrivateKey !== 'function') {
    throw new Error('webtorrent-patches.js does not match the installed version of bittorrent-protocol')
  }

  proto._isPatched = true
  Object.defineProperty(proto, 'dh', {
    get () {
      if (!this._dh) {
        const privateKey = crypto.randomBytes(DH_PRIVATE_KEY_BYTES)
        const withKey = fn => {
          sharedDh.setPrivateKey(privateKey)
          return fn()
        }
        this._dh = {
          generateKeys: () => withKey(() => sharedDh.generateKeys()),
          computeSecret: publicKey => withKey(() => sharedDh.computeSecret(publicKey))
        }
      }
      return this._dh
    }
  })
}

// The list of requests of a peer isn't in order, since removing one moves the last one to
// its place. Number them, see torrent-rush.js.
function patchRequests (proto) {
  if (proto._isPatched) return
  if (!/this\.requests\.push/.test(proto.request)) {
    throw new Error('webtorrent-patches.js does not match the installed version of bittorrent-protocol')
  }

  proto._isPatched = true

  let order = 0
  const request = proto.request
  proto.request = function (...args) {
    const { length } = this.requests
    request.apply(this, args)
    // It isn't added if the peer doesn't accept requests
    if (this.requests.length > length) {
      Object.assign(this.requests[length], { order: order++, sentAt: performance.now() })
    }
  }
}

function canUseUtp (torrent, addr) {
  return torrent.client?.utp && torrent._isIPv4(addr.slice(0, addr.lastIndexOf(':')))
}

// Replaces characters that Windows doesn't allow, and keeps the paths unique
function getWindowsPaths (paths) {
  const used = new Set()
  return paths.map(original => {
    const safe = original
      .split('\\')
      // Windows also ignores dots and spaces at the end of a name
      // eslint-disable-next-line no-control-regex
      .map(name => name.replace(/[<>:"/|?*\u0000-\u001F]/g, '').replace(/[. ]+$/, '') || '_')
      .join('\\')
    const { dir, name, ext } = path.win32.parse(safe)
    let unique = safe
    for (let i = 2; used.has(unique.toLowerCase()); i++) {
      unique = path.win32.join(dir, `${name} (${i})${ext}`)
    }
    used.add(unique.toLowerCase())
    return unique
  })
}

function getCacheSlots (pieceLength) {
  const slots = Math.floor(MAX_CACHE_BYTES / pieceLength)
  return Math.max(2, Math.min(MAX_CACHE_SLOTS, slots))
}
