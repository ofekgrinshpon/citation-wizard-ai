# Admin research in legal-research-v2

Design B uses the D6 autonomous loop, with search result grouping, targeted passage reads and source locators. Source selection and drafting stay with the research agent. The external audit and the existing chat delivery checks still apply. There is no indexing, shared ingestion or migration in this change.

Only the authenticated admin chat handler can enroll an application job. It checks the server role, planning cohort, owner and zero-debit admin result. Enrollment requires a new first-turn text answer with an eligible external research plan. Files, follow-ups, scoped or historical plans, source search and academic writing retain their existing paths. The internal experiment endpoint still requires its own authorization.

New B jobs use the tested SOL 6.1 medium gateway configuration, including when ordinary V2 uses the direct transport. This choice occurs once before research. No provider failover is added. Resumes validate the saved engine and job binding. Check the saved job result at `debug.telemetry.d4_chat.variant` for `design_b` and verify delivery separately in the conversation.

With no engine setting or legacy cohort, eligible admin research defaults to B. An existing explicit legacy D4 cohort takes precedence unless `V2_ADMIN_RESEARCH_ENGINE=design_b` is set. Set `V2_ADMIN_RESEARCH_ENGINE=v2` to stop new enrollments. Unknown explicit values also keep ordinary V2. Keep the compatible function deployed until pending and paused B jobs finish.
