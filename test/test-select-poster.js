const test = require('tape')

const fs = require('fs')
const path = require('path')

const torrentPoster = require('../build/renderer/lib/torrent-poster')

test("get cover from: 'wiredCd.torrent'", async (t) => {
  const { default: WebTorrent } = await import('webtorrent')
  const client = new WebTorrent()
  t.teardown(() => client.destroy())

  const torrentPath = path.join(__dirname, '..', 'static', 'wiredCd.torrent')
  const torrent = await new Promise(resolve => client.add(fs.readFileSync(torrentPath), resolve))
  const extension = await new Promise((resolve, reject) => {
    torrentPoster(torrent, (err, buf, extension) => err ? reject(err) : resolve(extension))
  })
  t.equals(extension, '.jpg')
})
