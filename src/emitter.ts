/**
 * A minimal typed event emitter, replacing the `events` package.
 *
 * Semantics follow Node's EventEmitter where it matters to this library:
 * once() self-removes before invoking, emit() copies the listener set so a
 * listener may safely unsubscribe during dispatch, and errors thrown by a
 * listener propagate to the caller of emit. There is no special 'error'
 * channel: this library never emits 'error' on Client, it surfaces failures
 * as 'warning'. addListener/removeListener exist as Node-compatible aliases
 * because real consumers (LinkedTimer) call removeListener.
 */

type Listener<Args extends readonly unknown[]> = (...args: Args) => void

interface Slot<Args extends readonly unknown[]> {
  fn: Listener<Args>
  once: boolean
}

export class Emitter<Events extends Record<string, readonly unknown[]>> {
  readonly #slots = new Map<keyof Events, Set<Slot<never>>>()

  on<K extends keyof Events>(event: K, listener: Listener<Events[K]>): this {
    return this.#add(event, listener, false)
  }

  addListener<K extends keyof Events>(
    event: K,
    listener: Listener<Events[K]>,
  ): this {
    return this.on(event, listener)
  }

  once<K extends keyof Events>(event: K, listener: Listener<Events[K]>): this {
    return this.#add(event, listener, true)
  }

  off<K extends keyof Events>(event: K, listener: Listener<Events[K]>): this {
    const slots = this.#slots.get(event)
    if (slots === undefined) return this
    for (const slot of slots) {
      if ((slot.fn as unknown) === (listener as unknown)) {
        slots.delete(slot)
        break
      }
    }
    return this
  }

  removeListener<K extends keyof Events>(
    event: K,
    listener: Listener<Events[K]>,
  ): this {
    return this.off(event, listener)
  }

  emit<K extends keyof Events>(event: K, ...args: Events[K]): boolean {
    const slots = this.#slots.get(event)
    if (slots === undefined || slots.size === 0) return false
    for (const slot of [...slots]) {
      if (slot.once) slots.delete(slot)
      ;(slot.fn as Listener<Events[K]>)(...args)
    }
    return true
  }

  removeAllListeners(event?: keyof Events): this {
    if (event === undefined) this.#slots.clear()
    else this.#slots.delete(event)
    return this
  }

  listenerCount(event: keyof Events): number {
    return this.#slots.get(event)?.size ?? 0
  }

  #add<K extends keyof Events>(
    event: K,
    listener: Listener<Events[K]>,
    once: boolean,
  ): this {
    let slots = this.#slots.get(event)
    if (slots === undefined) {
      slots = new Set()
      this.#slots.set(event, slots)
    }
    slots.add({ fn: listener, once } as Slot<never>)
    return this
  }
}
