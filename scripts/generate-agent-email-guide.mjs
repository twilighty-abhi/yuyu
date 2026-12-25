/*
 * Rewrites the generated tables in docs/agents/email-templates.md (kinds,
 * values, the sanitiser's allowlist, limits) from lib/emailTemplates.
 *
 *   npm run docs:agents            rewrite the tables
 *   npm run docs:agents -- --check exit 1 when the guide is out of date
 *
 * tests/unit/agent-email-template-guide.test.ts fails on the same drift.
 */
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { importTypeScript, repositoryRoot } from "./lib/load-typescript.mjs";

const { AGENT_EMAIL_GUIDE_PATH, updateAgentGuide } = await importTypeScript("lib/emailTemplates/agentGuide.ts");
const file = path.join(repositoryRoot, AGENT_EMAIL_GUIDE_PATH);
const current = await readFile(file, "utf8");
const next = updateAgentGuide(current);

if (process.argv.includes("--check")) {
  if (next !== current) {
    console.error(`${AGENT_EMAIL_GUIDE_PATH} is out of date. Run: npm run docs:agents`);
    process.exit(1);
  }
  console.log(`${AGENT_EMAIL_GUIDE_PATH} is up to date.`);
} else if (next === current) {
  console.log(`${AGENT_EMAIL_GUIDE_PATH} is already up to date.`);
} else {
  await writeFile(file, next);
  console.log(`Updated ${AGENT_EMAIL_GUIDE_PATH}.`);
}
