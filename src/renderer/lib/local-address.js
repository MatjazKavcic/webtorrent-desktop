module.exports = getLocalAddress

const dgram = require('dgram')

/**
 * Finds the address that another device on the network can reach this computer at.
 * With a VPN or virtual machines, a computer has several addresses, and most of them don't
 * work for a TV in the local network.
 *
 * Calls back with null if there is no connection to the host.
 */
function getLocalAddress (host, cb) {
  const socket = dgram.createSocket('udp4')
  // Depending on what fails, this gets an event or an error in the callback
  socket.once('error', () => done(null))
  // This sends nothing. It only makes the system choose the network to use.
  socket.connect(9, host, err => done(err ? null : socket.address().address))

  let isDone = false
  function done (address) {
    if (isDone) return
    isDone = true
    socket.close()
    cb(address)
  }
}
