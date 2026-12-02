/**
 * Byte-level conversions for the webtorrent WS tracker wire format.
 *
 * The protocol carries raw bytes (info hashes, peer ids, offer ids) as
 * "binary strings": strings whose char codes are the raw bytes (ISO-8859-1).
 * JSON.stringify then UTF-8 encodes them. That quirk is the protocol; every
 * webtorrent implementation does the same, so we reproduce it exactly.
 */

const HEX_RE = /^[\da-f]*$/i

/** Parses hex into raw bytes. Throws on odd length or non-hex characters. */
export function hexToBytes(hex: string): Uint8Array<ArrayBuffer> {
  const normalized = hex.toLowerCase()
  if (normalized.length % 2 !== 0 || !HEX_RE.test(normalized)) {
    throw new TypeError(`invalid hex string: ${JSON.stringify(hex)}`)
  }
  const bytes = new Uint8Array(normalized.length / 2)
  for (let i = 0; i < bytes.length; i++) {
    bytes[i] = Number.parseInt(normalized.slice(i * 2, i * 2 + 2), 16)
  }
  return bytes
}

/** Renders raw bytes as lowercase hex. */
export function bytesToHex(bytes: Uint8Array): string {
  let hex = ''
  for (const byte of bytes) hex += byte.toString(16).padStart(2, '0')
  return hex
}

/**
 * Raw bytes as a binary string (each char code is one byte).
 *
 * `fromCharCode` runs in chunks of 1024: it stays clear of the
 * argument-count limit while remaining allocation-light for the 20-byte
 * ids that dominate here.
 */
export function bytesToBin(bytes: Uint8Array): string {
  let bin = ''
  for (let i = 0; i < bytes.length; i += 1024) {
    bin += String.fromCharCode(...bytes.subarray(i, i + 1024))
  }
  return bin
}

/** Binary string (char codes as bytes) as raw bytes. */
export function binToBytes(bin: string): Uint8Array<ArrayBuffer> {
  const bytes = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i) & 0xff
  return bytes
}

/** Hex directly to a binary string, as the wire format needs. */
export function hexToBin(hex: string): string {
  return bytesToBin(hexToBytes(hex))
}

/** Binary string directly to hex, as incoming messages need. */
export function binToHex(bin: string): string {
  return bytesToHex(binToBytes(bin))
}

const encoder = new TextEncoder()
const decoder = new TextDecoder()

/** UTF-8 text to raw bytes. */
export function textToBytes(text: string): Uint8Array<ArrayBuffer> {
  return encoder.encode(text)
}

/** Raw bytes to UTF-8 text. */
export function bytesToText(bytes: Uint8Array): string {
  return decoder.decode(bytes)
}

/** Cryptographically random bytes. */
export function randomBytes(length: number): Uint8Array<ArrayBuffer> {
  return crypto.getRandomValues(new Uint8Array(length))
}

/** A fresh 20-byte peer-id-shaped random value, as hex. */
export function randomIdHex(): string {
  return bytesToHex(randomBytes(20))
}
