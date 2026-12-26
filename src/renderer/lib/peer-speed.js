/**
 * Estimates how soon peers can send something. Needs the properties that
 * webtorrent-patches.js adds to requests.
 */

// Peers send pieces in blocks of this size
const BLOCK_BYTES = 16 * 1024

// Get about this many blocks (1 MB) with each request to a web seed
const MAX_WEB_SEED_BLOCKS = 64

// Leave less than this many blocks to peers, if there are any
const MIN_WEB_SEED_BLOCKS = 16

module.exports = {
  BLOCK_BYTES,
  MAX_WEB_SEED_BLOCKS,
  MIN_WEB_SEED_BLOCKS,
  cancelRequest,
  getBlocksPerSecond,
  getExpectedBlocksPerSecond,
  getSecondsForNext,
  getSortedRequests,
  isMuchSooner
}

// So new peers have at least 0.2 seconds to send something, see isMuchSooner
const NEW_PEER_BLOCKS_PER_SECOND = 5

function getBlocksPerSecond (wire) {
  return Math.max(wire.downloadSpeed(), 1) / BLOCK_BYTES
}

// The same, but doesn't assume that a new peer is slow before it had the time to send something
function getExpectedBlocksPerSecond (wire, now = performance.now()) {
  if (wire.downloaded || wire.requests.length === 0) return getBlocksPerSecond(wire)
  // The longer it takes to send the first block, the slower it must be
  const waitingSince = Math.min(...wire.requests.map(({ sentAt }) => sentAt))
  return Math.min(NEW_PEER_BLOCKS_PER_SECOND, 1000 / (now - waitingSince))
}

// How long it takes until a peer sends a block that it's asked for now
function getSecondsForNext (wire, blocksPerSecond = getBlocksPerSecond(wire)) {
  return (wire.requests.length + 1) / blocksPerSecond
}

// Whether another peer is so much faster that it's worth to ask it instead. The first one
// may have sent part of the block already.
function isMuchSooner (seconds, thanSeconds) {
  return seconds * 2 + 0.2 < thanSeconds
}

// Peers send what they were asked for in this order
function getSortedRequests (wire) {
  return [...wire.requests].sort((a, b) => a.order - b.order)
}

// This also makes the block available for other peers
function cancelRequest (wire, { piece, offset, length }) {
  wire.cancel(piece, offset, length)
}
