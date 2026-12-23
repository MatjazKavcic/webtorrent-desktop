/**
 * HTTP server for the files of a single torrent, at /<file index>/<anything>. Supports
 * range requests, so players can seek.
 *
 * WebTorrent comes with a server too, but that one serves (and lists) every torrent of
 * the client. Ours has to be reachable from the local network for casting, so it must
 * only share what is being played.
 */
module.exports = createTorrentServer

const http = require('http')
const mime = require('mime').default
const { pipeline } = require('stream')

const { createFileStream } = require('./torrent-stream')

/**
 * @param {Torrent} torrent
 * @param {Object=} opts
 * @param {boolean=} opts.background see createFileStream
 */
function createTorrentServer (torrent, opts = {}) {
  const server = http.createServer(onRequest)

  server.destroy = () => {
    torrent.removeListener('close', server.destroy)
    server.close()
    server.closeAllConnections()
  }
  torrent.once('close', server.destroy)

  return server

  function onRequest (req, res) {
    const url = new URL(req.url, 'http://localhost')

    if (req.headers.origin) {
      res.setHeader('Access-Control-Allow-Origin', req.headers.origin)
    }
    res.setHeader('X-Content-Type-Options', 'nosniff')
    res.setHeader('Content-Security-Policy',
      "base-uri 'none'; default-src 'none'; frame-ancestors 'none'; form-action 'none';")

    // CORS preflight, needed for the Range header
    if (req.method === 'OPTIONS' && req.headers.origin) {
      res.setHeader('Access-Control-Max-Age', '600')
      res.setHeader('Access-Control-Allow-Methods', 'GET,HEAD')
      if (req.headers['access-control-request-headers']) {
        res.setHeader('Access-Control-Allow-Headers',
          req.headers['access-control-request-headers'])
      }
      return end(res, 204)
    }

    if (req.method !== 'GET' && req.method !== 'HEAD') return end(res, 405)

    const index = url.pathname.split('/')[1]
    const file = /^\d+$/.test(index) && torrent.files[index]
    if (!file) return end(res, 404)

    serveFile(req, res, file, opts.background || url.searchParams.has('background'))
  }
}

function serveFile (req, res, file, background) {
  res.setHeader('Accept-Ranges', 'bytes')
  // Not `file.type`: WebTorrent doesn't know many video formats, such as .mkv
  res.setHeader('Content-Type', mime.getType(file.name) || 'application/octet-stream')
  res.setHeader('Content-Disposition', `inline; filename*=UTF-8''${encodeRFC5987(file.name)}`)

  // Support DLNA streaming
  res.setHeader('transferMode.dlna.org', 'Streaming')
  res.setHeader('contentFeatures.dlna.org',
    'DLNA.ORG_OP=01;DLNA.ORG_CI=0;DLNA.ORG_FLAGS=01700000000000000000000000000000')

  let range = parseRange(req.headers.range, file.length)
  if (range === 'unsatisfiable') {
    res.setHeader('Content-Range', `bytes */${file.length}`)
    return end(res, 416)
  }
  if (range) {
    res.statusCode = 206
    res.setHeader('Content-Range', `bytes ${range.start}-${range.end}/${file.length}`)
  } else {
    range = { start: 0, end: file.length - 1 }
  }
  res.setHeader('Content-Length', range.end - range.start + 1)

  if (req.method === 'HEAD' || file.length === 0) return res.end()

  pipeline(createFileStream(file, { ...range, background }), res, err => {
    // Players close the connection all the time, for example to seek
    if (err && err.code !== 'ERR_STREAM_PREMATURE_CLOSE') console.error(err)
  })
}

/**
 * Parse a Range header. Only the first range is used.
 * @returns {{start: number, end: number}|'unsatisfiable'|null} null to send everything
 */
function parseRange (header, length) {
  const match = /^bytes=(\d*)-(\d*)/.exec(header || '')
  if (!match || (!match[1] && !match[2])) return null

  let start = Number(match[1])
  let end = match[2] ? Number(match[2]) : length - 1
  if (!match[1]) { // The last n bytes
    start = Math.max(length - Number(match[2]), 0)
    end = length - 1
  }
  end = Math.min(end, length - 1)
  return start > end ? 'unsatisfiable' : { start, end }
}

function end (res, statusCode) {
  res.statusCode = statusCode
  res.end()
}

function encodeRFC5987 (str) {
  return encodeURIComponent(str)
    .replace(/['()*]/g, c => '%' + c.charCodeAt(0).toString(16).toUpperCase())
}
