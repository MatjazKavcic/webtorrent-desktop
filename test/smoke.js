/**
 * Starts the app, creates a torrent from a video, and checks that the video plays. Then
 * downloads it from the app with a second client, which only gets the magnet link.
 * Runs inside the main process: `electron -r ./test/smoke.js .`
 */
process.env.NODE_ENV = 'test' // Use a temporary config folder, see src/config.js

const { app, BrowserWindow } = require('electron')
const fs = require('fs')
const path = require('path')

const config = require('../src/config')

const VIDEO = path.join(__dirname, 'resources', 'monitor-test.mp4')
const TIMEOUT = 30 * 1000

if (!config.IS_TEST || config.IS_PRODUCTION) throw new Error('Must not use the real config')

fs.rmSync(config.CONFIG_PATH, { recursive: true, force: true })
fs.mkdirSync(config.DEFAULT_DOWNLOAD_PATH, { recursive: true })
app.setPath('userData', path.join(config.CONFIG_PATH, 'user-data'))

app.on('web-contents-created', (e, webContents) => {
  webContents.setAudioMuted(true)
  webContents.on('render-process-gone', (e, details) => finish(new Error(`Window crashed: ${details.reason}`)))
})

run().then(() => finish(), finish)

async function run () {
  await app.whenReady()
  const main = await waitFor('main window', () => findWindow('main.html'))
  const hidden = await waitFor('hidden window', () => findWindow('webtorrent.html'))
  await waitFor('WebTorrent', () => evaluate(hidden, '!!(window.client && client.torrents)'))
  await waitFor('app', () => evaluate(main, '!!(window.state && window.dispatch)'))
  console.log('ok - app started, uTP:', await evaluate(hidden, 'client.utp'))

  // The app adds its default trackers, even to private torrents. Don't announce this one.
  await evaluate(hidden, 'client.tracker = false; globalThis.WEBTORRENT_ANNOUNCE = []; 0')

  const options = {
    name: path.basename(VIDEO),
    path: path.dirname(VIDEO),
    files: [{ name: path.basename(VIDEO), path: VIDEO }],
    announce: [],
    private: true
  }
  await evaluate(main, `dispatch('createTorrent', ${JSON.stringify(options)}); 0`)
  const infoHash = await waitFor('torrent', () => evaluate(main, `
    state.saved.torrents.find(t => t.name === ${JSON.stringify(options.name)} && t.status === 'seeding')?.infoHash`))
  if (await evaluate(hidden, 'client.torrents[0].announce.length')) throw new Error('Torrent has trackers')
  console.log('ok - torrent created')

  await evaluate(main, `dispatch('playFile', '${infoHash}', 0); 0`)
  await waitFor('playback', () => evaluate(main, `
    document.querySelector('video:not(#preview)')?.currentTime > 0.5 && state.playing.location === 'local'`))
  console.log('ok - video plays')

  const downloadPath = path.join(config.CONFIG_PATH, 'magnet')
  await evaluate(hidden, `
    window.peer = new client.constructor({ dht: false, tracker: false, lsd: false, natUpnp: false, natPmp: false })
    peer.on('error', err => { window.peerError = err.stack })
    peer.add(client.torrents[0].magnetURI, { path: ${JSON.stringify(downloadPath)} })
      .on('infoHash', function () { this.addPeer('127.0.0.1:' + client.torrentPort) })
    0`)
  await waitFor('download', () => evaluate(hidden, 'peer.torrents[0].done')).catch(async err => {
    throw new Error(`${err.message} ${await evaluate(hidden, 'window.peerError')}`)
  })
  const downloaded = fs.readFileSync(path.join(downloadPath, options.name))
  if (!downloaded.equals(fs.readFileSync(VIDEO))) throw new Error('Downloaded file differs')
  console.log('ok - magnet link downloads')
}

function findWindow (page) {
  return BrowserWindow.getAllWindows().find(win => win.webContents.getURL().includes(page))
}

function evaluate (win, code) {
  return win.webContents.executeJavaScript(code, true)
}

async function waitFor (name, check) {
  const end = Date.now() + TIMEOUT
  while (Date.now() < end) {
    const result = await Promise.resolve().then(check).catch(() => null)
    if (result) return result
    await new Promise(resolve => setTimeout(resolve, 100))
  }
  throw new Error(`Timed out waiting for: ${name}`)
}

function finish (err) {
  if (err) console.error('not ok -', err)
  app.exit(err ? 1 : 0)
}
