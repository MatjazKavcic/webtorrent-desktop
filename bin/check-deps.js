#!/usr/bin/env node

/**
 * Makes sure the installed packages match this version of the app, and installs them if
 * not, for example after switching to another branch. Runs before `npm start`.
 *
 * Only uses Node.js itself, since there may be no packages yet.
 */

const { execSync } = require('child_process')
const fs = require('fs')
const path = require('path')

const getTargetArch = require('./target-arch')

const ROOT = path.join(__dirname, '..')

// What the packages were installed for. npm deletes this when it replaces Electron.
const TARGET_FILE = 'node_modules/electron/.installed-for'

if (require.main === module) main()

module.exports = { getTarget, isInstalled, isSupportedNode }

function main () {
  const { engines } = readJSON(ROOT, 'package.json')
  if (!isSupportedNode(process.versions.node, engines.node)) {
    console.error(`Node.js ${engines.node} is needed, but this is ${process.versions.node}.`)
    process.exit(1)
  }

  if (process.argv.includes('--save-target')) {
    fs.writeFileSync(path.join(ROOT, TARGET_FILE), getTarget(ROOT))
  } else if (!isInstalled(ROOT)) {
    console.log('Dependencies are missing or outdated. Installing them...')
    try {
      execSync('npm install', { cwd: ROOT, stdio: 'inherit' })
    } catch (err) {
      process.exit(1) // npm has already printed what went wrong
    }
  }
}

function isInstalled (root) {
  const pkg = readJSON(root, 'package.json')
  const needed = readJSON(root, 'package-lock.json')?.packages
  // npm writes this whenever it installs something
  const installed = readInstalled(root)
  if (!needed || !installed) return false

  // Was package.json changed by hand?
  const isLocked = ['dependencies', 'devDependencies', 'optionalDependencies'].every(type => {
    return isSame(pkg[type], needed[''][type])
  })
  if (!isLocked) return false

  // Packages of another version of the app can hide the right ones
  if (Object.keys(installed).some(location => !needed[location])) return false

  const hasPackages = Object.entries(needed).every(([location, { optional, ...expected }]) => {
    if (!location.startsWith('node_modules/')) return true
    const found = installed[location]
    // Optional packages are missing when they don't support this platform
    if (!found) return Boolean(optional)
    return ['version', 'resolved', 'integrity', 'link'].every(key => found[key] === expected[key]) &&
      fs.existsSync(path.join(root, location, 'package.json'))
  })
  if (!hasPackages) return false

  // The Electron binary is downloaded separately. path.txt exists when that is done.
  return fs.existsSync(path.join(root, 'node_modules/electron/path.txt')) &&
    readFile(root, TARGET_FILE) === getTarget(root)
}

function readInstalled (root) {
  try {
    return readJSON(root, 'node_modules/.package-lock.json')?.packages
  } catch (err) {
    return null // An interrupted install can leave a damaged file. npm can handle that.
  }
}

// The things that npm doesn't record
function getTarget (root) {
  const { overrides } = readJSON(root, 'package.json')
  return JSON.stringify({ platform: process.platform, arch: getTargetArch(), overrides })
}

function isSame (a = {}, b = {}) {
  const names = Object.keys(a)
  return names.length === Object.keys(b).length && names.every(name => a[name] === b[name])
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

// Returns null if the file doesn't exist
function readFile (root, name) {
  try {
    return fs.readFileSync(path.join(root, name), 'utf8')
  } catch (err) {
    if (err.code === 'ENOENT') return null
    throw err
  }
}

function readJSON (root, name) {
  return JSON.parse(readFile(root, name))
}
