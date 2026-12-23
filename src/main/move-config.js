module.exports = moveConfig

const fs = require('fs')
const path = require('path')

const CONFIG_FILE = 'config.json'
const FOLDERS = ['Posters', 'Torrents']

/**
 * Moves the torrent list, settings, posters and torrent files to another folder, unless
 * that folder already has a torrent list. If it fails, everything stays where it was.
 */
function moveConfig (oldPath, newPath) {
  const oldFile = path.join(oldPath, CONFIG_FILE)
  const newFile = path.join(newPath, CONFIG_FILE)
  if (!fs.existsSync(oldFile) || fs.existsSync(newFile)) return

  // Copy instead of renaming, since the folders can be on different drives
  fs.mkdirSync(newPath, { recursive: true })
  for (const folder of FOLDERS) {
    const oldFolder = path.join(oldPath, folder)
    if (fs.existsSync(oldFolder)) fs.cpSync(oldFolder, path.join(newPath, folder), { recursive: true })
  }
  // The new folder is used as soon as it has this file, so it must come last and be complete
  fs.copyFileSync(oldFile, newFile + '.tmp')
  fs.renameSync(newFile + '.tmp', newFile)

  for (const name of [CONFIG_FILE, ...FOLDERS]) {
    try {
      fs.rmSync(path.join(oldPath, name), { recursive: true, force: true })
    } catch (err) {
      console.error('Could not remove the old %s: %s', name, err.message)
    }
  }
}
