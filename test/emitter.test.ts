import { test } from 'node:test'
import assert from 'node:assert/strict'

import { Emitter } from '../src/emitter.ts'

type Events = { ping: [n: number]; pong: [] }

test('on/emit passes arguments and returns whether listeners ran', () => {
  const emitter = new Emitter<Events>()
  const seen: number[] = []
  assert.equal(emitter.emit('ping', 1), false)
  emitter.on('ping', (n) => seen.push(n))
  assert.equal(emitter.emit('ping', 2), true)
  assert.deepEqual(seen, [2])
})

test('once fires once and self-removes before invoking', () => {
  const emitter = new Emitter<Events>()
  let count = 0
  emitter.once('pong', () => {
    count += 1
  })
  emitter.emit('pong')
  emitter.emit('pong')
  assert.equal(count, 1)
  assert.equal(emitter.listenerCount('pong'), 0)
})

test('off removes a listener; aliases addListener/removeListener work', () => {
  const emitter = new Emitter<Events>()
  let count = 0
  const listener = (): void => {
    count += 1
  }
  emitter.addListener('pong', listener)
  emitter.emit('pong')
  emitter.removeListener('pong', listener)
  emitter.emit('pong')
  assert.equal(count, 1)
  emitter.on('pong', listener)
  emitter.off('pong', listener)
  emitter.emit('pong')
  assert.equal(count, 1)
})

test('removeAllListeners clears one event or all', () => {
  const emitter = new Emitter<Events>()
  emitter.on('ping', () => {})
  emitter.on('pong', () => {})
  emitter.removeAllListeners('ping')
  assert.equal(emitter.listenerCount('ping'), 0)
  assert.equal(emitter.listenerCount('pong'), 1)
  emitter.removeAllListeners()
  assert.equal(emitter.listenerCount('pong'), 0)
})

/** A listener unsubscribed during emit is still invoked (Node semantics);
 * afterwards only the removing listener remains. */
test('a listener unsubscribed during emit is still invoked (Node semantics)', () => {
  const emitter = new Emitter<Events>()
  let secondCalled = false
  const second = (): void => {
    secondCalled = true
  }
  emitter.on('pong', () => {
    emitter.off('pong', second)
  })
  emitter.on('pong', second)
  emitter.emit('pong')
  assert.equal(secondCalled, true)
  assert.equal(emitter.listenerCount('pong'), 1)
})
