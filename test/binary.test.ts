import { test } from 'node:test'
import assert from 'node:assert/strict'

import {
  binToBytes,
  binToHex,
  bytesToBin,
  bytesToHex,
  hexToBin,
  hexToBytes,
  randomBytes,
  randomIdHex,
  textToBytes,
  bytesToText,
} from '../src/binary.ts'

test('hex round-trip', () => {
  const hex = '0123456789abcdefABCDEF00'
  assert.equal(bytesToHex(hexToBytes(hex)), hex.toLowerCase())
})

test('hexToBytes rejects odd length and non-hex', () => {
  assert.throws(() => hexToBytes('0a1'), TypeError)
  assert.throws(() => hexToBytes('zz'), TypeError)
})

test('binary strings round-trip including high bytes', () => {
  const bytes = Uint8Array.from([0x00, 0x20, 0x7f, 0x80, 0xff, 0xa7])
  const bin = bytesToBin(bytes)
  assert.equal(bin.length, bytes.length)
  assert.deepEqual(binToBytes(bin), bytes)
})

test('hexToBin and binToHex compose', () => {
  const hex = 'ff00aa'
  assert.equal(binToHex(hexToBin(hex)), hex)
})

test('hexToBin maps each byte to the matching char code', () => {
  assert.equal(hexToBin('ff00'), '\u00ff\u0000')
})

test('utf-8 text round-trip', () => {
  const text = 'ação ✓'
  assert.equal(bytesToText(textToBytes(text)), text)
})

test('randomBytes length and randomness', () => {
  const a = randomBytes(20)
  const b = randomBytes(20)
  assert.equal(a.length, 20)
  assert.notEqual(bytesToHex(a), bytesToHex(b))
})

test('randomIdHex is 40 hex chars', () => {
  assert.match(randomIdHex(), /^[\da-f]{40}$/)
})
