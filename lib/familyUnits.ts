import "server-only";

import { Prisma, RsvpStatus } from "@prisma/client";
import { guestRegistration } from "@/lib/registrationKinds";
import { CHILD_KEY_PREFIX } from "@/lib/childRegistration";

/**
 * A family is a parent and the children they registered in the same form
 * (docs/FEATURES.md, "Registering children"): on a single event, the parent's
 * registration and every `child:<parentRsvpId>:<n>` registration pointing at
 * it; on an event group, the registrations at one event of a booking that
 * holds children (`Pass.isChild`). A family moves as one unit: it is promoted
 * from the waitlist, approved, declined and cancelled together, and is never
 * split across the last places. Legacy "Me and others" bookings (no child
 * passes) and everyone else are a unit of one.
 *
 * Every function here runs inside the caller's transaction, after it has
 * locked the Event (or EventInstance) row.
 */

export const familyMemberSelect = {
  id: true,
  eventId: true,
  eventInstanceId: true,
  status: true,
  checkInToken: true,
  scanCode: true,
  checkedInAt: true,
  attendeeKey: true,
  guardianRsvpId: true,
  guardianName: true,
  guardianEmail: true,
  guardianConsentAt: true,
  guardianConsentVersion: true,
  guestName: true,
  guestEmail: true,
  userId: true,
  createdAt: true,
  passId: true,
  isCrew: true,
  teamId: true,
  user: { select: { email: true, name: true } },
  pass: { select: { bookingId: true, isChild: true, sortOrder: true, name: true } },
} satisfies Prisma.RSVPSelect;

export type FamilyMember = Prisma.RSVPGetPayload<{ select: typeof familyMemberSelect }>;

export function isChildRow(row: { attendeeKey: string; pass?: { isChild: boolean } | null }): boolean {
  return row.attendeeKey.startsWith(CHILD_KEY_PREFIX) || row.pass?.isChild === true;
}

/** The person's display name: account name, the registration's name, or the pass name. */
export function memberName(row: { guestName: string | null; user?: { name: string | null } | null; pass?: { name: string } | null }): string {
  return row.user?.name?.trim() || row.guestName?.trim() || row.pass?.name?.trim() || "Guest";
}

/** Where a family's email goes: the parent's (or booking contact's) address. */
export function memberEmail(row: { guestEmail: string | null; guardianEmail?: string | null; user?: { email: string | null } | null }): string | null {
  return row.user?.email?.trim() || row.guestEmail || row.guardianEmail || null;
}

/** Parent first, then children in the order they were added. */
function familyOrder(a: FamilyMember, b: FamilyMember): number {
  if (a.pass && b.pass) return a.pass.sortOrder - b.pass.sortOrder;
  const childA = a.attendeeKey.startsWith(CHILD_KEY_PREFIX);
  const childB = b.attendeeKey.startsWith(CHILD_KEY_PREFIX);
  if (childA !== childB) return childA ? 1 : -1;
  return Number(a.attendeeKey.split(":").pop()) - Number(b.attendeeKey.split(":").pop()) || (a.id < b.id ? -1 : 1);
}

/** The grouping key of a registration: rows sharing it are one family at that event. */
export function familyKey(row: { id: string; attendeeKey: string; guardianRsvpId: string | null; pass?: { bookingId: string; isChild: boolean } | null }, bookingHasChildren: (bookingId: string) => boolean): string {
  if (row.pass) return bookingHasChildren(row.pass.bookingId) ? `booking:${row.pass.bookingId}` : `rsvp:${row.id}`;
  if (row.attendeeKey.startsWith(CHILD_KEY_PREFIX)) return `family:${row.guardianRsvpId ?? row.id}`;
  return `family:${row.id}`;
}

async function bookingsWithChildren(tx: Prisma.TransactionClient, bookingIds: string[]): Promise<Set<string>> {
  if (bookingIds.length === 0) return new Set();
  const rows = await tx.pass.findMany({ where: { bookingId: { in: [...new Set(bookingIds)] }, isChild: true }, select: { bookingId: true }, distinct: ["bookingId"] });
  return new Set(rows.map((row) => row.bookingId));
}

/**
 * Everyone in the family of `rsvpId` at the same event (the registration
 * itself included), parent first. One element for a registration outside a
 * family.
 */
export async function familyMembersTx(tx: Prisma.TransactionClient, rsvpId: string): Promise<FamilyMember[]> {
  const row = await tx.rSVP.findUnique({ where: { id: rsvpId }, select: familyMemberSelect });
  if (!row) return [];
  if (row.pass && row.eventId) {
    const withChildren = await bookingsWithChildren(tx, [row.pass.bookingId]);
    if (!withChildren.has(row.pass.bookingId)) return [row];
    const members = await tx.rSVP.findMany({ where: { eventId: row.eventId, pass: { bookingId: row.pass.bookingId } }, select: familyMemberSelect });
    return members.sort(familyOrder);
  }
  const root = row.attendeeKey.startsWith(CHILD_KEY_PREFIX) ? row.guardianRsvpId : row.id;
  if (!root) return [row];
  const members = await tx.rSVP.findMany({ where: { OR: [{ id: root }, { guardianRsvpId: root }] }, select: familyMemberSelect });
  return members.sort(familyOrder);
}

/**
 * The children that go with a parent's registration: on a single event the
 * registrations pointing at it; on an event group, the children's
 * registrations at the same event when this is the booking contact's.
 * Empty for a child, or anyone outside a family.
 */
export async function dependentChildrenTx(tx: Prisma.TransactionClient, rsvpId: string): Promise<FamilyMember[]> {
  const members = await familyMembersTx(tx, rsvpId);
  const self = members.find((member) => member.id === rsvpId);
  if (!self || isChildRow(self)) return [];
  if (self.pass && self.pass.sortOrder !== 0) return [];
  return members.filter((member) => member.id !== rsvpId && isChildRow(member));
}

/** Waitlisted (or other `status`) registrations of a target grouped into families, oldest family first. */
export async function waitingFamiliesTx(
  tx: Prisma.TransactionClient,
  target: { eventId: string } | { eventInstanceId: string },
  status: RsvpStatus = RsvpStatus.WAITLISTED,
): Promise<FamilyMember[][]> {
  const rows = await tx.rSVP.findMany({
    where: { ...target, status, ...guestRegistration },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    select: familyMemberSelect,
    take: 1000,
  });
  const withChildren = await bookingsWithChildren(tx, rows.flatMap((row) => (row.pass ? [row.pass.bookingId] : [])));
  const units = new Map<string, FamilyMember[]>();
  for (const row of rows) {
    const key = familyKey(row, (bookingId) => withChildren.has(bookingId));
    const unit = units.get(key);
    if (unit) unit.push(row);
    else units.set(key, [row]);
  }
  return [...units.values()].map((unit) => unit.sort(familyOrder));
}
