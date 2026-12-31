# D4 performance and private chat pilot

The public release and any paid evaluation are separate operations. This change leaves existing access, provider, billing, document and transport policies in force. No migration is needed.

## Compare the author paths

The existing private smoke launcher accepts `research_variant` values `d4` and `d4_fast` with its usual synthetic question, unique label and background flag. The original arm keeps the existing serial observer and schema. The new arm keeps the research model, effort, step limits, tools, question and source permissions. It omits downstream-writer fields, removes repeat content in model requests, suggests optional groups of independent calls, and overlaps coverage review with the evidence chain. Neither reviewer can send edits to the author. Each model or search call can incur costs. The gateway has no run-level dollar stop here.

Use matched new questions, alternate arm order and compare the complete answers blind. Score accuracy of cited passages, counterarguments, application and missing issues independently. Review questionable sources by hand. Compare actual grouped turns, rereads, number of research calls, input and cached tokens, cost per usable answer, submission time, time through audit, and failed or partial deliveries. A run with a failed provider or missing attempt accounting must be listed separately. Check usage across resumed chunks before interpreting differences.

## Chat path

Keep V2_D4_CHAT_ADMINS absent or empty to disable new enrollments. For a controlled pilot it is a comma-separated list of exact authenticated administrator IDs within the existing planner cohort. An eligible first message in a new conversation must be a planned text-only answer with public research allowed, no prior messages, no files, and no nonstandard provider, historical cut-off or special formatting contract. Plain minimum or maximum body word limits are supported. An administrator's usage consume must confirm zero-delta status. The server sets d4_chat on that job only. Unenrolled requests retain their ordinary path. Removing the allowlist stops new enrollments. An existing checkpoint retains its policy and owner. Deploy the matching clarification client before enabling any account.

A reading note is a link to a public document that contains a matched passage attached to a claim used in the answer. It does not certify every legal conclusion. Warnings accompany incomplete, narrowed or disputed findings. A submission with no eligible reading or unsafe authored markers has no delivery credit. Check clarification, history, export, stop/restart and the existing retry path in the chat before wider exposure.

## Measurement

In a private comparison, inspect result.telemetry.research_experiment. For a preview job, inspect result.telemetry.d4_chat. Group provider attempts by run ID including each resumed invocation. The ordinary planner is a separate attempt keyed by the client request ID. Include it once in a product cost. Measure end-to-end through first visible answer in the client separately from research, accounting for any waits for the user. Never treat bytes or cached token counts as an invoice.

The offline replay in src/test/d4Efficiency.test.ts scripts eight local reads. It checks exact excerpts and compares serialized input plus tool definitions for fixed single reads and pairs. Pairing is a model choice in live use. No model quality, service latency or price can be inferred from that fixture alone.
