# Agent references

[Documentation index](../README.md) · [AGENTS.md](../../AGENTS.md)

Precise, self-contained references written for AI agents: coding agents
working on Yuyu, and assistants that help an organisation with Yuyu content.
The rest of `docs/` explains Yuyu to people; these pages give an agent the
exact rules the code enforces, worked examples that are known to pass, and a
way to check its own output. `AGENTS.md` still governs how agents change the
code.

| Reference | For | Checked by |
| --- | --- | --- |
| [Email templates](email-templates.md) | Drafting organisation email layouts and content templates that pass `checkEmailTemplate` and render well in mail apps: the template language, every kind and value, what the sanitiser keeps, private links, the unsubscribe link and footer fallback, mail-client rules, worked examples, a pre-flight checklist and how to validate a draft (`npm run email-template:check`) | `tests/unit/agent-email-template-guide.test.ts` |

## Writing a new agent reference

- Write for an agent that has only this page: name the source files, state
  every rule exactly, and prefer a table to prose.
- Verify each rule against the code, and run every worked example through the
  real check in a unit test.
- Generate anything that lists code values (kinds, values, scopes, limits)
  from the code with a script, between `<!-- BEGIN:generated:… -->` and
  `<!-- END:generated:… -->` markers, and make a unit test fail when the page
  and the code disagree, so it cannot drift.
- Add the page to the table above and link it from the matching
  human-facing document.
