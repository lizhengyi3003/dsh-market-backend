# Static analysis review · 2026-12-06

CodeQL uses the extended JavaScript/TypeScript query suite. A successful analysis job means the scan ran; it does not mean that no alerts exist. Alerts are reviewed against the actual source and regression tests before their status is changed.

## Artifact path boundary

Alerts #12, #13, #19 and #20 identify request IDs reaching filesystem operations. The follow-up validates the tarball suffix and UUID at the HTTP boundary, normalizes UUID case, and derives read/delete paths from the database row ID after lookup. `CacheService.path` independently rejects path separators and malformed IDs. HTTP tests reject invalid filenames before lookup; integration tests verify uppercase UUIDs resolve the same file. The final CodeQL analysis determines whether these flows are automatically closed.

## Reviewed intentional data flows

- #10 (`js/insufficient-password-hash`): the reported sink is the SHA-256 helper in `identity.ts`. This helper hashes high-entropy session/captcha tokens; it never stores a password digest. The flow passes a returned user's email into an OTP workflow. Password creation and verification use `password.ts` with randomly salted scrypt `N=32768, r=8, p=3`; OTP values use HMAC-SHA256 with the server secret. Legacy password hashes are upgraded after successful login. `password.test.ts` and the identity integration suite verify these boundaries.
- #18 (`js/user-controlled-bypass`): a validated code-purpose enum selects registration, reset or administrator verification. The administrator branch requires a consumed CAPTCHA proof, an existing privileged account and a valid password. Changing purpose cannot grant a role: challenge redemption separately checks the stored purpose, and administrator login verifies the password, privilege and administrator-purpose OTP. The identity integration suite checks wrong-purpose redemption, ordinary-user administrator OTP rejection and password-plus-OTP login.
- #16 and #17 (`js/http-to-file-access`): copying bounded upstream JSON to a local registry cache or synchronization snapshot is intended application behavior. Destination paths are derived from a SHA-256 package-name/content digest under fixed data directories, never an upstream filename. Upstream hosts and addresses are allowlisted, redirects are rejected, body size/time are bounded and JSON is parsed before persistence. Stored JSON is data, never executable code. The controlled persistence suite verifies snapshots, malformed JSON and recovery.

These four intentional flows may be marked false positive only with the corresponding explanation on the exact alert. Do not suppress query families or disable CodeQL. A new flow to an arbitrary path, password SHA-256 sink or unbound administrator challenge requires a new review.
