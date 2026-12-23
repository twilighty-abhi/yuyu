import { describe, expect, it } from "vitest";
import { buttonClasses } from "@/components/ui/button";

const classes = (options: Parameters<typeof buttonClasses>[0]) => buttonClasses(options).split(/\s+/);

describe("buttonClasses", () => {
  it("wraps full-width and large labels with tight leading that survives the size class", () => {
    for (const options of [{ fullWidth: true }, { size: "lg" as const }, { size: "sm" as const, fullWidth: true }]) {
      const list = classes(options);
      expect(list).toContain("whitespace-normal");
      expect(list).toContain("leading-tight");
      expect(list).not.toContain("whitespace-nowrap");
      expect(list).not.toContain("rounded-full");
    }
  });

  it("keeps the rounded radius at half the minimum height", () => {
    expect(classes({ size: "sm", fullWidth: true })).toContain("rounded-[18px]");
    expect(classes({ size: "md", fullWidth: true })).toContain("rounded-[22px]");
    expect(classes({ size: "lg" })).toContain("rounded-[26px]");
  });

  it("keeps small and medium toolbar buttons on one line", () => {
    for (const size of ["sm", "md"] as const) {
      const list = classes({ size });
      expect(list).toContain("whitespace-nowrap");
      expect(list).toContain("rounded-full");
      expect(list).not.toContain("leading-tight");
    }
  });

  it("lets the wrap option override the default", () => {
    expect(classes({ size: "lg", wrap: false })).toContain("whitespace-nowrap");
    expect(classes({ size: "sm", wrap: true })).toContain("whitespace-normal");
  });
});
