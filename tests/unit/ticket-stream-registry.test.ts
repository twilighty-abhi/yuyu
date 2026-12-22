import { beforeEach, describe, expect, it, vi } from "vitest";
import { MAX_OPEN_TICKET_STREAMS, maxStreamsPerAddress, MAX_STREAMS_PER_TICKET, openTicketStream, ticketStreamCounts } from "@/lib/ticketStreamRegistry";

function resetRegistry() {
  delete (globalThis as Record<symbol, unknown>)[Symbol.for("yuyu.ticketStreams.registry")];
}

/** A stream as the route registers it: closing it frees its slot. */
function open(rsvpId: string, address: string) {
  const stream = { closed: false, refused: false, release: () => {} };
  const close = vi.fn(() => {
    stream.closed = true;
    stream.release();
  });
  const release = openTicketStream(rsvpId, address, close);
  if (release) stream.release = release;
  else stream.refused = true;
  return Object.assign(stream, { close });
}

/** The i-th of many client addresses, each below the per-address maximum. */
const addressFor = (i: number) => `10.${Math.floor(i / 250) % 250}.${i % 250}.1`;

beforeEach(resetRegistry);

describe("per-ticket limit", () => {
  it("leaves an attendee's phone and laptop alone", () => {
    const phone = open("rsvp_1", "198.51.100.1");
    const laptop = open("rsvp_1", "203.0.113.50");
    expect(phone.closed || laptop.closed).toBe(false);
    expect(ticketStreamCounts("rsvp_1")).toMatchObject({ total: 2, ticket: 2 });
  });

  it("replaces the oldest stream of a ticket once the ticket holds its maximum", () => {
    const streams = Array.from({ length: MAX_STREAMS_PER_TICKET }, () => open("rsvp_1", "198.51.100.1"));
    expect(streams.every((stream) => !stream.closed)).toBe(true);

    const next = open("rsvp_1", "198.51.100.1");
    expect(streams[0]!.close).toHaveBeenCalledTimes(1);
    expect(streams.slice(1).every((stream) => !stream.closed)).toBe(true);
    expect(next.closed).toBe(false);
    expect(ticketStreamCounts("rsvp_1").ticket).toBe(MAX_STREAMS_PER_TICKET);

    const afterThat = open("rsvp_1", "203.0.113.50");
    expect(streams[1]!.close).toHaveBeenCalledTimes(1);
    expect(afterThat.closed).toBe(false);
    expect(ticketStreamCounts("rsvp_1").ticket).toBe(MAX_STREAMS_PER_TICKET);
  });

  it("keeps one ticket at its maximum however many streams are requested", () => {
    for (let i = 0; i < 2_000; i += 1) open("rsvp_1", `198.51.100.${i % 9}`);
    expect(ticketStreamCounts("rsvp_1")).toMatchObject({ total: MAX_STREAMS_PER_TICKET, ticket: MAX_STREAMS_PER_TICKET });
    expect(open("rsvp_2", "203.0.113.50").closed).toBe(false);
  });

  it("does not let one ticket's streams replace another ticket's", () => {
    const mine = open("rsvp_mine", "198.51.100.1");
    for (let i = 0; i < MAX_STREAMS_PER_TICKET + 3; i += 1) open("rsvp_other", "198.51.100.1");
    expect(mine.closed).toBe(false);
  });
});

describe("per-address limit", () => {
  it("defaults to 200 streams, enough for a venue on one NAT address, and can be configured", () => {
    expect(maxStreamsPerAddress(undefined)).toBe(200);
    expect(maxStreamsPerAddress("500")).toBe(500);
    expect(maxStreamsPerAddress(" 50 ")).toBe(50);
    expect(maxStreamsPerAddress("9999")).toBe(MAX_OPEN_TICKET_STREAMS);
    for (const raw of ["", "0", "-1", "1.5", "abc", "12345", "0x10"]) expect(maxStreamsPerAddress(raw), raw).toBe(200);
  });

  it("refuses the next stream from an address that holds its maximum, without closing anything", () => {
    const streams = Array.from({ length: maxStreamsPerAddress() }, (_, i) => open(`rsvp_${i}`, "198.51.100.7"));
    expect(streams.every((stream) => !stream.closed && !stream.refused)).toBe(true);

    const extra = open("rsvp_extra", "198.51.100.7");
    expect(extra.refused).toBe(true);
    expect(streams.every((stream) => !stream.closed)).toBe(true);
    expect(ticketStreamCounts(undefined, "198.51.100.7").address).toBe(maxStreamsPerAddress());
    // Other addresses are not affected, and a freed slot can be used again.
    expect(open("rsvp_extra", "198.51.100.8").refused).toBe(false);
    streams[0]!.release();
    expect(open("rsvp_extra_2", "198.51.100.7").refused).toBe(false);
  });

  it("lets a ticket at its maximum reconnect from a full address, because its oldest stream gives way", () => {
    for (let i = 0; i < maxStreamsPerAddress() - MAX_STREAMS_PER_TICKET; i += 1) open(`rsvp_${i}`, "198.51.100.7");
    const mine = Array.from({ length: MAX_STREAMS_PER_TICKET }, () => open("rsvp_mine", "198.51.100.7"));
    expect(ticketStreamCounts(undefined, "198.51.100.7").address).toBe(maxStreamsPerAddress());
    const again = open("rsvp_mine", "198.51.100.7");
    expect(again.refused).toBe(false);
    expect(mine[0]!.closed).toBe(true);
    expect(ticketStreamCounts(undefined, "198.51.100.7").address).toBe(maxStreamsPerAddress());
  });
});

describe("process limit", () => {
  /** Many addresses, each with its own tickets, fill the process. */
  function fill() {
    const streams: Array<ReturnType<typeof open>> = [];
    for (let i = 0; i < MAX_OPEN_TICKET_STREAMS; i += 1) streams.push(open(`rsvp_heavy_${i}`, addressFor(i % (MAX_OPEN_TICKET_STREAMS / maxStreamsPerAddress()))));
    expect(streams.some((stream) => stream.refused)).toBe(false);
    return streams;
  }

  it("admits a new attendee when the process is full, at the expense of the busiest address", () => {
    const attendee = open("rsvp_attendee", "203.0.113.50");
    const heavy = fill();
    expect(attendee.closed).toBe(false);
    expect(ticketStreamCounts().total).toBe(MAX_OPEN_TICKET_STREAMS);

    const newcomer = open("rsvp_newcomer", "203.0.113.51");
    expect(newcomer.closed || newcomer.refused).toBe(false);
    expect(attendee.closed).toBe(false);
    expect(ticketStreamCounts().total).toBe(MAX_OPEN_TICKET_STREAMS);
    expect(heavy.filter((stream) => stream.closed)).toHaveLength(2);
  });

  it("keeps admitting attendees from other addresses while the process is full", () => {
    fill();
    const attendees = Array.from({ length: 500 }, (_, i) => open(`rsvp_attendee_${i}`, `203.0.113.${i % 250}`));
    expect(attendees.every((stream) => !stream.closed && !stream.refused)).toBe(true);
    expect(ticketStreamCounts().total).toBe(MAX_OPEN_TICKET_STREAMS);
  });
});

describe("slots", () => {
  it("are freed when a stream ends, and freeing twice is harmless", () => {
    const first = open("rsvp_1", "198.51.100.1");
    const second = open("rsvp_1", "198.51.100.1");
    first.release();
    first.release();
    expect(ticketStreamCounts("rsvp_1", "198.51.100.1")).toEqual({ total: 1, ticket: 1, address: 1 });
    second.close();
    expect(ticketStreamCounts("rsvp_1", "198.51.100.1")).toEqual({ total: 0, ticket: 0, address: 0 });
    for (let i = 0; i < MAX_STREAMS_PER_TICKET + 1; i += 1) open("rsvp_1", "198.51.100.1");
    expect(first.close).not.toHaveBeenCalled();
  });

  it("survive a close callback that throws", () => {
    for (let i = 0; i < MAX_STREAMS_PER_TICKET; i += 1) {
      openTicketStream("rsvp_1", "198.51.100.1", () => {
        throw new Error("already closed");
      });
    }
    expect(() => open("rsvp_1", "198.51.100.1")).not.toThrow();
    expect(ticketStreamCounts("rsvp_1").ticket).toBe(MAX_STREAMS_PER_TICKET);
  });
});
