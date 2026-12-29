# Contributing to Yuyu

Thanks for helping make free community events easier to run. Yuyu is built in
the open at [github.com/twilighty-abhi/yuyu](https://github.com/twilighty-abhi/yuyu).

## Ways to help

- **Report a bug.** [Open an issue](https://github.com/twilighty-abhi/yuyu/issues/new/choose)
  and pick **Bug report**. The form asks what you expected, what happened, the
  steps to repeat it, your browser or device and, for self-hosted installs, the
  Yuyu version (a release tag such as `v0.5.0`, or the commit you deployed).
- **Report a documentation problem.** Pick **Documentation problem** when the
  docs, the help centre or the README are wrong, unclear or missing something.
- **Suggest an idea.** Start a thread in
  [Discussions](https://github.com/twilighty-abhi/yuyu/discussions). Describe the
  problem your community has before the solution you have in mind.
- **Pull requests.** Yuyu does not accept outside contributions for now; code
  changes come from the core team. The rest of this guide describes how the team
  works.

## Code of Conduct

Everyone taking part in Yuyu's issues, discussions, pull requests and developer
wiki is expected to follow the [Code of Conduct](CODE_OF_CONDUCT.md). Report
unacceptable behaviour privately to the maintainers, never in a public issue,
discussion or pull request.

## Security issues

Please **don't** report a vulnerability in a public issue, discussion or pull
request. Report it privately to the maintainers through GitHub's private
vulnerability reporting: [report a vulnerability](https://github.com/twilighty-abhi/yuyu/security/advisories/new)
(the repository's **Security** tab, **Report a vulnerability**). Give them
time to fix it before you disclose it. Include the affected page, route or component, the
steps to reproduce it and the impact, and never include real secrets, tokens or
personal data. The security model is described in
[docs/SECURITY.md](docs/SECURITY.md).

## Developer docs

The developer docs at [https://yuyu-wiki.hi-480.workers.dev/](https://yuyu-wiki.hi-480.workers.dev/) explain how Yuyu is built: architecture, each
feature module, the APIs and webhooks, the design system, deployment and
testing. Start there before reading the code. The documents in `docs/` remain
the source of truth.

## Local setup

See [docs/DEVELOPMENT.md](docs/DEVELOPMENT.md). In short:

```bash
npm install
docker compose up -d
cp .env.example .env
npm run db:migrate
npm run dev
```

Never commit `.env` or real secrets.

## Before opening a pull request

1. Read [AGENTS.md](AGENTS.md). It covers the Next.js 16 rules, product boundaries
   and the security model every change must keep.
2. Keep each change focused, and match the surrounding code's style.
3. Run at least:

   ```bash
   npm run lint
   npx tsc --noEmit
   npm run test:unit
   ```

   Changes to authorization, mutations, public routes, the API or deployment need
   the stronger checks in [docs/TESTING.md](docs/TESTING.md). The integration
   suite needs `TEST_DATABASE_URL` pointing at a separate, disposable database,
   never your development one.
4. UI changes follow [docs/DESIGN.md](docs/DESIGN.md). Check light and dark mode
   and a 360px-wide screen. Don't restyle organiser logos, covers or colours with
   Yuyu's brand.
5. Database changes need a reviewed Prisma migration.
6. Describe what changed and how you tested it in the pull request.

## Product boundaries

Yuyu is for **free** events. Contributions that add payments, ticket sales, ads or
third-party trackers won't be accepted.

## License

Yuyu is licensed under the GNU Affero General Public License v3.0 only
(`AGPL-3.0-only`); see [LICENSE](LICENSE). Copyright (C) 2026 Abhiram.
