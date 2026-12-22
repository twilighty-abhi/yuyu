import "server-only";

/**
 * Accounting for open live ticket streams (`/api/ticket/:token/events`) in
 * this process. A stream stays open for up to ten minutes, so the number that
 * can be open at once has to be bounded, and the bound must not be something
 * a few clients can use up for everyone else:
 *
 * - One ticket holds at most `MAX_STREAMS_PER_TICKET` streams. A further one
 *   replaces the oldest, which is most likely a connection the device has
 *   already abandoned. An attendee with the ticket open on a phone and a
 *   laptop uses two.
 * - One client address holds at most `maxStreamsPerAddress()` streams (200
 *   unless `TICKET_STREAMS_PER_ADDRESS` says otherwise), sized for a venue
 *   whose attendees share one NAT address. A further one is refused (the
 *   route answers 429) rather than replacing another attendee's stream on the
 *   same network; the refused ticket page falls back to its status check,
 *   which backs off on 429.
 * - When the process is full, a new stream replaces the oldest stream of the
 *   client address that holds the most. Addresses that hold many streams give
 *   way first, so they cannot keep others out.
 *
 * A replaced stream is closed without a message; the ticket page reconnects
 * or falls back to its status check, so no check-in is missed.
 */
export const MAX_OPEN_TICKET_STREAMS = 5_000;
export const MAX_STREAMS_PER_TICKET = 4;
export const DEFAULT_STREAMS_PER_ADDRESS = 200;

/** `TICKET_STREAMS_PER_ADDRESS`: a whole number from 1 to the process limit; anything else gives the default. */
export function maxStreamsPerAddress(raw: string | undefined = process.env.TICKET_STREAMS_PER_ADDRESS): number {
  const value = raw?.trim() ?? "";
  if (!/^[1-9]\d{0,3}$/.test(value)) return DEFAULT_STREAMS_PER_ADDRESS;
  return Math.min(Number(value), MAX_OPEN_TICKET_STREAMS);
}

type OpenStream = { rsvpId: string; address: string; close: () => void };

type Registry = {
  /** Insertion order is age: the first entry of every set is its oldest stream. */
  all: Set<OpenStream>;
  byTicket: Map<string, Set<OpenStream>>;
  byAddress: Map<string, Set<OpenStream>>;
};

// One registry per process, shared across Next.js bundles.
const REGISTRY_KEY = Symbol.for("yuyu.ticketStreams.registry");

function registry(): Registry {
  const g = globalThis as typeof globalThis & { [REGISTRY_KEY]?: Registry };
  g[REGISTRY_KEY] ??= { all: new Set(), byTicket: new Map(), byAddress: new Map() };
  return g[REGISTRY_KEY];
}

function addTo(index: Map<string, Set<OpenStream>>, key: string, stream: OpenStream) {
  const set = index.get(key);
  if (set) set.add(stream);
  else index.set(key, new Set([stream]));
}

function removeFrom(index: Map<string, Set<OpenStream>>, key: string, stream: OpenStream) {
  const set = index.get(key);
  if (!set) return;
  set.delete(stream);
  if (set.size === 0) index.delete(key);
}

function release(stream: OpenStream) {
  const r = registry();
  if (!r.all.delete(stream)) return;
  removeFrom(r.byTicket, stream.rsvpId, stream);
  removeFrom(r.byAddress, stream.address, stream);
}

function oldest(set: Set<OpenStream> | undefined): OpenStream | undefined {
  return set?.values().next().value;
}

function replace(stream: OpenStream | undefined) {
  if (!stream) return;
  release(stream);
  try {
    stream.close();
  } catch {
    // The stream is already gone; its slot has been released above.
  }
}

/** The oldest stream of the address with the most open streams. */
function oldestOfBusiestAddress(r: Registry): OpenStream | undefined {
  let busiest: Set<OpenStream> | undefined;
  for (const set of r.byAddress.values()) if (!busiest || set.size > busiest.size) busiest = set;
  return oldest(busiest) ?? oldest(r.all);
}

/**
 * Register a stream that is about to open, closing older ones where a limit
 * is reached. `close` must end the stream and may be called at most once from
 * here. Returns the function that frees the slot; call it when the stream
 * ends for any reason (calling it twice is harmless). Returns null, changing
 * nothing, when the client address already holds its maximum.
 */
export function openTicketStream(rsvpId: string, address: string, close: () => void): (() => void) | null {
  const r = registry();
  // Replacing this ticket's oldest stream frees an address slot only if that
  // stream came from the same address.
  const ticketStreams = r.byTicket.get(rsvpId);
  const ticketOldest = ticketStreams && ticketStreams.size >= MAX_STREAMS_PER_TICKET ? oldest(ticketStreams) : undefined;
  const addressStreams = (r.byAddress.get(address)?.size ?? 0) - (ticketOldest?.address === address ? 1 : 0);
  if (addressStreams >= maxStreamsPerAddress()) return null;

  for (let streams = r.byTicket.get(rsvpId); streams && streams.size >= MAX_STREAMS_PER_TICKET; streams = r.byTicket.get(rsvpId)) {
    replace(oldest(streams));
  }
  while (r.all.size >= MAX_OPEN_TICKET_STREAMS) replace(oldestOfBusiestAddress(r));

  const stream: OpenStream = { rsvpId, address, close };
  r.all.add(stream);
  addTo(r.byTicket, rsvpId, stream);
  addTo(r.byAddress, address, stream);
  return () => release(stream);
}

/** Open streams in this process: total, for one ticket, for one address. */
export function ticketStreamCounts(rsvpId?: string, address?: string) {
  const r = registry();
  return {
    total: r.all.size,
    ticket: rsvpId === undefined ? 0 : r.byTicket.get(rsvpId)?.size ?? 0,
    address: address === undefined ? 0 : r.byAddress.get(address)?.size ?? 0,
  };
}
