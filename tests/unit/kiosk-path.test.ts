import { describe, expect, it } from "vitest";
import { isKioskPath } from "@/lib/kioskPath";

describe("isKioskPath", () => {
  it("treats an event's check-in station and now and next screen as kiosks", () => {
    expect(isKioskPath("/example-org/spring-fair/check-in")).toBe(true);
    expect(isKioskPath("/example-org/spring-fair/now")).toBe(true);
    expect(isKioskPath("/example-org/spring-fair/now/")).toBe(true);
  });

  it("keeps the chrome on event group and series date pages whose segment is now or check-in", () => {
    expect(isKioskPath("/example-org/g/now")).toBe(false);
    expect(isKioskPath("/example-org/g/check-in")).toBe(false);
    expect(isKioskPath("/example-org/i/now")).toBe(false);
    expect(isKioskPath("/example-org/i/check-in/")).toBe(false);
  });

  it("keeps the chrome everywhere else", () => {
    expect(isKioskPath("/example-org")).toBe(false);
    expect(isKioskPath("/example-org/spring-fair")).toBe(false);
    expect(isKioskPath("/example-org/spring-fair/schedule")).toBe(false);
    expect(isKioskPath("/example-org/spring-fair/now/extra")).toBe(false);
    expect(isKioskPath("/example-org/now")).toBe(false);
    // An event slug that merely starts with g or i is still an event.
    expect(isKioskPath("/example-org/gala/now")).toBe(true);
    expect(isKioskPath("/example-org/intro/check-in")).toBe(true);
  });
});
