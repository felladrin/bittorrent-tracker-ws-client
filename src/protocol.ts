/**
 * The webtorrent WebSocket tracker protocol: message shapes as discriminated
 * unions, plus the JSON decode step. Binary fields are binary strings (see
 * binary.ts); that encoding is part of the wire format, not an accident.
 */

export interface RtcOfferDescription {
  type: 'offer'
  sdp: string
}

export interface RtcAnswerDescription {
  type: 'answer'
  sdp: string
}

export type RtcSessionDescription =
  | RtcOfferDescription
  | RtcAnswerDescription

/** Caller-supplied announce fields; unknown keys pass through to the wire. */
export interface AnnounceOptions {
  event?: 'started' | 'completed' | 'stopped' | undefined
  numwant?: number | undefined
  uploaded?: number | undefined
  downloaded?: number | undefined
  left?: number | undefined
  [key: string]: unknown
}

export interface ScrapeOptions {
  /** One info hash (hex) or several; defaults to this client's info hash. */
  infoHash?: string | string[] | undefined
}

export interface OutgoingOffer {
  offer: RtcOfferDescription
  /** Binary string: the 20 offer-id bytes. */
  offer_id: string
}

export interface OutgoingAnnounce {
  action: 'announce'
  info_hash: string
  peer_id: string
  trackerid?: string | undefined
  event?: 'started' | 'completed' | 'stopped' | undefined
  offers?: OutgoingOffer[] | undefined
  to_peer_id?: string | undefined
  answer?: RtcAnswerDescription | undefined
  offer_id?: string | undefined
  [key: string]: unknown
}

export interface OutgoingScrape {
  action: 'scrape'
  info_hash: string | string[]
}

export interface AnnounceResponse {
  action: 'announce'
  info_hash?: string
  peer_id?: string
  interval?: number
  'min interval'?: number
  'tracker id'?: string
  'failure reason'?: string
  'warning message'?: string
  complete?: number
  incomplete?: number
  offer?: RtcOfferDescription
  answer?: RtcAnswerDescription
  offer_id?: string
  [key: string]: unknown
}

export interface ScrapeFileStats {
  complete?: number
  incomplete?: number
  downloaded?: number
  name?: string
  [key: string]: unknown
}

export interface ScrapeResponse {
  action: 'scrape'
  files?: Record<string, ScrapeFileStats>
  [key: string]: unknown
}

export interface UnknownResponse {
  action?: string
  [key: string]: unknown
}

export type IncomingMessage = AnnounceResponse | ScrapeResponse | UnknownResponse

/** `update` event payload: the announce response as received (the original
 * passed the whole message through, binary-string fields included), plus
 * the announce URL and the info hash as hex. */
export interface UpdateData {
  announce: string
  infoHash: string
  complete?: number
  incomplete?: number
  interval?: number
  'min interval'?: number
  'tracker id'?: string
  info_hash?: string
  peer_id?: string
  offer?: RtcSessionDescription
  answer?: RtcSessionDescription
  offer_id?: string
  [key: string]: unknown
}

/** `scrape` event payload: the per-hash stats plus URL and hex info hash. */
export interface ScrapeData extends ScrapeFileStats {
  announce: string
  infoHash: string
}

/** Parses an incoming frame; returns undefined when it is not a JSON object. */
export function decodeMessage(text: string): IncomingMessage | undefined {
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    return undefined
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return undefined
  }
  return parsed as IncomingMessage
}

export function isAnnounceResponse(message: IncomingMessage): message is AnnounceResponse {
  return message.action === 'announce'
}

export function isScrapeResponse(message: IncomingMessage): message is ScrapeResponse {
  return message.action === 'scrape'
}

/** Forms the `update` payload: faithful to `index.js:214-219`, the whole
 * announce response passes through (binary-string fields included) with the
 * hex info hash and announce URL added. */
export function toUpdateData(
  response: AnnounceResponse,
  announceUrl: string,
  infoHashHex: string,
): UpdateData {
  return { ...response, announce: announceUrl, infoHash: infoHashHex }
}
