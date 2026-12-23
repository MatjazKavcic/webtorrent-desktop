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

// The CPU that the Electron binary is for. npm deletes this when it replaces Electron.
const ARCH_FILE = 'node_modules/electron/.installed-arch'

if (require.main === module) main()

module.exports = { isInstalled, isSupportedNode }

function main () {
  const { engines } = readJSON(ROOT, 'package.json')
  if (!isSupportedNode(process.versions.node, engines.node)) {
    console.error(`Node.js ${engines.node} is needed, but this is ${process.versions.node}.`)
    process.exit(1)
  }

  const arch = getTargetArch()
  if (process.argv.includes('--save-arch')) {
    fs.writeFileSync(path.join(ROOT, ARCH_FILE), arch)
  } else if (!isInstalled(ROOT, arch)) {
    console.log('Dependencies are missing or outdated. Installing them...')
    execSync('npm install', { cwd: ROOT, stdio: 'inherit' })
  }
}

function isInstalled (root, arch) {
  const pkg = readJSON(root, 'package.json')
  const { packages } = readJSON(root, 'package-lock.json')

  // Was package.json changed by hand?
  const isLocked = ['dependencies', 'devDependencies', 'optionalDependencies'].every(type => {
    return isSame(pkg[type], packages[''][type])
  })
  if (!isLocked) return false

  const hasPackages = Object.entries(packages).every(([location, { version, link, optional }]) => {
    if (!location.startsWith('node_modules/')) return true
    const installed = readJSON(root, `${location}/package.json`)
    // Optional packages are missing when they don't support this platform
    if (!installed) return Boolean(optional)
    return link || installed.version === version
  })
  if (!hasPackages) return false

  // The Electron binary is downloaded separately. path.txt exists when that is done.
  return fs.existsSync(path.join(root, 'node_modules/electron/path.txt')) &&
    readFile(root, ARCH_FILE) === arch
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
