/**
 * Replaces slow peers. WebTorrent keeps every peer until it disconnects, so once a torrent
 * has all the connections it may have, it never gets to try the other peers that it knows.
 */
module.exports = {
  isRejected,
  replaceSlowPeers
}

// Give peers this long to connect, allow requests and get up to speed
const MIN_CONNECTED_TIME = 10 * 1000

// Replace at most this part of the peers each time
const MAX_REPLACED = 0.1

// Only replace peers that are this much slower than the average one
const MAX_SPEED = 0.5

// Don't connect to a slow peer again for this long, while there are others to try
const REJECT_TIME = 10 * 60 * 1000

// For each torrent, the peers that were too slow: address -> time
const slowPeers = new WeakMap()

// For each peer: { connectedAt, checkedAt, downloaded }
const measurements = new WeakMap()

/**
 * Call this every few seconds. It compares how much the peers sent since the last time.
 */
function replaceSlowPeers (torrent, now = Date.now()) {
  if (torrent.destroyed || torrent.paused || torrent.done || !torrent.ready) return

  const peers = []
  for (const peer of torrent._peers.values()) {
    const { wire } = peer
    if (!wire || wire.type === 'webSeed' || !torrent.wires.includes(wire)) continue
    const previous = measurements.get(wire)
    const { downloaded } = wire
    measurements.set(wire, { connectedAt: previous?.connectedAt ?? now, checkedAt: now, downloaded })
    if (!previous || now - previous.connectedAt < MIN_CONNECTED_TIME) continue
    peers.push({ peer, wire, speed: (downloaded - previous.downloaded) / (now - previous.checkedAt) })
  }

  const { maxConns } = torrent.client
  const isFull = torrent._numConns + torrent._numPending >= maxConns
  if (!isFull || torrent._queue.length === 0 || peers.length === 0) return

  // A peer without requests has nothing left to send, or everything was requested already
  const isIdle = ({ wire }) => wire.amInterested && !wire.peerChoking && wire.requests.length === 0
  if (peers.filter(isIdle).length > peers.length / 4) return

  const average = peers.reduce((sum, { speed }) => sum + speed, 0) / peers.length
  peers
    .filter(({ wire, speed }) => speed < average * MAX_SPEED && !hasRarePiece(torrent, wire))
    .sort((a, b) => a.speed - b.speed)
    .slice(0, Math.min(Math.ceil(maxConns * MAX_REPLACED), torrent._queue.length))
    .forEach(({ peer }) => {
      if (!slowPeers.has(torrent)) slowPeers.set(torrent, new Map())
      if (peer.addr) slowPeers.get(torrent).set(peer.addr, now)
      peer.destroy() // This also connects to the next one
    })
}

// Whether this peer was too slow, and there are others to connect to instead
function isRejected (torrent, addr, now = Date.now()) {
  const time = slowPeers.get(torrent)?.get(addr)
  if (time === undefined) return false
  if (now - time < REJECT_TIME && torrent._numConns + torrent._numPending >= torrent.client.maxConns) return true
  slowPeers.get(torrent).delete(addr)
  return false
}

// Whether no other peer has some piece that is still needed
function hasRarePiece (torrent, wire) {
  const counts = torrent._rarityMap._pieces
  return torrent.pieces.some((piece, i) => piece && counts[i] <= 1 && wire.peerPieces.get(i))
}
