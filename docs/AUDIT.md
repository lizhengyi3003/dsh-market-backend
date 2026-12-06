# Project review · 2026-12-06

See the [frontend review record](https://github.com/lizhengyi3003/dsh-market-frontend/blob/main/docs/AUDIT.md) for the combined repository, layout and deployment evidence.

## Backend-specific checks

- Controllers are divided by catalog, administration, identity, Agent and public integration. Administrator account and role operations live with management routes. Public catalog reads select their own response fields.
- Every administration endpoint checks its permission on the server, including GET requests. Sessions are tied to verified user IDs; role changes revoke management sessions. Inputs use strict Zod schemas, database queries use parameterized Prisma APIs, and internal exceptions do not expose stack traces or secrets.
- Upstream requests use an HTTPS hostname allowlist, reject private and non-routable DNS answers and redirects, and cap request duration and response bytes. Cached file paths accept canonical UUIDs only; snapshot names derive from SHA-256 digests.
- Identity requests preserve passwords and require email verification. New passwords use salted scrypt `N=32768, r=8, p=3`; existing `N=16384, r=8, p=1` hashes remain accepted and are upgraded on successful login. Unknown serialized cost profiles are rejected without using attacker-provided work factors. This matches an OWASP-listed scrypt parameter set. [OWASP Password Storage Cheat Sheet](https://cheatsheetseries.owasp.org/cheatsheets/Password_Storage_Cheat_Sheet.html)
- The Agent requires a user session, scopes task reads to the owner, and exposes three read-only catalog tools. It does not receive database credentials, administrator tools, shell access or filesystem access.
- HTTP security regression checks cover private cache headers, malformed identity payloads, cross-origin writes, early-data replay rejection, logout with an empty request body and removed legacy admin routes.
- Verification: 77 unit tests, 28 disposable PostgreSQL integration tests, lint, formatting, build and production dependency audit passed. No production dependency vulnerability at high or critical severity was reported.

The remaining shared-zone Cloudflare rate-limit and edge-probe limits are documented in the [combined review record](https://github.com/lizhengyi3003/dsh-market-frontend/blob/main/docs/AUDIT.md).

## Follow-up verification and static analysis

The download controller rejects non-UUID or non-`.tgz` names before querying an artifact. Cache lookup normalizes UUID casing; filesystem reads and deletions use the database artifact ID. Invalid HTTP paths are covered by an injected HTTP regression test that asserts no artifact lookup occurs. Integration coverage also reads a verified artifact using an uppercase UUID.

Current local checks: 77 backend unit tests, lint, formatting, build and production dependency audit passed. The prior main revision passed 28 isolated PostgreSQL integration tests; the follow-up revision must pass the same CI job before merge. CodeQL findings and their data-flow review are recorded in [STATIC_ANALYSIS.md](STATIC_ANALYSIS.md).
