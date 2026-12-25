import "server-only";

import Redis from "ioredis";
import { REDIS_FAIL_FAST_OPTIONS } from "@/lib/redisOptions";
import { FORM_STEPS, emptyFormCounts, type FieldDelta, type FormCounts, type FormDelta } from "@/lib/formAnalytics/normalize";

/*
 * Short-lived counters for registration form use, between the request that
 * counts a step and the scheduler pass that adds it to PostgreSQL (flush.ts).
 * The same shape as lib/pageAnalytics/store.ts: Redis in production, so every
 * replica adds to the same counters, and an in-process map without Redis
 * (development and tests). Counts are signed: a withdrawn "left the form"
 * report subtracts what it added. There is no visitor hash or salt here.
 */

/**
 * Whose form the counters belong to: an event's own registration form, or an
 * event group's form (docs/EVENT_GROUPS.md, "Registration form"). Each scope
 * has its own store, with its own Redis keys, so ids never mix.
 */
export type FormScope = "event" | "group";

export type PendingFormPair = {
  day: string;
  /** The event id, or in the "group" store the event group id. */
  eventId: string;
  /** Signed changes since the last pass. */
  counts: FormCounts;
  /** Stored field key → signed changes to last-touched, furthest and blocked. */
  fields: Map<string, FieldDelta>;
};

export type FormCounterStore = {
  add(day: string, eventId: string, delta: FormDelta): Promise<void>;
  /** Removes and returns up to `limit` event-days with something to add. */
  take(limit: number): Promise<PendingFormPair[]>;
  /** Puts an event-day back after its database write failed. */
  restore(pair: PendingFormPair): Promise<void>;
};

/** Counters outlive a missed scheduler pass by far, then expire. */
const COUNTER_TTL_SECONDS = 3 * 24 * 3600;
const PREFIXES: Record<FormScope, string> = { event: "yuyu:fa:", group: "yuyu:fga:" };
const FIELD_PARTS = ["l", "x", "b"] as const;

function redisKeys(scope: FormScope) {
  const prefix = PREFIXES[scope];
  return {
    dirty: `${prefix}dirty`,
    counts: (day: string, eventId: string) => `${prefix}c:${day}:${eventId}`,
    fields: (day: string, eventId: string) => `${prefix}f:${day}:${eventId}`,
  };
}

/** A signed whole number from Redis, 0 for anything else. */
export const toSignedInt = (value: string | undefined) => {
  const number = Number.parseInt(value ?? "0", 10);
  return Number.isSafeInteger(number) ? number : 0;
};

function isEmpty(delta: { counts: Partial<FormCounts>; fields: Map<string, FieldDelta> }) {
  return FORM_STEPS.every((step) => !delta.counts[step]) && [...delta.fields.values()].every((value) => !value.l && !value.x && !value.b);
}

/** Field hash entries "<key>:<part>"; a stored key never contains ":". */
export function parseFieldHash(hash: Record<string, string>): Map<string, FieldDelta> {
  const fields = new Map<string, FieldDelta>();
  for (const [name, raw] of Object.entries(hash)) {
    const split = name.lastIndexOf(":");
    const fieldKey = name.slice(0, split);
    const part = name.slice(split + 1) as (typeof FIELD_PARTS)[number];
    if (split <= 0 || !FIELD_PARTS.includes(part)) continue;
    const entry = fields.get(fieldKey) ?? { l: 0, x: 0, b: 0 };
    entry[part] += toSignedInt(raw);
    fields.set(fieldKey, entry);
  }
  return fields;
}

function redisStore(client: Redis, scope: FormScope = "event"): FormCounterStore {
  const key = redisKeys(scope);
  const DIRTY = key.dirty;
  const run = async (multi: ReturnType<Redis["multi"]>) => {
    const replies = await multi.exec();
    const failed = replies?.find(([error]) => error)?.[0];
    if (!replies || failed) throw failed ?? new Error("no reply");
    return replies.map(([, value]) => value);
  };
  const write = async (day: string, eventId: string, delta: { counts: Partial<FormCounts>; fields: Map<string, FieldDelta> }) => {
    if (isEmpty(delta)) return;
    const counts = key.counts(day, eventId);
    const fields = key.fields(day, eventId);
    const multi = client.multi();
    for (const step of FORM_STEPS) if (delta.counts[step]) multi.hincrby(counts, step, delta.counts[step]!);
    for (const [fieldKey, value] of delta.fields) for (const part of FIELD_PARTS) if (value[part]) multi.hincrby(fields, `${fieldKey}:${part}`, value[part]);
    multi.expire(counts, COUNTER_TTL_SECONDS).expire(fields, COUNTER_TTL_SECONDS).sadd(DIRTY, `${day}:${eventId}`);
    await run(multi);
  };
  return {
    add: write,
    async take(limit) {
      const members = ((await client.spop(DIRTY, limit)) ?? []) as string[];
      const pairs: PendingFormPair[] = [];
      for (const member of members) {
        const [day, eventId] = member.split(":");
        if (!day || !eventId) continue;
        const [counts, fields] = (await run(
          client.multi().hgetall(key.counts(day, eventId)).hgetall(key.fields(day, eventId)).del(key.counts(day, eventId), key.fields(day, eventId)),
        )) as [Record<string, string>, Record<string, string>, number];
        const parsed = emptyFormCounts();
        for (const step of FORM_STEPS) parsed[step] = toSignedInt(counts[step]);
        pairs.push({ day, eventId, counts: parsed, fields: parseFieldHash(fields) });
      }
      return pairs;
    },
    async restore(pair) {
      await write(pair.day, pair.eventId, pair);
    },
  };
}

/** For development and tests without Redis: one process's counters. */
export function memoryStore(state: Map<string, PendingFormPair> = new Map()): FormCounterStore {
  const add = async (day: string, eventId: string, delta: { counts: Partial<FormCounts>; fields: Map<string, FieldDelta> }) => {
    if (isEmpty(delta)) return;
    const id = `${day}:${eventId}`;
    const current = state.get(id) ?? { day, eventId, counts: emptyFormCounts(), fields: new Map<string, FieldDelta>() };
    for (const step of FORM_STEPS) current.counts[step] += delta.counts[step] ?? 0;
    for (const [fieldKey, value] of delta.fields) {
      const entry = current.fields.get(fieldKey) ?? { l: 0, x: 0, b: 0 };
      entry.l += value.l;
      entry.x += value.x;
      entry.b += value.b;
      current.fields.set(fieldKey, entry);
    }
    state.set(id, current);
  };
  return {
    add,
    async take(limit) {
      const taken: PendingFormPair[] = [];
      for (const [id, entry] of state) {
        if (taken.length >= limit) break;
        state.delete(id);
        taken.push(entry);
      }
      return taken;
    },
    async restore(pair) {
      await add(pair.day, pair.eventId, pair);
    },
  };
}

// On globalThis: route handlers and the scheduler can load separate copies of
// this module in one process, and they must share one store per scope.
const STORE_KEYS: Record<FormScope, symbol> = { event: Symbol.for("yuyu.formAnalyticsStore"), group: Symbol.for("yuyu.groupFormAnalyticsStore") };
const CLIENT_KEY = Symbol.for("yuyu.formAnalyticsRedis");

type StoreHolder = typeof globalThis & { [key: symbol]: unknown };

/** The counter store of one scope: events' forms (the default) or event groups' forms. */
export function formCounterStore(scope: FormScope = "event"): FormCounterStore {
  const holder = globalThis as StoreHolder;
  const storeKey = STORE_KEYS[scope];
  if (!holder[storeKey]) {
    const url = process.env.REDIS_URL?.trim();
    if (url && /^rediss?:\/\//i.test(url)) {
      // One connection for both scopes.
      if (!holder[CLIENT_KEY]) {
        const client = new Redis(url, REDIS_FAIL_FAST_OPTIONS);
        client.on("error", () => console.warn("[formAnalytics] Redis client error"));
        holder[CLIENT_KEY] = client;
      }
      holder[storeKey] = redisStore(holder[CLIENT_KEY] as Redis, scope);
    } else {
      holder[storeKey] = memoryStore();
    }
  }
  return holder[storeKey] as FormCounterStore;
}

/** Tests only: replace the process's store of one scope (events' by default). */
export function setFormCounterStoreForTests(store: FormCounterStore | null, scope: FormScope = "event") {
  const holder = globalThis as StoreHolder;
  if (store) holder[STORE_KEYS[scope]] = store;
  else delete holder[STORE_KEYS[scope]];
}
