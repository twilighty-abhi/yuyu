import "server-only";

import crypto from "node:crypto";
import sharp from "sharp";

/*
 * Bounds for heavy image work (uploads re-encoded by sharp, certificate and
 * ticket renders). sharp runs on libuv's thread pool, which Node also uses for
 * file reads and DNS lookups: a few large encodes at once used to stall every
 * other request for seconds. Heavy jobs therefore take one of a small number
 * of slots, each job uses at most two libvips threads, and rendered images
 * are kept in small in-process caches keyed by everything that goes into them.
 *
 * Both live on `globalThis` so the Server Action and route-handler copies of
 * this module share one limit and one cache per process.
 */

const HEAVY_IMAGE_SLOTS = 2;
/** Jobs that may wait for a slot; beyond this a request is told to retry instead of holding its image in memory. */
const MAX_WAITING_JOBS = 32;

/** Thrown when too many heavy image jobs are already waiting in this process. */
export class HeavyImageBusyError extends Error {
  constructor() {
    super("Too many image jobs are waiting.");
    this.name = "HeavyImageBusyError";
  }
}
const SHARP_THREADS = 2;

type SlotState = { active: number; waiting: Array<() => void> };
type ByteCache = { entries: Map<string, { body: Buffer; expiresAt: number }>; bytes: number };
type Shared = { slots: SlotState; caches: Map<string, ByteCache>; configured: boolean };

const SHARED_KEY = Symbol.for("yuyu.imageWork");

function shared(): Shared {
  const holder = globalThis as typeof globalThis & { [SHARED_KEY]?: Shared };
  holder[SHARED_KEY] ??= { slots: { active: 0, waiting: [] }, caches: new Map(), configured: false };
  const state = holder[SHARED_KEY];
  if (!state.configured) {
    state.configured = true;
    // Threads per sharp operation; the default is one per CPU core.
    if (typeof sharp.concurrency === "function") sharp.concurrency(SHARP_THREADS);
  }
  return state;
}

/** Run one heavy sharp job, waiting while two are already running in this process. */
export async function withHeavyImageSlot<T>(work: () => Promise<T>): Promise<T> {
  const slots = shared().slots;
  if (slots.active < HEAVY_IMAGE_SLOTS) slots.active += 1;
  else if (slots.waiting.length >= MAX_WAITING_JOBS) throw new HeavyImageBusyError();
  else await new Promise<void>((resolve) => slots.waiting.push(resolve));
  try {
    return await work();
  } finally {
    // Hand the slot straight to the next waiter, or free it.
    const next = slots.waiting.shift();
    if (next) next();
    else slots.active -= 1;
  }
}

/** A stable cache key for the inputs of one rendered image (never stored or logged). */
export function renderCacheKey(parts: unknown): string {
  return crypto.createHash("sha256").update(JSON.stringify(parts)).digest("base64url");
}

export type RenderCacheOptions = { maxEntries: number; maxBytes: number; ttlMs: number };

function cacheNamed(cacheName: string): ByteCache {
  const state = shared();
  let cache = state.caches.get(cacheName);
  if (!cache) {
    cache = { entries: new Map(), bytes: 0 };
    state.caches.set(cacheName, cache);
  }
  return cache;
}

/** A cached render, or null. A hit becomes the most recently used entry. */
export function readRenderCache(cacheName: string, key: string): Buffer | null {
  const cache = cacheNamed(cacheName);
  const hit = cache.entries.get(key);
  if (!hit) return null;
  cache.entries.delete(key);
  if (hit.expiresAt <= Date.now()) {
    cache.bytes -= hit.body.length;
    return null;
  }
  cache.entries.set(key, hit);
  return hit.body;
}

/** Keep a render, evicting the least recently used entries beyond the bounds. */
export function writeRenderCache(cacheName: string, key: string, body: Buffer, options: RenderCacheOptions) {
  if (body.length > options.maxBytes) return;
  const cache = cacheNamed(cacheName);
  const previous = cache.entries.get(key);
  if (previous) {
    cache.entries.delete(key);
    cache.bytes -= previous.body.length;
  }
  cache.entries.set(key, { body, expiresAt: Date.now() + options.ttlMs });
  cache.bytes += body.length;
  for (const [oldestKey, oldest] of cache.entries) {
    if (cache.entries.size <= options.maxEntries && cache.bytes <= options.maxBytes) break;
    cache.entries.delete(oldestKey);
    cache.bytes -= oldest.body.length;
  }
}

/**
 * A small least-recently-used byte cache for one kind of rendered image. The
 * key must cover every input of the render, so no invalidation is needed: a
 * changed template, name or title is a different key.
 */
export async function cachedRender(cacheName: string, key: string, options: RenderCacheOptions, render: () => Promise<Buffer>): Promise<Buffer> {
  const hit = readRenderCache(cacheName, key);
  if (hit) return hit;
  const body = await render();
  writeRenderCache(cacheName, key, body, options);
  return body;
}

/** Test helper: forget every cached render. */
export function clearRenderCaches() {
  shared().caches.clear();
}
