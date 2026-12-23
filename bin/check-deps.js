#!/usr/bin/env node

/**
 * Makes sure the installed packages match this version of the app, and installs them if
 * not, for example after switching to another branch. Runs before `npm start`.
 *
 * Only uses Node.js itself, since there may be no packages yet.
 */

const { execSync } = require('child_process')
const crypto = require('crypto')
const fs = require('fs')
const path = require('path')

const ROOT = path.join(__dirname, '..')
const STAMP_PATH = path.join(ROOT, 'node_modules', '.installed-deps')

if (require.main === module) main()

module.exports = { isSupportedNode }

function main () {
  const { engines } = readJSON('package.json')
  if (!isSupportedNode(process.versions.node, engines.node)) {
    console.error(`Node.js ${engines.node} is needed, but this is ${process.versions.node}.`)
    process.exit(1)
  }

  if (process.argv.includes('--save')) return save()
  if (isInstalled()) return

  console.log('Dependencies are missing or outdated. Installing them...')
  execSync('npm install', { cwd: ROOT, stdio: 'inherit' })
  save() // npm may have updated package-lock.json after the postinstall script ran
}

function isInstalled () {
  // The Electron binary is downloaded separately
  return fs.existsSync(path.join(ROOT, 'node_modules', 'electron', 'path.txt')) &&
    fs.existsSync(STAMP_PATH) && fs.readFileSync(STAMP_PATH, 'utf8') === getStamp()
}

function save () {
  fs.writeFileSync(STAMP_PATH, getStamp())
}

// Changes when other packages are needed. Some are different for each platform.
function getStamp () {
  const { dependencies, devDependencies, optionalDependencies, overrides } = readJSON('package.json')
  const needed = [
    process.platform, process.arch,
    dependencies, devDependencies, optionalDependencies, overrides,
    readJSON('package-lock.json')
  ]
  return crypto.createHash('sha256').update(JSON.stringify(needed)).digest('hex')
}

// Supports the two kinds of ranges in package.json: ^1.2.3 and >=1.2.3
function isSupportedNode (version, range) {
  const [major, minor, patch] = version.split('.').map(Number)
  return range.split('||').some(part => {
    const [, operator, ...numbers] = part.trim().match(/^(\^|>=)(\d+)\.(\d+)\.(\d+)$/)
    const [minMajor, minMinor, minPatch] = numbers.map(Number)
    if (major !== minMajor) return operator === '>=' && major > minMajor
    return minor > minMinor || (minor === minMinor && patch >= minPatch)
  })
}

function readJSON (name) {
  return JSON.parse(fs.readFileSync(path.join(ROOT, name), 'utf8'))
}
