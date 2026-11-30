# Staged release: Pro / Master packs

Pro: ₪39 for 100 citations. Master: ₪65 for 250 citations. No term. Do not run this migration against production without release approval. Older pending orders and balances keep their terms.

1. Prepare a **different**, dedicated Takbull payment page. Confirm prices, package names, ILS, the signed callback format and that the page forwards the exact server-supplied c_id as ExternalCustomerId. Point it to takbull-open-ended-webhook. Do not replace the old page or receiver.
2. In a staging project or provider test mode, install the guarded SQL and the checkout and new webhook functions. Configure the actual page ID and separate signing key in the new function's server settings. Keep the old key, endpoint and page unchanged. The new endpoint stays disabled unless explicitly enabled. It does not log the payload.
3. Test each amount, activation only after payment, duplicate delivery, wrong signature/reference/page, late settlement on each generation, and debit/refund/remaining balance. Verify the provider's checkout localization and the return path do not promise a timed package.
4. For approved production cutover only, apply the guarded SQL with the new catalogue still off, deploy the two functions, and verify the signed callback path. Set the verified open_ended_page_id and enable open_ended_enabled when coordinating the UI/terms rollout. Do not publish the UI before the new page is verified. No checkout or grant should rely on the payment return page.
5. To stop new sales after cutover, turn off the new catalogue, not settlement. Keep the page ID, signature key, and receiver for outstanding payment events. Already granted balances are not modified. The old UI can only create legacy orders when the legacy catalogue is selected.
