#!/usr/bin/env node

/**
 * Downloads the Electron binary. Electron no longer does this when it is installed, but
 * only when it first runs. The codec pack needs the binary before that.
 *
 * Also replaces a binary that was built for the wrong CPU.
 */

const { execFileSync } = require('child_process')
const fs = require('fs')
const path = require('path')

const getTargetArch = require('./target-arch')

const electronDir = path.join(__dirname, '..', 'node_modules', 'electron')
const distDir = path.join(electronDir, 'dist')

function main () {
  if (process.env.ELECTRON_SKIP_BINARY_DOWNLOAD === '1') return

  const arch = getTargetArch()
  if (archMismatch(path.join(distDir, 'Electron.app/Contents/MacOS/Electron'), arch)) {
    fs.rmSync(distDir, { recursive: true, force: true })
  }

  // Does nothing if this version is already installed
  execFileSync(process.execPath, [path.join(electronDir, 'install.js')], {
    stdio: 'inherit',
    env: { ...process.env, ELECTRON_INSTALL_ARCH: arch, npm_config_arch: arch }
  })
}

// macOS only: detect a binary built for the wrong CPU (e.g. x64 Electron on Apple Silicon)
function archMismatch (binPath, arch) {
  if (process.platform !== 'darwin' || !fs.existsSync(binPath)) return false
  const out = execFileSync('file', ['-b', binPath], { encoding: 'utf8' })
  return !out.includes(arch === 'x64' ? 'x86_64' : arch)
}

main()
