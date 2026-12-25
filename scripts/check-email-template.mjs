/*
 * Checks an organisation email template draft with the same code the app
 * runs on every save and before every send (checkEmailTemplate in
 * lib/emailTemplates/sanitize.ts), and optionally renders it with the
 * catalogue's sample values. For people and AI agents drafting templates
 * (docs/agents/email-templates.md). Reads local files only; sends nothing.
 *
 *   npm run email-template:check -- <kind|layout> <file.html|-> [options]
 *
 *   --subject "<subject>"   the subject template (content kinds; default:
 *                           the kind's default subject)
 *   --layout <file.html>    render a content draft inside this layout
 *                           (default: Yuyu's Standard layout)
 *   --preview <out.html>    write the rendered sample email to this file and
 *                           print its subject and plain-text part
 *   --json                  print the check result as JSON
 *
 * Exit code 0 when the draft can be saved, 1 when it has errors, 2 on a
 * usage error.
 */
import { readFile, writeFile } from "node:fs/promises";
import { importTypeScript } from "./lib/load-typescript.mjs";

const USAGE = "Usage: npm run email-template:check -- <kind|layout> <file.html|-> [--subject \"…\"] [--layout layout.html] [--preview out.html] [--json]";

function parseArguments(argv) {
  const positional = [];
  const options = {};
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === "--json") options.json = true;
    else if (argument === "--subject" || argument === "--layout" || argument === "--preview") {
      const value = argv[index + 1];
      if (value === undefined) return null;
      options[argument.slice(2)] = value;
      index += 1;
    } else if (argument.startsWith("--")) return null;
    else positional.push(argument);
  }
  return positional.length === 2 ? { kind: positional[0], file: positional[1], options } : null;
}

async function readSource(file) {
  if (file !== "-") return readFile(file, "utf8");
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  return Buffer.concat(chunks).toString("utf8");
}

const parsed = parseArguments(process.argv.slice(2));
if (!parsed) {
  console.error(USAGE);
  process.exit(2);
}

const catalog = await importTypeScript("lib/emailTemplates/catalog.ts");
const { checkEmailTemplate } = await importTypeScript("lib/emailTemplates/sanitize.ts");
const { kind, file, options } = parsed;

if (!catalog.isEmailTemplateId(kind)) {
  console.error(`Unknown kind "${kind}". Use one of: ${catalog.EMAIL_TEMPLATE_IDS.join(", ")}`);
  process.exit(2);
}
const isLayout = kind === catalog.EMAIL_LAYOUT_KIND;
if (isLayout && options.subject !== undefined) {
  console.error("The layout has no subject; leave out --subject.");
  process.exit(2);
}
if (isLayout && options.layout !== undefined) {
  console.error("--layout is for content kinds; the draft is the layout.");
  process.exit(2);
}

const source = await readSource(file);
const subject = isLayout ? null : (options.subject ?? catalog.emailTemplateKind(kind).defaultSubject);
const check = checkEmailTemplate(kind, source, subject);

let preview = null;
let previewKind = null;
if (check.ok && options.preview) {
  const { composeTemplatedEmail } = await importTypeScript("lib/emailTemplates/render.ts");
  const layoutSource = options.layout ? await readFile(options.layout, "utf8") : null;
  if (layoutSource !== null) {
    const layoutCheck = checkEmailTemplate(catalog.EMAIL_LAYOUT_KIND, layoutSource, null);
    if (!layoutCheck.ok) {
      console.error("The --layout file does not pass its own check. Run this script on it with the kind `layout` first.");
      process.exit(1);
    }
  }
  const context = {
    organisation: "Riverside Makers",
    organisationUrl: "https://events.example.org/riverside-makers",
    organisationLogoUrl: null,
    platformName: "Yuyu Events",
    platformHeader: '<div style="padding: 24px; text-align: center; font-weight: 700; font-size: 18px;">Yuyu Events</div>',
    platformFooter: "This email was sent by Yuyu Events.",
    accentColor: null,
  };
  // A layout is previewed around the Standard email of the first opt-out kind,
  // so its {{#if unsubscribeUrl}} footer shows as it will in those emails.
  previewKind = isLayout ? catalog.EMAIL_TEMPLATE_KINDS.find((entry) => entry.optOut).id : kind;
  const email = isLayout
    ? composeTemplatedEmail({ kind: previewKind, content: null, layout: { html: check.html }, context, values: catalog.sampleValues(previewKind) })
    : composeTemplatedEmail({ kind, content: { html: check.html, subject }, layout: layoutSource === null ? null : { html: layoutSource }, context, values: catalog.sampleValues(kind) });
  preview = email ?? false;
  if (email) await writeFile(options.preview, email.html);
}

if (options.json) {
  console.log(JSON.stringify({ kind, ok: check.ok, fullDocument: check.fullDocument, issues: check.issues, cleanedHtml: check.html, preview: preview ? { subject: preview.subject, text: preview.text, file: options.preview } : null }, null, 2));
} else {
  const label = { error: "ERROR", warning: "WARNING", cleaned: "CLEANED" };
  for (const issue of check.issues) console.log(`${label[issue.severity]}${issue.line ? ` (line ${issue.line})` : ""}: ${issue.message}`);
  if (check.issues.length === 0) console.log("No issues.");
  console.log(check.ok ? `OK: this ${isLayout ? "layout" : `"${kind}" template`} can be saved${check.fullDocument && !isLayout ? " (a complete HTML email, sent without the layout)" : ""}.` : "NOT OK: fix the errors above before saving.");
  if (preview === false) console.log("The draft passed its check but could not be rendered with sample values.");
  if (preview) {
    console.log(`\nPreview written to ${options.preview}\nSubject: ${preview.subject}\n\nPlain-text part:\n${preview.text}`);
    if (isLayout) console.log(`\n(The layout is previewed around Yuyu's "${previewKind}" email, which people can unsubscribe from.)`);
    const unsubscribeUrl = String(catalog.sampleValues(previewKind).unsubscribeUrl ?? "");
    if (catalog.offersUnsubscribe(previewKind) && unsubscribeUrl && !preview.html.includes(unsubscribeUrl)) {
      console.log(`\nNote: the rendered ${isLayout ? "layout" : "email"} has no {{unsubscribeUrl}} link, so Yuyu adds its own unsubscribe line at send time.`);
    }
  }
}
process.exit(check.ok && preview !== false ? 0 : 1);
