# Quick citation groups

This change starts disabled. It covers the web quick citation box for signed-in users. Most single inputs continue through the existing handler. Explicit EU instruments, stand-alone short references and ambiguous pastes open review. Word and bibliography retain their own entry points.

## Release order

1. Check the target database for the current recovery and usage RPCs, pooled free sources, open-ended passes and the owner/request uniqueness constraint on citation history. Some of these definitions live in migration drafts. Check their installed versions individually and avoid bulk-applying drafts.
2. In an isolated database, review and apply only `supabase/migration-drafts/20261229000000_quick_citation_groups.sql` after confirming those dependencies. Run the verification below before any production migration. The migration aborts on missing signatures or history identity. It does not replace existing usage functions.
3. Deploy `citation-chat` with its local imports. Keep the browser switch off while checking the server. Enable the server with `QUICK_CITATION_GROUPS=1`. The existing authenticated `verify-source` endpoint is required for legacy formatter output.
4. Build the web client with `VITE_QUICK_CITATION_GROUPS=1` only for the environment under test. Check the same cases using the actual browser clipboard and a fresh sign-in. Repeat this order for production only after approval and successful verification.

## Verification

Run `npx vitest run src/test/quick --minWorkers=1 --maxWorkers=2` for the offline cases. The HTTP tests mock the transport. The SQL tests run in PGlite with synthetic accounts and mocked external providers. PGlite serializes requests. Use separate PostgreSQL sessions for the concurrency checks.

- Verify that the group RPCs reject ordinary client roles. Check that a different owner cannot retrieve a receipt, including after changing projects.
- Submit the same group UUID from two sessions. Verify one history row, one provider dispatch per eligible position and one net unit per completed billable position. With only one unit remaining, race two different groups requesting that unit and check that at most one succeeds.
- Fail one item, retry the failed request ID twice concurrently and replay the original create. Only one successor can run. Check the original bucket for the refund and ensure the successful sibling is unchanged. Exercise trial, pass, referral and administrator accounts.
- Compare visible text, rich and plain clipboard content and reopened history. Check two laws, a law with a case, an article with a book, a semicolon in a quoted title, GDPR with a preceding or following short reference, and a detached short reference at zero balance.
- Check a normal single citation, the Word add-in and bibliography with both switch settings. Verify live provider behavior only with authorized test accounts and spend.

## Recovery and rollback

On a lost response, look up the original group. A status read reclaims unstarted reservations after the start deadline. A worker that loses its start acknowledgement can release its own claim before contacting a provider. After dispatch an uncertain outcome stays reserved and requires reconciliation against the usage and provider records. Do not replay provider work or grant a second charge to resolve uncertainty.

To stop new group requests, revert the flagged browser build. Keep the server available for status checks while in-flight requests settle, then turn off the server switch. Retain the ledger and history for recovery. The change does not reconstruct previously truncated history.
