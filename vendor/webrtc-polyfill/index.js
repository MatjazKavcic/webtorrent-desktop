// WebTorrent runs in a window, where Chromium provides WebRTC. The real package brings
// its own copy as a native module, which would also have to match the platform that the
// app is packaged for.
export const { RTCPeerConnection, RTCSessionDescription, RTCIceCandidate } = globalThis
