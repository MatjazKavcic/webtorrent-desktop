module.exports = moveConfig

const fs = require('fs')
const path = require('path')

const NAMES = ['config.json', 'Posters', 'Torrents']

/**
 * Moves the torrent list with its settings, posters and torrent files to a new folder,
 * unless that folder already has a torrent list. If it fails, they stay where they were.
 */
function moveConfig (oldPath, newPath) {
  const hasConfig = folder => fs.existsSync(path.join(folder, 'config.json'))
  if (!hasConfig(oldPath) || hasConfig(newPath)) return

  // Make a complete copy first, so that the new folder never has only some of the files
  const tempPath = newPath + '.tmp'
  fs.rmSync(tempPath, { recursive: true, force: true })
  fs.mkdirSync(tempPath)
  for (const name of NAMES) {
    const oldName = path.join(oldPath, name)
    if (fs.existsSync(oldName)) fs.cpSync(oldName, path.join(tempPath, name), { recursive: true })
  }
  fs.renameSync(tempPath, newPath)

  for (const name of NAMES) {
    try {
      fs.rmSync(path.join(oldPath, name), { recursive: true, force: true })
    } catch (err) {
      console.error('Could not remove the old %s: %s', name, err.message)
    }
  }
}
