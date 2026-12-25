import { z } from "@/lib/zod";

const cursorSchema = z.object({
  v: z.literal(1),
  timestamp: z.string().datetime(),
  id: z.string().min(1).max(128),
}).strict();

export type ApiCursor = z.infer<typeof cursorSchema>;

export function encodeCursor(timestamp: Date, id: string) {
  return Buffer.from(JSON.stringify({ v: 1, timestamp: timestamp.toISOString(), id }))
    .toString("base64url");
}

export function decodeCursor(value: string | undefined): ApiCursor | null {
  if (!value) return null;
  try {
    return cursorSchema.parse(JSON.parse(Buffer.from(value, "base64url").toString("utf8")));
  } catch {
    return null;
  }
}

/*
 * A second cursor shape for collections kept in an organiser-chosen order
 * (speakers: sortOrder, then id). Its own version number means a timestamp
 * cursor is refused here and an order cursor is refused by decodeCursor.
 */
const orderCursorSchema = z.object({
  v: z.literal(2),
  order: z.number().int().min(-2_147_483_648).max(2_147_483_647),
  id: z.string().min(1).max(128),
}).strict();

export type ApiOrderCursor = z.infer<typeof orderCursorSchema>;

export function encodeOrderCursor(order: number, id: string) {
  return Buffer.from(JSON.stringify({ v: 2, order, id })).toString("base64url");
}

export function decodeOrderCursor(value: string | undefined): ApiOrderCursor | null {
  if (!value) return null;
  try {
    return orderCursorSchema.parse(JSON.parse(Buffer.from(value, "base64url").toString("utf8")));
  } catch {
    return null;
  }
}
