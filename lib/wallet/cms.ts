import crypto from "node:crypto";

/*
 * The detached PKCS #7 (CMS) signature an Apple Wallet pass carries in its
 * `signature` file (docs/WALLET_PASSES.md): a SignedData over manifest.json,
 * signed with the pass type certificate's key, holding that certificate and
 * Apple's WWDR intermediate. Node's crypto signs and parses certificates but
 * does not build CMS, so this is a small DER encoder for exactly that shape
 * (RFC 5652 §5): SHA-256 digests, signed attributes (content type, signing
 * time, message digest), RSA PKCS #1 v1.5 or ECDSA. Pure apart from the
 * signing call; no network, no files.
 */

const OID = {
  data: "1.2.840.113549.1.7.1",
  signedData: "1.2.840.113549.1.7.2",
  sha256: "2.16.840.1.101.3.4.2.1",
  rsaEncryption: "1.2.840.113549.1.1.1",
  ecdsaWithSha256: "1.2.840.10045.4.3.2",
  contentType: "1.2.840.113549.1.9.3",
  messageDigest: "1.2.840.113549.1.9.4",
  signingTime: "1.2.840.113549.1.9.5",
} as const;

function encodeLength(length: number): Buffer {
  if (length < 0x80) return Buffer.from([length]);
  const bytes: number[] = [];
  for (let value = length; value > 0; value = Math.floor(value / 256)) bytes.unshift(value & 0xff);
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}

/** One DER element: tag, definite length, contents. */
export function derTlv(tag: number, ...contents: Buffer[]): Buffer {
  const body = Buffer.concat(contents);
  return Buffer.concat([Buffer.from([tag]), encodeLength(body.length), body]);
}

const sequence = (...items: Buffer[]) => derTlv(0x30, ...items);
const set = (...items: Buffer[]) => derTlv(0x31, ...items);
const octetString = (value: Buffer) => derTlv(0x04, value);
const nullValue = () => Buffer.from([0x05, 0x00]);

function integer(value: number): Buffer {
  // Small non-negative versions only (1 here).
  return derTlv(0x02, Buffer.from([value]));
}

export function derOid(dotted: string): Buffer {
  const parts = dotted.split(".").map((part) => Number.parseInt(part, 10));
  const bytes: number[] = [parts[0]! * 40 + parts[1]!];
  for (const part of parts.slice(2)) {
    const chunk: number[] = [part & 0x7f];
    for (let value = Math.floor(part / 128); value > 0; value = Math.floor(value / 128)) chunk.unshift((value & 0x7f) | 0x80);
    bytes.push(...chunk);
  }
  return derTlv(0x06, Buffer.from(bytes));
}

function utcTime(date: Date): Buffer {
  // UTCTime covers 1950-2049, which is every date a pass can be signed on.
  const pad = (value: number) => String(value).padStart(2, "0");
  const text = `${pad(date.getUTCFullYear() % 100)}${pad(date.getUTCMonth() + 1)}${pad(date.getUTCDate())}${pad(date.getUTCHours())}${pad(date.getUTCMinutes())}${pad(date.getUTCSeconds())}Z`;
  return derTlv(0x17, Buffer.from(text, "ascii"));
}

/** DER SET OF: elements sorted by their encodings (X.690 §11.6). */
function setOf(items: Buffer[]): Buffer {
  return set(...[...items].sort(Buffer.compare));
}

type Element = { tag: number; start: number; contentStart: number; end: number };

/** Read the DER element at `offset` (definite lengths only, as DER requires). */
export function readDerElement(buffer: Buffer, offset: number): Element {
  if (offset + 2 > buffer.length) throw new Error("Truncated DER element.");
  const tag = buffer[offset]!;
  let length = buffer[offset + 1]!;
  let contentStart = offset + 2;
  if (length & 0x80) {
    const count = length & 0x7f;
    if (count === 0 || count > 4 || contentStart + count > buffer.length) throw new Error("Unsupported DER length.");
    length = 0;
    for (let index = 0; index < count; index += 1) length = length * 256 + buffer[contentStart + index]!;
    contentStart += count;
  }
  const end = contentStart + length;
  if (end > buffer.length) throw new Error("Truncated DER element.");
  return { tag, start: offset, contentStart, end };
}

/** The children of a constructed element. */
export function derChildren(buffer: Buffer, element: Element): Element[] {
  const children: Element[] = [];
  for (let offset = element.contentStart; offset < element.end; ) {
    const child = readDerElement(buffer, offset);
    children.push(child);
    offset = child.end;
  }
  return children;
}

/**
 * The signer identifier for a certificate: its issuer Name and serial number,
 * copied byte for byte from the certificate (RFC 5652 §10.2.4).
 */
export function issuerAndSerialNumber(certificateDer: Buffer): Buffer {
  const certificate = readDerElement(certificateDer, 0);
  const [tbs] = derChildren(certificateDer, certificate);
  if (!tbs || tbs.tag !== 0x30) throw new Error("Not an X.509 certificate.");
  const fields = derChildren(certificateDer, tbs);
  // An explicit [0] version comes first in v3 certificates.
  const rest = fields[0]?.tag === 0xa0 ? fields.slice(1) : fields;
  const [serial, , issuer] = rest;
  if (!serial || serial.tag !== 0x02 || !issuer || issuer.tag !== 0x30) throw new Error("Not an X.509 certificate.");
  return sequence(certificateDer.subarray(issuer.start, issuer.end), certificateDer.subarray(serial.start, serial.end));
}

export type CmsSigner = {
  /** The signing certificate (DER). */
  certificate: Buffer;
  /** Further certificates to include, such as the WWDR intermediate (DER). */
  chain: Buffer[];
  privateKey: crypto.KeyObject;
};

/** The DER-encoded signed attributes, as a SET (the form that is signed). */
export function signedAttributes(content: Buffer, signingTime: Date): Buffer {
  const digest = crypto.createHash("sha256").update(content).digest();
  return setOf([
    sequence(derOid(OID.contentType), set(derOid(OID.data))),
    sequence(derOid(OID.signingTime), set(utcTime(signingTime))),
    sequence(derOid(OID.messageDigest), set(octetString(digest))),
  ]);
}

/**
 * A detached CMS SignedData (DER) over `content`. The content itself is not
 * embedded; Wallet checks the signature against manifest.json.
 */
export function signDetached(content: Buffer, signer: CmsSigner, signingTime = new Date()): Buffer {
  const attributes = signedAttributes(content, signingTime);
  const isEc = signer.privateKey.asymmetricKeyType === "ec";
  if (!isEc && signer.privateKey.asymmetricKeyType !== "rsa") throw new Error("The pass signing key must be an RSA or EC key.");
  const signature = crypto.sign("sha256", attributes, signer.privateKey);
  const sha256 = sequence(derOid(OID.sha256), nullValue());
  const signatureAlgorithm = isEc ? sequence(derOid(OID.ecdsaWithSha256)) : sequence(derOid(OID.rsaEncryption), nullValue());
  const signerInfo = sequence(
    integer(1),
    issuerAndSerialNumber(signer.certificate),
    sha256,
    // signedAttrs is [0] IMPLICIT: the SET's tag replaced by 0xA0.
    Buffer.concat([Buffer.from([0xa0]), attributes.subarray(1)]),
    signatureAlgorithm,
    octetString(signature),
  );
  const signedData = sequence(
    integer(1),
    set(sha256),
    sequence(derOid(OID.data)),
    derTlv(0xa0, signer.certificate, ...signer.chain),
    set(signerInfo),
  );
  return sequence(derOid(OID.signedData), derTlv(0xa0, signedData));
}
