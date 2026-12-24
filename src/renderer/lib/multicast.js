module.exports = { init, sendOnAllNetworks }

const dgram = require('dgram')
const os = require('os')

/**
 * Makes the libraries that search for cast devices do that on all networks. By default, the
 * system chooses one. With virtual machines (such as WSL on Windows) or a VPN, that often
 * isn't the network that the TV is in.
 */
function init () {
  const proto = dgram.Socket.prototype
  proto.send = sendOnAllNetworks(proto.send, getAddresses)
}

// Wraps the `send` function of a UDP socket. Only changes messages to multicast addresses.
function sendOnAllNetworks (send, getAddresses) {
  const queues = new WeakMap() // For each socket, resolves when it has sent everything

  return function (...args) {
    const callback = typeof args[args.length - 1] === 'function' ? args.pop() : null
    const address = args[args.length - 1]
    if (typeof address !== 'string' || !isMulticast(address)) {
      return callback ? send.call(this, ...args, callback) : send.apply(this, args)
    }

    // One at a time, since the network is a setting of the socket
    const queue = (queues.get(this) || Promise.resolve()).then(async () => {
      let error = new Error('Not connected to a network')
      let bytes
      for (const network of getAddresses()) {
        try {
          this.setMulticastInterface(network)
          bytes = await new Promise((resolve, reject) => {
            send.call(this, ...args, (err, bytes) => err ? reject(err) : resolve(bytes))
          })
          error = null
        } catch (err) {
          // Not every network supports this. It's only a problem if none of them does.
          if (error) error = err
        }
      }
      if (callback) callback(error, bytes)
    })
    queues.set(this, queue.catch(() => {})) // An error in the callback is still reported
  }
}

function isMulticast (address) {
  const firstByte = Number(address.split('.')[0])
  return firstByte >= 224 && firstByte <= 239
}

function getAddresses () {
  return Object.values(os.networkInterfaces()).flat()
    .filter(({ family, internal }) => family === 'IPv4' && !internal)
    .map(({ address }) => address)
}
