import { createClient } from "npm:@supabase/supabase-js@2";
import { createTakbullPageObserver } from "../takbull-page-observer/handler.ts";
import { isOpenEndedTakbullPageId } from "../_shared/takbullPagePayment.ts";
import { settleAuthenticatedPagePayment } from "../_shared/takbullPageSettlement.ts";

// This endpoint must have a different, page-dedicated HMAC key. Its fixed
// page ID is passed separately from all data supplied by the payment payload.
const observer = createTakbullPageObserver({
  // This endpoint never logs payload shape and never acknowledges an unconfigured payment.
  readActive: () => Deno.env.get("TAKBULL_OPEN_ENDED_WEBHOOK_ENABLED") === "true",
  readPageKey: () => {
    const candidate = Deno.env.get("TAKBULL_OPEN_ENDED_WEBHOOK_HMAC_KEY");
    const legacy = Deno.env.get("TAKBULL_PAGE_WEBHOOK_HMAC_KEY");
    return candidate && legacy && candidate !== legacy ? candidate : undefined;
  },
  record: () => {},
  settle: async payload => {
    const pageId = Deno.env.get("TAKBULL_OPEN_ENDED_PAGE_ID");
    const url = Deno.env.get("SUPABASE_URL");
    const key = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
    if (!isOpenEndedTakbullPageId(pageId) || !url || !key) return "unavailable";
    const service = createClient(url, key, { auth: { persistSession: false, autoRefreshToken: false } });
    return settleAuthenticatedPagePayment(payload, {
      enabled: async () => true, // DB checks the pinned page and settlement readiness, including delayed callbacks.
      settle: async payment => {
        const { data, error } = await service.rpc("settle_citation_pass_order_for_page", {
          _page_id: pageId, _reference: payment.reference, _transaction_id: payment.transactionId,
          _order_number: payment.orderNumber, _amount_ils: payment.amountIls, _currency: payment.currency,
          _order_status: payment.orderStatus, _status_code: payment.statusCode,
        });
        return error || data?.disabled === true ? null : data;
      },
    });
  },
});

Deno.serve(observer);
