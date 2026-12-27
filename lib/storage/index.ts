import "server-only";

import {
  DeleteObjectCommand,
  DeleteObjectsCommand,
  GetObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  S3Client,
} from "@aws-sdk/client-s3";
import { prisma } from "@/lib/db";

export type UploadInput = {
  key: string;
  body: Buffer | Uint8Array | Blob;
  contentType?: string;
  organisationId?: string;
  userId?: string;
  /** Instance-wide assets (the super-admin's instance logo) belong to no organisation or user. */
  instance?: boolean;
};

const ORGANISATION_DERIVATIVE_KEY =
  /^organisations\/([A-Za-z0-9_-]{1,128})\/(certificate-backgrounds|certificate-assets|badge-backgrounds|event-covers|event-speakers|event-sponsors|event-crew|organisation-logos|event-page-logos)\/[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\.webp$/i;
const USER_DERIVATIVE_KEY =
  /^users\/([A-Za-z0-9_-]{1,128})\/profile-images\/[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\.webp$/i;

/** The instance logo (lib/instanceBranding.ts), uploaded only by a super-admin. */
const INSTANCE_DERIVATIVE_KEY =
  /^instance\/instance-logos\/[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\.webp$/i;

export function isPublicDerivativeKey(key: string) {
  return ORGANISATION_DERIVATIVE_KEY.test(key) || USER_DERIVATIVE_KEY.test(key) || INSTANCE_DERIVATIVE_KEY.test(key);
}

/**
 * Sponsor deliverable files (docs/SPONSOR_PORTAL.md): kept as uploaded (a
 * vector logo cannot be re-encoded), so they are never public derivatives.
 * `/api/uploads` refuses these keys; only the organiser's authorised download
 * route reads them, as an attachment.
 */
const SPONSOR_FILE_KEY =
  /^organisations\/([A-Za-z0-9_-]{1,128})\/sponsor-files\/[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export function isPrivateSponsorFileKey(key: string) {
  return SPONSOR_FILE_KEY.test(key);
}

/**
 * Speaker slides (docs/SPEAKER_PORTAL.md): PDFs kept as sent, private, served
 * only as sandboxed attachments by the slides routes. A file is sent in
 * parts (`<uuid>.part<n>`) that are joined into `<uuid>`; nothing refers to a
 * part, so a part left behind by an unfinished upload is removed by the
 * orphan sweep a day later. `/api/uploads` refuses these keys.
 */
const SPEAKER_SLIDES_KEY =
  /^organisations\/([A-Za-z0-9_-]{1,128})\/speaker-slides\/[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}(?:\.part[0-9])?$/i;

export function isPrivateSpeakerSlidesKey(key: string) {
  return SPEAKER_SLIDES_KEY.test(key);
}

/** A private file of either kind: a sponsor deliverable or speaker slides (or one of their parts). */
export function isPrivateFileKey(key: string) {
  return isPrivateSponsorFileKey(key) || isPrivateSpeakerSlidesKey(key);
}

/** A stored upload of either kind: a public derivative or a private file. */
export function isStoredUploadKey(key: string) {
  return isPublicDerivativeKey(key) || isPrivateFileKey(key);
}

function privateFileOwner(key: string): string | null {
  return SPONSOR_FILE_KEY.exec(key)?.[1] ?? SPEAKER_SLIDES_KEY.exec(key)?.[1] ?? null;
}

function storageConfigured() {
  return Boolean(process.env.S3_BUCKET && process.env.S3_REGION);
}

function client() {
  const accessKeyId = process.env.S3_ACCESS_KEY_ID;
  const secretAccessKey = process.env.S3_SECRET_ACCESS_KEY;
  return new S3Client({
    region: process.env.S3_REGION!,
    ...(process.env.S3_ENDPOINT ? { endpoint: process.env.S3_ENDPOINT } : {}),
    forcePathStyle: process.env.S3_FORCE_PATH_STYLE === "1",
    ...(accessKeyId && secretAccessKey
      ? { credentials: { accessKeyId, secretAccessKey } }
      : {}),
  });
}

async function bytes(input: UploadInput["body"]) {
  return input instanceof Blob
    ? Buffer.from(await input.arrayBuffer())
    : Buffer.from(input);
}

export async function uploadFile(input: UploadInput): Promise<{ key: string }> {
  const organisationKeyMatch = ORGANISATION_DERIVATIVE_KEY.exec(input.key);
  const userKeyMatch = USER_DERIVATIVE_KEY.exec(input.key);
  const validOwner =
    (organisationKeyMatch &&
      input.organisationId === organisationKeyMatch[1]) ||
    (userKeyMatch && input.userId === userKeyMatch[1]) ||
    (INSTANCE_DERIVATIVE_KEY.test(input.key) && input.instance === true && !input.organisationId && !input.userId);
  if (!validOwner || input.contentType !== "image/webp") {
    throw new Error("Invalid public derivative storage metadata.");
  }
  const uploadBody = await bytes(input.body);
  if (storageConfigured()) {
    await client().send(
      new PutObjectCommand({
        Bucket: process.env.S3_BUCKET!,
        Key: input.key,
        Body: uploadBody,
        ContentType: input.contentType || "application/octet-stream",
        CacheControl: "public, max-age=31536000, immutable",
      }),
    );
    await prisma.asset.upsert({
      where: { key: input.key },
      create: {
        key: input.key,
        contentType: input.contentType || "application/octet-stream",
        byteSize: BigInt(uploadBody.length),
        provider: "s3",
        organisationId: input.organisationId || null,
      },
      update: {
        contentType: input.contentType || "application/octet-stream",
        byteSize: BigInt(uploadBody.length),
        provider: "s3",
        fileData: null,
        organisationId: input.organisationId || null,
      },
    });
    return { key: input.key };
  }
  if (process.env.NODE_ENV === "production")
    throw new Error("Private object storage is not configured.");
  await prisma.asset.upsert({
    where: { key: input.key },
    create: {
      key: input.key,
      contentType: input.contentType || "application/octet-stream",
      byteSize: BigInt(uploadBody.length),
      provider: "database",
      fileData: new Uint8Array(uploadBody),
      organisationId: input.organisationId || null,
    },
    update: {
      contentType: input.contentType || "application/octet-stream",
      byteSize: BigInt(uploadBody.length),
      provider: "database",
      fileData: new Uint8Array(uploadBody),
      organisationId: input.organisationId || null,
    },
  });
  return { key: input.key };
}

/**
 * Store a private file (a sponsor deliverable, or speaker slides and their
 * parts) under the organisation that owns it. The caller has checked the
 * bytes (lib/sponsorPortal.ts `detectSponsorFileKind`, lib/speakerPortal.ts
 * `looksLikePdf`) and passes the detected type, never the browser's.
 */
export async function uploadPrivateFile(input: { key: string; body: Buffer | Uint8Array; contentType: string; organisationId: string }): Promise<{ key: string }> {
  const owner = privateFileOwner(input.key);
  if (!owner || owner !== input.organisationId || !input.contentType) {
    throw new Error("Invalid private file storage metadata.");
  }
  const body = Buffer.from(input.body);
  if (storageConfigured()) {
    await client().send(
      new PutObjectCommand({
        Bucket: process.env.S3_BUCKET!,
        Key: input.key,
        Body: body,
        ContentType: "application/octet-stream",
        ContentDisposition: "attachment",
        CacheControl: "private, no-store",
      }),
    );
    await prisma.asset.upsert({
      where: { key: input.key },
      create: { key: input.key, contentType: input.contentType, byteSize: BigInt(body.length), provider: "s3", organisationId: input.organisationId },
      update: { contentType: input.contentType, byteSize: BigInt(body.length), provider: "s3", fileData: null, organisationId: input.organisationId },
    });
    return { key: input.key };
  }
  if (process.env.NODE_ENV === "production")
    throw new Error("Private object storage is not configured.");
  await prisma.asset.upsert({
    where: { key: input.key },
    create: { key: input.key, contentType: input.contentType, byteSize: BigInt(body.length), provider: "database", fileData: new Uint8Array(body), organisationId: input.organisationId },
    update: { contentType: input.contentType, byteSize: BigInt(body.length), provider: "database", fileData: new Uint8Array(body), organisationId: input.organisationId },
  });
  return { key: input.key };
}

/** Read a private file. Callers authorise first; null when missing. */
export async function downloadPrivateFile(key: string): Promise<{ body: Uint8Array; contentType: string } | null> {
  if (!isPrivateFileKey(key)) return null;
  const asset = await prisma.asset.findUnique({ where: { key }, select: { provider: true, fileData: true, contentType: true } });
  if (!asset) return null;
  if (asset.provider === "s3") {
    if (!storageConfigured()) throw new Error("Private object storage is not configured.");
    const object = await client().send(new GetObjectCommand({ Bucket: process.env.S3_BUCKET!, Key: key }));
    if (!object.Body) return null;
    return { body: await object.Body.transformToByteArray(), contentType: asset.contentType || "application/octet-stream" };
  }
  return asset.fileData ? { body: asset.fileData, contentType: asset.contentType || "application/octet-stream" } : null;
}

export async function downloadFile(key: string) {
  if (!isPublicDerivativeKey(key)) return null;
  const asset = await prisma.asset.findUnique({
    where: { key },
    select: { provider: true, fileData: true, contentType: true },
  });
  if (!asset || asset.contentType !== "image/webp") return null;
  if (asset.provider === "s3") {
    if (!storageConfigured())
      throw new Error("Private object storage is not configured.");
    const object = await client().send(
      new GetObjectCommand({ Bucket: process.env.S3_BUCKET!, Key: key }),
    );
    if (!object.Body) return null;
    return {
      body: await object.Body.transformToByteArray(),
      contentType:
        object.ContentType || asset.contentType || "application/octet-stream",
    };
  }
  return asset.fileData
    ? {
        body: asset.fileData,
        contentType: asset.contentType || "application/octet-stream",
      }
    : null;
}

/**
 * Delete one stored upload: the S3 object and its `Asset` row. Callers check
 * first that nothing references it (lib/uploadCleanup.ts). A missing object
 * or row is not an error.
 */
export async function deleteFile(key: string): Promise<void> {
  if (!isStoredUploadKey(key)) return;
  const asset = await prisma.asset.findUnique({ where: { key }, select: { provider: true } });
  if (asset?.provider === "s3" && storageConfigured()) {
    await client().send(new DeleteObjectCommand({ Bucket: process.env.S3_BUCKET!, Key: key }));
  }
  await prisma.asset.deleteMany({ where: { key } });
}

/**
 * Delete every S3 object under `organisations/<id>/` after the organisation
 * is gone (its `Asset` rows cascade with it). Returns the number of objects
 * deleted; 0 without object storage.
 */
export async function deleteOrganisationObjects(organisationId: string): Promise<number> {
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(organisationId) || !storageConfigured()) return 0;
  const s3 = client();
  const Prefix = `organisations/${organisationId}/`;
  let deleted = 0;
  let ContinuationToken: string | undefined;
  do {
    const page = await s3.send(new ListObjectsV2Command({ Bucket: process.env.S3_BUCKET!, Prefix, ContinuationToken, MaxKeys: 1000 }));
    const keys = (page.Contents ?? []).map((object) => object.Key).filter((key): key is string => Boolean(key?.startsWith(Prefix)));
    if (keys.length > 0) {
      await s3.send(new DeleteObjectsCommand({ Bucket: process.env.S3_BUCKET!, Delete: { Objects: keys.map((Key) => ({ Key })), Quiet: true } }));
      deleted += keys.length;
    }
    ContinuationToken = page.IsTruncated ? page.NextContinuationToken : undefined;
  } while (ContinuationToken);
  return deleted;
}

export function getPublicUrl(key: string): string {
  if (!isPublicDerivativeKey(key))
    throw new Error("Invalid public derivative key.");
  const base = (process.env.NEXT_PUBLIC_BASE_URL || "").replace(/\/$/, "");
  return `${base}/api/uploads/${key.replace(/^\//, "")}`;
}
