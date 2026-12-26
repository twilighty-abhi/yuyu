import crypto from "node:crypto";
import { derOid, derTlv } from "@/lib/wallet/cms";

/*
 * Throwaway X.509 certificates for wallet tests, built in memory with the
 * same DER helpers as the pass signer: a self-signed stand-in for Apple's
 * WWDR intermediate and a pass certificate it issued. Every key is generated
 * per run and never written anywhere. Fictional names only.
 */

const sequence = (...items: Buffer[]) => derTlv(0x30, ...items);
const set = (...items: Buffer[]) => derTlv(0x31, ...items);

type NamePart = { oid: string; value: string; printable?: boolean };

const NAME_OID = { CN: "2.5.4.3", OU: "2.5.4.11", O: "2.5.4.10", C: "2.5.4.6", UID: "0.9.2342.19200300.100.1.1" } as const;

function name(parts: NamePart[]): Buffer {
  return sequence(...parts.map((part) => set(sequence(derOid(part.oid), derTlv(part.printable ? 0x13 : 0x0c, Buffer.from(part.value, "utf8"))))));
}

function utcTime(date: Date): Buffer {
  const pad = (value: number) => String(value).padStart(2, "0");
  return derTlv(0x17, Buffer.from(`${pad(date.getUTCFullYear() % 100)}${pad(date.getUTCMonth() + 1)}${pad(date.getUTCDate())}${pad(date.getUTCHours())}${pad(date.getUTCMinutes())}${pad(date.getUTCSeconds())}Z`, "ascii"));
}

/** A minimal DER INTEGER: OpenSSL refuses leading zero bytes (a random serial starts with one 1 time in 256). */
function positiveInteger(bytes: Buffer): Buffer {
  let start = 0;
  while (start < bytes.length - 1 && bytes[start] === 0) start += 1;
  const minimal = bytes.subarray(start);
  return derTlv(0x02, minimal[0]! & 0x80 ? Buffer.concat([Buffer.from([0]), minimal]) : minimal);
}

function certificate(input: {
  subject: Buffer;
  issuer: Buffer;
  publicKey: crypto.KeyObject;
  signingKey: crypto.KeyObject;
  notBefore: Date;
  notAfter: Date;
  ca: boolean;
}): string {
  const algorithm = sequence(derOid("1.2.840.113549.1.1.11"), Buffer.from([0x05, 0x00]));
  const basicConstraints = sequence(
    derOid("2.5.29.19"),
    derTlv(0x01, Buffer.from([0xff])),
    derTlv(0x04, input.ca ? sequence(derTlv(0x01, Buffer.from([0xff]))) : sequence()),
  );
  const keyUsage = sequence(
    derOid("2.5.29.15"),
    derTlv(0x01, Buffer.from([0xff])),
    // digitalSignature for the signer; keyCertSign and cRLSign for the CA.
    derTlv(0x04, input.ca ? derTlv(0x03, Buffer.from([0x01, 0x06])) : derTlv(0x03, Buffer.from([0x07, 0x80]))),
  );
  const tbs = sequence(
    derTlv(0xa0, derTlv(0x02, Buffer.from([2]))),
    positiveInteger(crypto.randomBytes(12)),
    algorithm,
    input.issuer,
    sequence(utcTime(input.notBefore), utcTime(input.notAfter)),
    input.subject,
    Buffer.from(input.publicKey.export({ type: "spki", format: "der" })),
    derTlv(0xa3, sequence(basicConstraints, keyUsage)),
  );
  const signature = crypto.sign("sha256", tbs, input.signingKey);
  const der = sequence(tbs, algorithm, derTlv(0x03, Buffer.concat([Buffer.from([0]), signature])));
  return `-----BEGIN CERTIFICATE-----\n${der.toString("base64").match(/.{1,64}/g)!.join("\n")}\n-----END CERTIFICATE-----\n`;
}

export type WalletTestCertificates = {
  caPem: string;
  certificatePem: string;
  keyPem: string;
  encryptedKeyPem: string;
  passphrase: string;
  otherKeyPem: string;
  otherCaPem: string;
  passTypeId: string;
  teamId: string;
};

export function makeWalletTestCertificates(options: { passTypeId?: string; teamId?: string; notAfter?: Date } = {}): WalletTestCertificates {
  const passTypeId = options.passTypeId ?? "pass.org.example.events";
  const teamId = options.teamId ?? "A1B2C3D4E5";
  const now = Date.now();
  const ca = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
  const otherCa = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
  const leaf = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
  const other = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
  const caName = name([{ oid: NAME_OID.CN, value: "Example Wallet Test CA" }, { oid: NAME_OID.O, value: "Example Test Org" }, { oid: NAME_OID.C, value: "GB", printable: true }]);
  const otherCaName = name([{ oid: NAME_OID.CN, value: "Another Test CA" }]);
  const notBefore = new Date(now - 24 * 3600_000);
  const caPem = certificate({ subject: caName, issuer: caName, publicKey: ca.publicKey, signingKey: ca.privateKey, notBefore, notAfter: new Date(now + 3 * 365 * 24 * 3600_000), ca: true });
  const otherCaPem = certificate({ subject: otherCaName, issuer: otherCaName, publicKey: otherCa.publicKey, signingKey: otherCa.privateKey, notBefore, notAfter: new Date(now + 365 * 24 * 3600_000), ca: true });
  const certificatePem = certificate({
    subject: name([
      { oid: NAME_OID.UID, value: passTypeId },
      { oid: NAME_OID.CN, value: `Pass Type ID: ${passTypeId}` },
      { oid: NAME_OID.OU, value: teamId },
      { oid: NAME_OID.O, value: "Example Events" },
      { oid: NAME_OID.C, value: "GB", printable: true },
    ]),
    issuer: caName,
    publicKey: leaf.publicKey,
    signingKey: ca.privateKey,
    notBefore,
    notAfter: options.notAfter ?? new Date(now + 365 * 24 * 3600_000),
    ca: false,
  });
  const passphrase = "correct horse battery staple";
  return {
    caPem,
    certificatePem,
    keyPem: leaf.privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
    encryptedKeyPem: leaf.privateKey.export({ type: "pkcs8", format: "pem", cipher: "aes-256-cbc", passphrase }).toString(),
    passphrase,
    otherKeyPem: other.privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
    otherCaPem,
    passTypeId,
    teamId,
  };
}

/** A fake Google service account key file (JSON) with a fresh RSA key. */
export function makeServiceAccountJson(clientEmail = "wallet-test@example-project.iam.gserviceaccount.com") {
  const { privateKey, publicKey } = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
  return {
    json: JSON.stringify({ type: "service_account", project_id: "example-project", client_email: clientEmail, private_key: privateKey.export({ type: "pkcs8", format: "pem" }).toString() }),
    publicKey,
    clientEmail,
  };
}
