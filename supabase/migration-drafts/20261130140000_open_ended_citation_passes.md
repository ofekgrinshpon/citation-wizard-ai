# Staged release: Pro / Master on the existing Takbull page

Pro: ₪39 for 100 citations. Master: ₪65 for 250 citations. No time limit.
The verified existing checkout page (3CxDl) already shows the new names and source counts.
Preserve the exact URL, signed callback, order references, and amount mapping. No new provider configuration or separate callback is required by this draft.

- Apply the guarded migration only after release approval. The new catalogue starts off. Do not treat a checkout label as proof of a granted balance.
- Coordinate the cutover with the application and terms. Keep already settled legacy orders unchanged. A legacy pending order remains on its legacy terms unless a separate cutover policy explicitly upgrades unpaid orders opened on the same page; resolve this before release, because old references can see the new copy. Do not blindly cancel or discard pending payment callbacks.
- Verify in staging: both amounts, correct checkout reference on signed payment, duplicate, amount selection, active balance, and debit/refund. In production, do not make a real charge without separate consent.
- Turning the new catalogue off must not revoke purchased balances or block signed late settlement. Keep the same receiver and pause new sales rather than returning customers to a mismatched catalogue.

Optional separate cutover draft: 20261130140001_open_ended_cutover.sql. It upgrades only still-unsettled legacy orders to the better terms the existing page now advertises, preserving identity, price, and quota; it does not modify settled balances. Do not apply without approval covering that policy.
