/**
 * Loads WebTorrent and fixes performance problems in it.
 *
 * WebTorrent is an ES module that uses top-level await, so it can only be loaded
 * with `import()`, not with `require()`.
 */
const crypto = require('crypto')
const path = require('path')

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
    { default: WebTorrent }, { default: Torrent }, { default: WebConn }, { default: Wire }
  ] = await Promise.all([
    import('webtorrent'),
    import('webtorrent/lib/torrent.js'),
    import('webtorrent/lib/webconn.js'),
    import('bittorrent-protocol')
  ])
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
      typeof proto._request !== 'function' || // Used in torrent-rush.js
      !/emit\('hotswap', minWire/.test(proto._hotswap) ||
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

  // WebTorrent can give the blocks that a slow peer was asked for to another peer, without
  // cancelling the requests. Mark those, see torrent-rush.js. If they fail later, WebTorrent
  // would make the blocks available once more, and download them twice. Not for web seeds:
  // only the first block of their requests is available, and the others must be when they fail.
  const hotswap = proto._hotswap
  proto._hotswap = function (wire, index) {
    const onHotswap = slowWire => slowWire.requests.forEach(request => {
      if (slowWire.type === 'webSeed' || request.piece !== index || request.isReleased) return
      const { callback } = request
      request.isReleased = true
      request.callback = (err, chunk) => {
        if (!err) callback(err, chunk)
        else if (!this.destroyed) this._update()
      }
    })
    this.once('hotswap', onHotswap)
    try {
      return hotswap.call(this, wire, index)
    } finally {
      this.removeListener('hotswap', onHotswap)
    }
  }

  const onWire = proto._onWire
  proto._onWire = function (wire, addr) {
    // This method works, so use it again to reconnect
    const attempts = this._connectAttempts?.get(addr)
    if (attempts) rememberAttempts(this._connectAttempts, addr, attempts - 1)
    onWire.call(this, wire, addr)
  }
}

function rememberAttempts (connectAttempts, addr, attempts) {
  connectAttempts.delete(addr) // Move it to the end
  if (attempts > 0) connectAttempts.set(addr, attempts)
  if (connectAttempts.size > MAX_CONNECT_ATTEMPTS_ENTRIES) {
    connectAttempts.delete(connectAttempts.keys().next().value) // The oldest one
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
  proto.httpRequest = function (...args) {
    const torrent = this._torrent
    if (!torrent._webSeedInfo) torrent._webSeedInfo = getWebSeedInfo(torrent)
    // It reads everything it needs from the torrent before it returns
    this._torrent = torrent._webSeedInfo
    try {
      return httpRequest.apply(this, args)
    } finally {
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
    if (this.requests.length > length) this.requests[length].order = order++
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
