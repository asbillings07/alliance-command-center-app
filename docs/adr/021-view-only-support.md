# ADR-021 · View-only support sessions

**Proposed for product and security review.** Extends [Platform Operations](010-platform-operations-architecture.md). Design issue [#166](https://github.com/asbillings07/alliance-command-center-app/issues/166) precedes implementation [#180](https://github.com/asbillings07/alliance-command-center-app/issues/180). The [interactive walkthrough](../product-design/view-only-support.html) uses synthetic people and alliances.

## What support can answer

A leader says “I can enter scores, but I can't see Screenshots.” Platform Logs can establish what happened during a past import. A temporary support view can answer a different question: which capture methods would this account see in this alliance **now**, and why? A role picker alone would miss account-specific rollout, membership and consent. Even an accurate server-side view cannot reproduce an old tab, device layout, unsaved work or a past rollout decision.

Start from the existing Platform → Support → alliance detail. Choose a current collaborator from that alliance, review their actual role and enter a reason. Re-authenticate as the operator and confirm the scope. In the support view show the capture-method availability using existing capability, targeting and consent decisions. Show the effective result and a concise reason such as “Outside screenshot pilot” or “First-use setup required.” Share pure decision functions and presentational components. Do not mount interactive tenant pages or invoke capture or consent handlers. Limit this first surface to capture availability. An account with only member self-access has a different entry point and is out of scope for this first surface.

## Capability matrix

| Surface or action | Proposed behavior |
|---|---|
| Existing Platform alliance diagnostics and import logs | Continue through existing Platform authorization. An operator can investigate here before starting a session. |
| View a current collaborator’s capture choices | Require a live support session for this operator, alliance and subject. Compute the intersection of the subject's current access and this surface's explicit field allowlist. |
| Ordinary member, removed membership or unsupported screen | Explain the unavailable view without returning tenant content. Never substitute a leader role. |
| Raw screenshots, extracted text, player scores or names, leadership notes, uploaded files and exports | Exclude from the support response, including image URLs, preload data and hidden controls. |
| Submit, retry, save, confirm, change consent, send email, run a job, grant access or change accounts | Deny. Viewing produces no tenant writes, spend, user activity or release-readiness evidence. |
| Exit or revoke | Operator exits, an authorized Platform admin revokes, or the current alliance owner ends access for their alliance. These are audited support controls. |

## Session and audit

- Propose a 15-minute absolute expiry with no renewal. Require proof of the operator's own fresh authentication within five minutes at start. Support every enabled sign-in method only where freshness can be verified. A recently refreshed application cookie alone is insufficient.
- Bind one opaque server-side session to the initiating operator and login session, subject membership and alliance. Use a dedicated Platform route. Keep the operator's authentication identity intact. Store no customer token and create no alliance membership. A new session ends the operator's previous one. Ordinary tenant routes continue to require real membership.
- Require a short reason visible to the owner, with guidance to omit personal or secret information. In the same transaction as session creation, record the grant and make it visible in the owner's support-access history. Proposed policy allows support to start on a reported problem without waiting for an owner to sign in. Owners can immediately revoke; advance owner approval is a separate product choice.
- On every read, verify the operator’s current platform grant and login session version, the exact subject membership, alliance, current permissions, unexpired session and enabled support feature. Read through alliance-scoped queries with explicit selected fields. Never use operator privileges or a dual-role operator's own alliance membership to fill a missing subject permission. Disable shared caches, prefetch and persistent client storage for support content.
- A persistent banner names the alliance, subject, role, actual operator, expiry in local time and **Exit support view**. On expiry, revocation, sign-out or loss of access, clear visible content and return a neutral ended/denied screen. Revalidate open tabs on return to focus, on back navigation and periodically while visible; server checks apply immediately. Displayed information cannot be recalled after someone has seen it.
- Platform audit events include start, allowed surface viewed, denied operation, exit, expiry and revocation. Record the session ID, operator and subject IDs, alliance, time, surface/action code and outcome; record the reason once. Attribute owner/admin revocation to its actual actor. Do not include raw payloads, tokens, OCR data or credentials. Propose 90-day retention with scheduled deletion, including the reason. Owner history is limited to their alliance and excludes unrelated Platform investigations.
- Record start and first disclosure durably before revealing tenant-derived results; fail closed on unavailable audit storage. Make end events idempotent, record effective expiry even if no tab remains open, and always invalidate access even if audit delivery is temporarily unavailable. Use a durable lifecycle/outbox for reconciliation. [#86](https://github.com/asbillings07/alliance-command-center-app/issues/86) and [#79](https://github.com/asbillings07/alliance-command-center-app/issues/79) can consume the same events.

## Verification before activation

| Risk | Required evidence |
|---|---|
| Operator acting as a customer or crossing alliances | Real-database fixtures with two alliances, a multi-alliance subject and a dual-role operator. Verify operator attribution, exact membership scoping and absence of synthetic memberships. |
| Wrong diagnosis from duplicated permissions | Compare the tenant and support results for eligible Leader, excluded Leader, Viewer, revoked consent, first-use consent, disabled rollout and a removed member. Verify existing access logic is shared. |
| Direct URL or forged request bypasses controls | Check server reads, actions, APIs, downloads and background entry points independently. Session lifecycle changes require authenticated same-origin requests and CSRF protection. A session handle in another login has no effect. |
| Stale or concurrent session | Exercise expiry, logout, operator grant and subject-role changes, owner revocation, two tabs, back navigation, replay and concurrent end/read. Verify denied pages return no protected payload. |
| Support contaminates operational data | Compare tenant writes, emails, OCR calls, spend and customer telemetry before/after an entire walkthrough. Only the support audit should grow. |
| Operator or owner cannot tell what happened | Browser QA on desktop, tablet and phone for start/cancel, re-auth failure, active view, exit, expiry, denial and owner history/revocation. Verify focus and the exit action stay accessible. |

## Decision gate

Review scope, the owner notification/approval policy, session duration and audit retention before accepting this ADR. Then split #180 into bounded implementation slices and use the isolated QA environment with synthetic records first. Production activation requires a separate release decision.
