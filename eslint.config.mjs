import { defineConfig, globalIgnores } from "eslint/config";
import nextVitals from "eslint-config-next/core-web-vitals";
import nextTs from "eslint-config-next/typescript";

const eslintConfig = defineConfig([
  ...nextVitals,
  ...nextTs,
  // Override default ignores of eslint-config-next.
  globalIgnores([
    // Default ignores of eslint-config-next:
    ".next/**",
    "out/**",
    "build/**",
    "coverage/**",
    "playwright-report/**",
    "test-results/**",
    "next-env.d.ts",
  ]),
  {
    // Application schemas use the project's Zod entry point, whose string()
    // and unknown() refuse U+0000 (PostgreSQL cannot store it); see
    // lib/nulCharacter.ts. Type-only imports from "zod" are fine.
    files: ["app/**/*.{ts,tsx}", "components/**/*.{ts,tsx}", "lib/**/*.{ts,tsx}", "proxy.ts", "instrumentation.ts", "mdx-components.tsx", "scripts/**/*.{ts,mts}"],
    ignores: ["lib/zod/**"],
    rules: {
      "@typescript-eslint/no-restricted-imports": [
        "error",
        {
          paths: [{ name: "zod", message: 'Import { z } from "@/lib/zod" instead.', allowTypeImports: true }],
          patterns: [{ group: ["zod/*"], message: 'Import { z } from "@/lib/zod" instead.', allowTypeImports: true }],
        },
      ],
    },
  },
  {
    // Plain JavaScript scripts have no type imports; the core rule is enough.
    files: ["scripts/**/*.{js,mjs,cjs}"],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          paths: [{ name: "zod", message: "Use z from lib/zod (lib/nulCharacter.ts)." }],
          patterns: [{ group: ["zod/*"], message: "Use z from lib/zod (lib/nulCharacter.ts)." }],
        },
      ],
    },
  },
]);

export default eslintConfig;
