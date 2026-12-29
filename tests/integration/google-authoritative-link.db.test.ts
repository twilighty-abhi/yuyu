import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { prisma } from "@/lib/db";
import { isNewUserRegistrationEnabled } from "@/lib/instanceSettings";
import { completeGoogleSignIn, evaluateGoogleSignIn, type GoogleIdentity } from "@/lib/googleSignIn";

// The policy and the linking transaction used by web and mobile Google
// sign-in, against a real database: a Google identity is linked to an existing
// password account, or to an account already linked to another Google
// identity, only when Google is authoritative for the address.
const suffix = randomUUID().replace(/-/g, "").slice(0, 12);
const passwordEmail = `g-link-password-${suffix}@example.test`;
const googleOnlyEmail = `g-link-google-${suffix}@example.test`;
const newEmail = `g-link-new-${suffix}@example.test`;
const PASSWORD_HASH = "$2b$12$synthetic.hash.for.the.integration.test.only.aaaaaaaaaa";

const identity = (email: string, sub: string, emailAuthoritative: boolean): GoogleIdentity => ({ sub: `${sub}-${suffix}`, email, emailAuthoritative, name: "Link Test", picture: null, tokenId: `token-${sub}-${suffix}` });
const evaluate = (who: GoogleIdentity) => evaluateGoogleSignIn({ email: who.email, emailVerified: true, emailAuthoritative: who.emailAuthoritative, providerAccountId: who.sub });
const googleAccounts = (email: string) => prisma.account.count({ where: { provider: "google", user: { email } } });

let passwordUserId = "";

describe.sequential("Google linking to an existing password account", () => {
  beforeAll(async () => {
    const user = await prisma.user.create({ data: { email: passwordEmail, name: "Password user", emailVerified: new Date(), passwordHash: PASSWORD_HASH } });
    passwordUserId = user.id;
    await prisma.user.create({ data: { email: googleOnlyEmail, name: "Google user", emailVerified: new Date() } });
  });

  afterAll(async () => {
    await prisma.user.deleteMany({ where: { email: { in: [passwordEmail, googleOnlyEmail, newEmail] } } });
    await prisma.$disconnect();
  });

  it("refuses the first link when Google is not authoritative for the address", async () => {
    const stranger = identity(passwordEmail, "stale", false);
    expect(await evaluate(stranger)).toBe("deny");
    // The linking transaction refuses on its own as well.
    expect(await completeGoogleSignIn(stranger)).toBeNull();
    expect(await googleAccounts(passwordEmail)).toBe(0);
  });

  it("links when Google is authoritative, keeps the password, and then signs that identity in whatever its claims", async () => {
    const owner = identity(passwordEmail, "owner", true);
    expect(await evaluate(owner)).toBe("allow");
    expect(await completeGoogleSignIn(owner)).toMatchObject({ id: passwordUserId });
    expect(await googleAccounts(passwordEmail)).toBe(1);
    expect((await prisma.user.findUniqueOrThrow({ where: { id: passwordUserId }, select: { passwordHash: true } })).passwordHash).toBe(PASSWORD_HASH);

    // Already linked: the rule is about the first link only.
    const later = { ...owner, emailAuthoritative: false };
    expect(await evaluate(later)).toBe("allow");
    expect(await completeGoogleSignIn(later)).toMatchObject({ id: passwordUserId });

    // A different Google identity on the same address is a new first link.
    const second = identity(passwordEmail, "second", false);
    expect(await evaluate(second)).toBe("deny");
    expect(await completeGoogleSignIn(second)).toBeNull();
    expect(await googleAccounts(passwordEmail)).toBe(1);
  });

  it("does not change accounts without a password or brand-new accounts", async () => {
    const googleOnly = identity(googleOnlyEmail, "google-only", false);
    expect(await evaluate(googleOnly)).toBe("allow");
    expect(await completeGoogleSignIn(googleOnly)).not.toBeNull();
    expect(await googleAccounts(googleOnlyEmail)).toBe(1);

    // A Google-only account then refuses a different Google identity on an
    // address Google does not host (the mailbox may have changed hands)...
    const reassigned = identity(googleOnlyEmail, "reassigned-mailbox", false);
    expect(await evaluate(reassigned)).toBe("deny");
    expect(await completeGoogleSignIn(reassigned)).toBeNull();
    expect(await googleAccounts(googleOnlyEmail)).toBe(1);
    // ...but accepts one Google is authoritative for, and keeps signing in the original.
    expect(await evaluate(identity(googleOnlyEmail, "workspace", true))).toBe("allow");
    expect(await evaluate(googleOnly)).toBe("allow");

    const fresh = identity(newEmail, "fresh", false);
    expect(await evaluate(fresh)).toBe((await isNewUserRegistrationEnabled()) ? "allow" : "account_creation_disabled");
    expect(await completeGoogleSignIn(fresh)).not.toBeNull();
    expect(await prisma.user.findUniqueOrThrow({ where: { email: newEmail }, select: { passwordHash: true } })).toEqual({ passwordHash: null });
  });
});
