const { execSync } = require('child_process')

/**
 * Returns the CPU architecture to install Electron for. Makes the same choice as
 * Electron's own install.js, so that the codec pack always matches it.
 */
module.exports = function getTargetArch () {
  const arch = process.env.ELECTRON_INSTALL_ARCH || process.env.npm_config_arch
  if (arch) return arch
  return process.platform === 'darwin' && process.arch === 'x64' && isTranslated()
    ? 'arm64'
    : process.arch
}

// Is this an x64 version of Node.js on Apple Silicon?
function isTranslated () {
  try {
    return execSync('sysctl -in sysctl.proc_translated', { encoding: 'utf8' }).trim() === '1'
  } catch (err) {
    return false
  }
}
