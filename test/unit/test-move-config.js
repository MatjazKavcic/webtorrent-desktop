const fs = require('fs')
const os = require('os')
const path = require('path')
const test = require('tape')

const moveConfig = require('../../src/main/move-config')

function setup (t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'move-config-'))
  t.teardown(() => fs.rmSync(root, { recursive: true, force: true }))
  const write = (name, content) => {
    fs.mkdirSync(path.dirname(path.join(root, name)), { recursive: true })
    fs.writeFileSync(path.join(root, name), content)
  }
  const list = () => fs.readdirSync(root, { recursive: true })
    .filter(name => fs.statSync(path.join(root, name)).isFile())
    .map(name => name.replaceAll('\\', '/')).sort()
  const read = name => fs.readFileSync(path.join(root, name), 'utf8')
  return { write, list, read, move: () => moveConfig(path.join(root, 'old'), path.join(root, 'new')) }
}

test('move-config: moves only the files of the torrent list', t => {
  const { write, list, read, move } = setup(t)
  write('old/config.json', 'list')
  write('old/Torrents/a.torrent', 'a')
  write('old/Posters/a.jpg', 'a')
  write('old/Update.exe', 'installer')
  write('new.tmp/Torrents/b.torrent', 'left over from an earlier attempt')

  move()
  const expected = ['new/Posters/a.jpg', 'new/Torrents/a.torrent', 'new/config.json', 'old/Update.exe']
  t.deepEqual(list(), expected)
  t.equal(read('new/config.json'), 'list')

  move()
  t.deepEqual(list(), expected, 'nothing left to do')
  t.end()
})

test('move-config: never replaces a newer torrent list', t => {
  const { write, read, move } = setup(t)
  write('old/config.json', 'old list')
  write('new/config.json', 'new list')
  move()
  t.equal(read('new/config.json'), 'new list')
  t.equal(read('old/config.json'), 'old list')
  t.end()
})

test('move-config: keeps the old files if it fails', t => {
  const { write, list, move } = setup(t)
  write('old/config.json', 'list')
  write('old/Torrents/a.torrent', 'a')
  write('new/other', 'the folder is in use')
  t.throws(move)
  t.deepEqual(list().filter(name => !name.startsWith('new.tmp/')), ['new/other', 'old/Torrents/a.torrent', 'old/config.json'])
  t.end()
})
