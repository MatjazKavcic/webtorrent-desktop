/**
 * Gets the pieces that the player is waiting for as soon as possible, by choosing which
 * peer sends what. Needs the properties that webtorrent-patches.js adds to requests.
 */
const {
  BLOCK_BYTES, cancelRequest, getBlocksPerSecond, getSecondsForNext, getSortedRequests, isMuchSooner
} = require('./peer-speed')

module.exports = {
  cancelOtherRequests,
  rushPieces
}

// Check this often if another peer can send something sooner
const RUSH_INTERVAL = 200 // ms

// WebTorrent requests at most this much from a peer in advance, plus two blocks
const MAX_QUEUE_SECONDS = 1

// Peers send what they were asked for in order, which can take seconds. So when the viewer
// jumps to another position, cancel everything that isn't needed there. Otherwise, all peers
// would first finish the previous part of the video. Peers that have nothing that is needed
// there can go on.
// `ranges` has the pieces to keep: a list of { from, to }.
function cancelOtherRequests (torrent, ranges) {
  const missing = []
  for (const { from, to } of ranges) {
    for (let piece = from; piece <= to; piece++) {
      if (!torrent.bitfield.get(piece)) missing.push(piece)
    }
  }

  for (const wire of torrent.wires) {
    if (!missing.some(piece => wire.peerPieces.get(piece))) continue
    wire.requests
      .filter(({ piece }) => !ranges.some(({ from, to }) => piece >= from && piece <= to))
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
      .map(wire => createPeer(wire, firstPiece, lastPiece))
    for (let piece = firstPiece; piece <= lastPiece; piece++) {
      if (torrent.bitfield.get(piece)) continue
      const peersWithPiece = peers.filter(({ wire }) => wire.peerPieces.get(piece))
      requestFromWebSeeds(torrent, piece, peersWithPiece)
      requestFreeBlocks(torrent, piece, peersWithPiece)
      replaceSlowRequests(torrent, piece, peersWithPiece)
    }
  }
  rush()
  const interval = setInterval(rush, RUSH_INTERVAL)
  return () => clearInterval(interval)
}

function createPeer (wire, firstPiece, lastPiece) {
  const speed = wire.downloadSpeed()
  const blocksPerSecond = getBlocksPerSecond(wire)
  const { reqq } = wire.peerExtendedHandshake || {}
  const maxRequests = Math.min(
    2 + Math.ceil(MAX_QUEUE_SECONDS * speed / BLOCK_BYTES), // The same as in WebTorrent
    reqq > 0 ? reqq : Infinity
  )

  // What this peer was already asked for, by piece
  const requests = new Map()
  getSortedRequests(wire).forEach((request, i) => {
    const { piece } = request
    if (piece < firstPiece || piece > lastPiece) return
    if (!requests.has(piece)) requests.set(piece, [])
    requests.get(piece).push({ request, seconds: (i + 1) / blocksPerSecond })
  })
  return { wire, blocksPerSecond, maxRequests, requests }
}

// Gives web seeds as much of the piece as they can send in the same time as all peers together
// need for the rest
function requestFromWebSeeds (torrent, piece, peers) {
  const webSeeds = torrent.wires.filter(wire =>
    wire.type === 'webSeed' && !wire.destroyed && !wire.peerChoking && wire.peerPieces.get(piece))
  if (webSeeds.length === 0) return
  const totalSpeed = [...webSeeds, ...peers.map(({ wire }) => wire)]
    .reduce((sum, wire) => sum + wire.downloadSpeed(), 0)
  if (totalSpeed === 0) return

  const pieceState = torrent.pieces[piece]
  const { count } = pieceState.getLongestRow()
  for (const wire of webSeeds) {
    // See webtorrent-patches.js
    pieceState.maxRow = Math.floor(count * wire.downloadSpeed() / totalSpeed)
    if (pieceState.maxRow > 0) torrent._request(wire, piece, false)
  }
  pieceState.maxRow = null
}

function requestFreeBlocks (torrent, piece, peers) {
  for (;;) {
    const soonest = getSoonest(peers)
    // The request fails if there are no free blocks left
    if (!soonest || !torrent._request(soonest.wire, piece, false)) return
  }
}

function replaceSlowRequests (torrent, piece, peers) {
  if (!getSoonest(peers)) return
  const requests = peers.flatMap(peer =>
    (peer.requests.get(piece) || []).map(({ request, seconds }) => ({ peer, request, seconds })))
  requests.sort((a, b) => b.seconds - a.seconds)

  for (const { peer, request, seconds } of requests) {
    const soonest = getSoonest(peers)
    if (!soonest || soonest === peer || !isMuchSooner(getSeconds(soonest), seconds)) return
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
    if (!soonest || getSeconds(peer) < getSeconds(soonest)) soonest = peer
  }
  return soonest
}

function getSeconds ({ wire, blocksPerSecond }) {
  return getSecondsForNext(wire, blocksPerSecond)
}
