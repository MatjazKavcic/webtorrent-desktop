module.exports = moveConfig

const fs = require('fs')
const path = require('path')

const NAMES = ['config.json', 'Posters', 'Torrents']

/**
 * Moves the torrent list with its settings, posters and torrent files to a new folder,
 * unless that folder already has a torrent list. If it fails, they stay where they were.
 */
function moveConfig (oldPath, newPath) {
  // Unlike `existsSync`, this throws if a file exists but can't be accessed
  const exists = (...names) => fs.statSync(path.join(...names), { throwIfNoEntry: false })
  if (!exists(oldPath, 'config.json') || exists(newPath, 'config.json')) return
  if (exists(newPath)) throw new Error(`${newPath} already exists`)

  // Make a complete copy first, so that the new folder never has only some of the files
  const tempPath = fs.mkdtempSync(newPath + '.tmp-')
  const copied = []
  try {
    for (const name of NAMES) {
      if (!exists(oldPath, name)) continue
      fs.cpSync(path.join(oldPath, name), path.join(tempPath, name), { recursive: true })
      copied.push(name)
    }
    fs.renameSync(tempPath, newPath)
  } catch (err) {
    fs.rmSync(tempPath, { recursive: true, force: true })
    throw err
  }

  for (const name of copied) {
    try {
      fs.rmSync(path.join(oldPath, name), { recursive: true, force: true })
    } catch (err) {
      console.error('Could not remove the old %s: %s', name, err.message)
    }
  }
}
