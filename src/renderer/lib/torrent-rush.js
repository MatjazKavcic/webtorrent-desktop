/**
 * Gets the pieces that the player is waiting for as soon as possible, by choosing which
 * peer sends what. Needs the properties that webtorrent-patches.js adds to requests.
 */
module.exports = {
  cancelOtherRequests,
  rushPieces
}

// Peers send pieces in blocks of this size
const BLOCK_BYTES = 16 * 1024

// Check this often if another peer can send something sooner
const RUSH_INTERVAL = 200 // ms

// WebTorrent requests at most this much from a peer in advance, plus two blocks
const MAX_QUEUE_SECONDS = 1

// Peers send what they were asked for in order, which can take seconds. So when the viewer
// jumps to another position, cancel everything that isn't needed there. Otherwise, all peers
// would first finish the previous part of the video.
function cancelOtherRequests (torrent, firstPiece, lastPiece) {
  for (const wire of torrent.wires) {
    if (wire.type === 'webSeed') continue // Can't cancel its requests
    wire.requests
      .filter(({ piece }) => piece < firstPiece || piece > lastPiece)
      .forEach(request => cancelRequest(wire, request))
  }
}

/**
 * WebTorrent asks every peer for some blocks of a piece, so the slowest peer decides when
 * it's complete. Instead, ask the peers that can send each block first, and take blocks
 * away from peers that are too slow.
 * @returns a function that stops this
 */
function rushPieces (torrent, firstPiece, lastPiece) {
  const rush = () => {
    if (torrent.destroyed) return
    const peers = torrent.wires
      .filter(wire => wire.type !== 'webSeed' && !wire.destroyed && !wire.peerChoking)
      .map(createPeer)
    for (let piece = firstPiece; piece <= lastPiece; piece++) {
      if (torrent.bitfield.get(piece)) continue
      const peersWithPiece = peers.filter(({ wire }) => wire.peerPieces.get(piece))
      requestFreeBlocks(torrent, piece, peersWithPiece)
      replaceSlowRequests(torrent, piece, peersWithPiece)
    }
  }
  rush()
  const interval = setInterval(rush, RUSH_INTERVAL)
  return () => clearInterval(interval)
}

function createPeer (wire) {
  const blocksPerSecond = Math.max(wire.downloadSpeed(), 1) / BLOCK_BYTES
  const { reqq } = wire.peerExtendedHandshake || {}
  const maxRequests = Math.min(
    2 + Math.ceil(MAX_QUEUE_SECONDS * blocksPerSecond),
    reqq > 0 ? reqq : Infinity
  )
  return { wire, blocksPerSecond, maxRequests }
}

function requestFreeBlocks (torrent, piece, peers) {
  for (;;) {
    const soonest = getSoonest(peers)
    // The request fails if there are no free blocks left
    if (!soonest || !torrent._request(soonest.wire, piece, false)) return
  }
}

function replaceSlowRequests (torrent, piece, peers) {
  const requests = peers.flatMap(peer => [...peer.wire.requests]
    .sort((a, b) => a.order - b.order)
    .map((request, i) => ({ peer, request, seconds: (i + 1) / peer.blocksPerSecond }))
    .filter(({ request }) => request.piece === piece && !request.isReleased))
  requests.sort((a, b) => b.seconds - a.seconds)

  for (const { peer, request, seconds } of requests) {
    const soonest = getSoonest(peers)
    // The peer may have sent part of the block already, so it must be worth it
    if (!soonest || soonest === peer || seconds < 2 * getSecondsForNext(soonest) + 0.2) return
    cancelRequest(peer.wire, request)
    // This gets the block that was just cancelled
    if (!torrent._request(soonest.wire, piece, false)) return
  }
}

// The peer that would be the first to send another block, or null if all have enough to do
function getSoonest (peers) {
  let soonest = null
  for (const peer of peers) {
    if (peer.wire.requests.length >= peer.maxRequests) continue
    if (!soonest || getSecondsForNext(peer) < getSecondsForNext(soonest)) soonest = peer
  }
  return soonest
}

function getSecondsForNext ({ wire, blocksPerSecond }) {
  return (wire.requests.length + 1) / blocksPerSecond
}

function cancelRequest (wire, request) {
  // Cancelling makes the block available for other peers. If WebTorrent did that already,
  // doing it again would download the block twice.
  if (request.isReleased) request.callback = () => {}
  wire.cancel(request.piece, request.offset, request.length)
}
