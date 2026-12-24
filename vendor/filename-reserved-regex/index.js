/* eslint-disable no-control-regex */

// WebTorrent removes these characters from the names of the files it writes. The real
// package always matches what Windows reserves. Elsewhere that would change names for no
// reason, and files downloaded by earlier versions of the app wouldn't be found anymore.
export default function filenameReservedRegex () {
  return process.platform === 'win32'
    ? /[<>:"/\\|?*\u0000-\u001F]/g
    : /[/\u0000]/g
}
