export type Json =
  | string
  | number
  | boolean
  | null
  | { [key: string]: Json | undefined }
  | Json[]

export type Database = {
  // Allows to automatically instantiate createClient with right options
  // instead of createClient<Database, { PostgrestVersion: 'XX' }>(URL, KEY)
  __InternalSupabase: {
    PostgrestVersion: "14.4"
  }
  public: {
    Tables: {
      academic_sessions: {
        Row: {
          chapters: NonNullable<Json>
          created_at: string
          current_chapter: number
          current_run_chapter_idx: number | null
          current_run_id: string | null
          current_run_step: string | null
          id: string
          last_academic_action: string | null
          max_reached_step: string
          outline: string
          project_id: string | null
          proposed_questions: NonNullable<Json>
          research_question: string
          source_registry: NonNullable<Json>
          updated_at: string
          user_id: string
          wizard_step: string
        }
        ComputedFields: never
        Insert: {
          chapters?: NonNullable<Json>
          created_at?: string
          current_chapter?: number
          current_run_chapter_idx?: number | null
          current_run_id?: string | null
          current_run_step?: string | null
          id?: string
          last_academic_action?: string | null
          max_reached_step: string
          outline?: string
          project_id?: string | null
          proposed_questions?: NonNullable<Json>
          research_question?: string
          source_registry?: NonNullable<Json>
          updated_at?: string
          user_id: string
          wizard_step: string
        }
        Update: {
          chapters?: NonNullable<Json>
          created_at?: string
          current_chapter?: number
          current_run_chapter_idx?: number | null
          current_run_id?: string | null
          current_run_step?: string | null
          id?: string
          last_academic_action?: string | null
          max_reached_step?: string
          outline?: string
          project_id?: string | null
          proposed_questions?: NonNullable<Json>
          research_question?: string
          source_registry?: NonNullable<Json>
          updated_at?: string
          user_id?: string
          wizard_step?: string
        }
        Relationships: [
          {
            foreignKeyName: "academic_sessions_project_id_fkey"
            columns: ["project_id"]
            isOneToOne: false
            referencedRelation: "projects"
            referencedColumns: ["id"]
          },
        ]
      }
      active_operations: {
        Row: {
          last_heartbeat_at: string
          operation_id: string
          operation_type: string
          project_id: string | null
          release_reason: string | null
          released_at: string | null
          started_at: string
          status: string
          user_id: string
        }
        ComputedFields: never
        Insert: {
          last_heartbeat_at?: string
          operation_id: string
          operation_type: string
          project_id?: string | null
          release_reason?: string | null
          released_at?: string | null
          started_at?: string
          status?: string
          user_id: string
        }
        Update: {
          last_heartbeat_at?: string
          operation_id?: string
          operation_type?: string
          project_id?: string | null
          release_reason?: string | null
          released_at?: string | null
          started_at?: string
          status?: string
          user_id?: string
        }
        Relationships: []
      }
      activity_logs: {
        Row: {
          action: string
          created_at: string
          details: Json | null
          id: string
          project_id: string | null
          user_id: string
        }
        ComputedFields: never
        Insert: {
          action: string
          created_at?: string
          details?: Json | null
          id?: string
          project_id?: string | null
          user_id: string
        }
        Update: {
          action?: string
          created_at?: string
          details?: Json | null
          id?: string
          project_id?: string | null
          user_id?: string
        }
        Relationships: [
          {
            foreignKeyName: "activity_logs_project_id_fkey"
            columns: ["project_id"]
            isOneToOne: false
            referencedRelation: "projects"
            referencedColumns: ["id"]
          },
        ]
      }
      ai_cost_events: {
        Row: {
          attempt_seq: number
          cached_input_tokens: number | null
          capture_status: string
          citation_tokens: number | null
          completion_latency_ms: number | null
          created_at: string
          endpoint: string
          estimate_complete: boolean
          estimated_usd: number | null
          event_kind: string
          feature: string
          function_name: string
          header_latency_ms: number | null
          http_status: number | null
          id: string
          input_tokens: number | null
          latency_complete: boolean
          latency_ms: number
          model: string | null
          origin: string
          outcome: string
          output_tokens: number | null
          price_version: string
          provider: string
          provider_reported_usd: number | null
          provider_request_id: string | null
          reasoning_tokens: number | null
          request_count: number | null
          requested_model: string | null
          response_model: string | null
          search_context_size: string | null
          search_queries: number | null
          stage: string
          telemetry_batch_id: string | null
          telemetry_request_id: string | null
          total_tokens: number | null
        }
        ComputedFields: never
        Insert: {
          attempt_seq: number
          cached_input_tokens?: number | null
          capture_status?: string
          citation_tokens?: number | null
          completion_latency_ms?: number | null
          created_at?: string
          endpoint: string
          estimate_complete?: boolean
          estimated_usd?: number | null
          event_kind?: string
          feature: string
          function_name: string
          header_latency_ms?: number | null
          http_status?: number | null
          id: string
          input_tokens?: number | null
          latency_complete?: boolean
          latency_ms: number
          model?: string | null
          origin?: string
          outcome: string
          output_tokens?: number | null
          price_version: string
          provider: string
          provider_reported_usd?: number | null
          provider_request_id?: string | null
          reasoning_tokens?: number | null
          request_count?: number | null
          requested_model?: string | null
          response_model?: string | null
          search_context_size?: string | null
          search_queries?: number | null
          stage: string
          telemetry_batch_id?: string | null
          telemetry_request_id?: string | null
          total_tokens?: number | null
        }
        Update: {
          attempt_seq?: number
          cached_input_tokens?: number | null
          capture_status?: string
          citation_tokens?: number | null
          completion_latency_ms?: number | null
          created_at?: string
          endpoint?: string
          estimate_complete?: boolean
          estimated_usd?: number | null
          event_kind?: string
          feature?: string
          function_name?: string
          header_latency_ms?: number | null
          http_status?: number | null
          id?: string
          input_tokens?: number | null
          latency_complete?: boolean
          latency_ms?: number
          model?: string | null
          origin?: string
          outcome?: string
          output_tokens?: number | null
          price_version?: string
          provider?: string
          provider_reported_usd?: number | null
          provider_request_id?: string | null
          reasoning_tokens?: number | null
          request_count?: number | null
          requested_model?: string | null
          response_model?: string | null
          search_context_size?: string | null
          search_queries?: number | null
          stage?: string
          telemetry_batch_id?: string | null
          telemetry_request_id?: string | null
          total_tokens?: number | null
        }
        Relationships: []
      }
      citation_history: {
        Row: {
          citation_request_id: string | null
          created_at: string
          formatted_output: string
          id: string
          is_verified: boolean | null
          project_id: string | null
          raw_input: string
          source_type: string | null
          user_id: string | null
        }
        ComputedFields: never
        Insert: {
          citation_request_id?: string | null
          created_at?: string
          formatted_output: string
          id?: string
          is_verified?: boolean | null
          project_id?: string | null
          raw_input: string
          source_type?: string | null
          user_id?: string | null
        }
        Update: {
          citation_request_id?: string | null
          created_at?: string
          formatted_output?: string
          id?: string
          is_verified?: boolean | null
          project_id?: string | null
          raw_input?: string
          source_type?: string | null
          user_id?: string | null
        }
        Relationships: [
          {
            foreignKeyName: "citation_history_project_id_fkey"
            columns: ["project_id"]
            isOneToOne: false
            referencedRelation: "projects"
            referencedColumns: ["id"]
          },
        ]
      }
      citation_pass_config: {
        Row: {
          checkout_enabled: boolean
          currency: string
          open_ended_enabled: boolean
          page_id: string
          page_url: string | null
          settlement_enabled: boolean
          singleton: boolean
        }
        ComputedFields: never
        Insert: {
          checkout_enabled?: boolean
          currency?: string
          open_ended_enabled?: boolean
          page_id?: string
          page_url?: string | null
          settlement_enabled?: boolean
          singleton?: boolean
        }
        Update: {
          checkout_enabled?: boolean
          currency?: string
          open_ended_enabled?: boolean
          page_id?: string
          page_url?: string | null
          settlement_enabled?: boolean
          singleton?: boolean
        }
        Relationships: []
      }
      citation_pass_orders: {
        Row: {
          activated_at: string | null
          amount_ils: number
          created_at: string
          expires_at: string | null
          id: string
          offer_id: string
          original_offer_id: string | null
          provider_order_number: string | null
          reference: string
          source_count: number
          sources_remaining: number
          status: string
          transaction_id: string | null
          user_id: string
        }
        ComputedFields: never
        Insert: {
          activated_at?: string | null
          amount_ils: number
          created_at?: string
          expires_at?: string | null
          id?: string
          offer_id: string
          original_offer_id?: string | null
          provider_order_number?: string | null
          reference?: string
          source_count: number
          sources_remaining: number
          status?: string
          transaction_id?: string | null
          user_id: string
        }
        Update: {
          activated_at?: string | null
          amount_ils?: number
          created_at?: string
          expires_at?: string | null
          id?: string
          offer_id?: string
          original_offer_id?: string | null
          provider_order_number?: string | null
          reference?: string
          source_count?: number
          sources_remaining?: number
          status?: string
          transaction_id?: string | null
          user_id?: string
        }
        Relationships: [
          {
            foreignKeyName: "citation_pass_orders_user_id_fkey"
            columns: ["user_id"]
            isOneToOne: false
            referencedRelation: "profiles"
            referencedColumns: ["id"]
          },
        ]
      }
      citation_pass_usage: {
        Row: {
          created_at: string
          order_id: string
          request_id: string
          state: string
          user_id: string
        }
        ComputedFields: never
        Insert: {
          created_at?: string
          order_id: string
          request_id: string
          state?: string
          user_id: string
        }
        Update: {
          created_at?: string
          order_id?: string
          request_id?: string
          state?: string
          user_id?: string
        }
        Relationships: [
          {
            foreignKeyName: "citation_pass_usage_order_id_fkey"
            columns: ["order_id"]
            isOneToOne: false
            referencedRelation: "citation_pass_orders"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "citation_pass_usage_user_id_fkey"
            columns: ["user_id"]
            isOneToOne: false
            referencedRelation: "profiles"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "citation_pass_usage_user_id_request_id_fkey"
            columns: ["user_id", "request_id"]
            isOneToOne: true
            referencedRelation: "citation_usage_requests"
            referencedColumns: ["user_id", "request_id"]
          },
        ]
      }
      citation_recovery_payloads: {
        Row: {
          expires_at: string
          input: NonNullable<Json>
          request_id: string
          result: Json | null
          user_id: string
        }
        ComputedFields: never
        Insert: {
          expires_at: string
          input: NonNullable<Json>
          request_id: string
          result?: Json | null
          user_id: string
        }
        Update: {
          expires_at?: string
          input?: NonNullable<Json>
          request_id?: string
          result?: Json | null
          user_id?: string
        }
        Relationships: [
          {
            foreignKeyName: "citation_recovery_payloads_user_id_request_id_fkey"
            columns: ["user_id", "request_id"]
            isOneToOne: true
            referencedRelation: "citation_usage_requests"
            referencedColumns: ["user_id", "request_id"]
          },
        ]
      }
      citation_referral_awards: {
        Row: {
          created_at: string
          fingerprint: string
          referee_id: string
          referrer_id: string
          request_id: string
          route: string
        }
        ComputedFields: never
        Insert: {
          created_at?: string
          fingerprint: string
          referee_id: string
          referrer_id: string
          request_id: string
          route: string
        }
        Update: {
          created_at?: string
          fingerprint?: string
          referee_id?: string
          referrer_id?: string
          request_id?: string
          route?: string
        }
        Relationships: []
      }
      citation_referral_config: {
        Row: {
          activated_at: string | null
          enabled: boolean
          singleton: boolean
        }
        ComputedFields: never
        Insert: {
          activated_at?: string | null
          enabled?: boolean
          singleton?: boolean
        }
        Update: {
          activated_at?: string | null
          enabled?: boolean
          singleton?: boolean
        }
        Relationships: []
      }
      citation_source_grants: {
        Row: {
          created_at: string
          referral_id: string
          sources: number
          user_id: string
        }
        ComputedFields: never
        Insert: {
          created_at?: string
          referral_id: string
          sources: number
          user_id: string
        }
        Update: {
          created_at?: string
          referral_id?: string
          sources?: number
          user_id?: string
        }
        Relationships: [
          {
            foreignKeyName: "citation_source_grants_referral_id_fkey"
            columns: ["referral_id"]
            isOneToOne: false
            referencedRelation: "citation_referral_awards"
            referencedColumns: ["referee_id"]
          },
          {
            foreignKeyName: "citation_source_grants_user_id_fkey"
            columns: ["user_id"]
            isOneToOne: false
            referencedRelation: "profiles"
            referencedColumns: ["id"]
          },
        ]
      }
      citation_trial_config: {
        Row: {
          enabled: boolean
          singleton: boolean
        }
        ComputedFields: never
        Insert: {
          enabled?: boolean
          singleton?: boolean
        }
        Update: {
          enabled?: boolean
          singleton?: boolean
        }
        Relationships: []
      }
      citation_trial_sources: {
        Row: {
          created_at: string
          fingerprint: string
          request_id: string
          route: string
          state: string
          user_id: string
        }
        ComputedFields: never
        Insert: {
          created_at?: string
          fingerprint: string
          request_id: string
          route: string
          state: string
          user_id: string
        }
        Update: {
          created_at?: string
          fingerprint?: string
          request_id?: string
          route?: string
          state?: string
          user_id?: string
        }
        Relationships: [
          {
            foreignKeyName: "citation_trial_sources_user_id_fkey"
            columns: ["user_id"]
            isOneToOne: false
            referencedRelation: "profiles"
            referencedColumns: ["id"]
          },
        ]
      }
      citation_usage_requests: {
        Row: {
          attempt_token: string
          batch_anchor_request_id: string | null
          batch_id: string | null
          charged_units: number
          created_at: string
          fingerprint: string
          finished_at: string | null
          request_id: string
          result_fingerprint: string | null
          retry_of_request_id: string | null
          state: string
          terminal_reason: string | null
          user_id: string
        }
        ComputedFields: never
        Insert: {
          attempt_token?: string
          batch_anchor_request_id?: string | null
          batch_id?: string | null
          charged_units: number
          created_at?: string
          fingerprint: string
          finished_at?: string | null
          request_id: string
          result_fingerprint?: string | null
          retry_of_request_id?: string | null
          state: string
          terminal_reason?: string | null
          user_id: string
        }
        Update: {
          attempt_token?: string
          batch_anchor_request_id?: string | null
          batch_id?: string | null
          charged_units?: number
          created_at?: string
          fingerprint?: string
          finished_at?: string | null
          request_id?: string
          result_fingerprint?: string | null
          retry_of_request_id?: string | null
          state?: string
          terminal_reason?: string | null
          user_id?: string
        }
        Relationships: [
          {
            foreignKeyName: "citation_usage_requests_user_id_batch_anchor_request_id_fkey"
            columns: ["user_id", "batch_anchor_request_id"]
            isOneToOne: false
            referencedRelation: "citation_usage_requests"
            referencedColumns: ["user_id", "request_id"]
          },
          {
            foreignKeyName: "citation_usage_requests_user_id_fkey"
            columns: ["user_id"]
            isOneToOne: false
            referencedRelation: "profiles"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "citation_usage_requests_user_id_retry_of_request_id_fkey"
            columns: ["user_id", "retry_of_request_id"]
            isOneToOne: true
            referencedRelation: "citation_usage_requests"
            referencedColumns: ["user_id", "request_id"]
          },
        ]
      }
      contact_messages: {
        Row: {
          created_at: string
          email: string
          first_name: string
          handled_at: string | null
          id: string
          last_name: string
          message: string
          metadata: NonNullable<Json>
          status: string
          user_id: string | null
        }
        ComputedFields: never
        Insert: {
          created_at?: string
          email: string
          first_name: string
          handled_at?: string | null
          id?: string
          last_name: string
          message: string
          metadata?: NonNullable<Json>
          status?: string
          user_id?: string | null
        }
        Update: {
          created_at?: string
          email?: string
          first_name?: string
          handled_at?: string | null
          id?: string
          last_name?: string
          message?: string
          metadata?: NonNullable<Json>
          status?: string
          user_id?: string | null
        }
        Relationships: []
      }
      credit_ledger: {
        Row: {
          amount: number
          balance_after_included: number
          balance_after_topup: number
          created_at: string
          event_type: string
          id: string
          included_delta: number
          legacy_delta: number
          metadata: NonNullable<Json>
          reason: string | null
          request_id: string
          topup_delta: number
          user_id: string
        }
        ComputedFields: never
        Insert: {
          amount: number
          balance_after_included: number
          balance_after_topup: number
          created_at?: string
          event_type: string
          id?: string
          included_delta?: number
          legacy_delta?: number
          metadata?: NonNullable<Json>
          reason?: string | null
          request_id: string
          topup_delta?: number
          user_id: string
        }
        Update: {
          amount?: number
          balance_after_included?: number
          balance_after_topup?: number
          created_at?: string
          event_type?: string
          id?: string
          included_delta?: number
          legacy_delta?: number
          metadata?: NonNullable<Json>
          reason?: string | null
          request_id?: string
          topup_delta?: number
          user_id?: string
        }
        Relationships: []
      }
      document_check_sessions: {
        Row: {
          citations_count: number
          created_at: string
          decisions: NonNullable<Json>
          file_name: string
          id: string
          metadata: NonNullable<Json>
          notes: NonNullable<Json>
          notes_count: number
          project_id: string | null
          status: string
          summary: NonNullable<Json>
          updated_at: string
          user_id: string
        }
        ComputedFields: never
        Insert: {
          citations_count?: number
          created_at?: string
          decisions?: NonNullable<Json>
          file_name?: string
          id?: string
          metadata?: NonNullable<Json>
          notes?: NonNullable<Json>
          notes_count?: number
          project_id?: string | null
          status?: string
          summary?: NonNullable<Json>
          updated_at?: string
          user_id: string
        }
        Update: {
          citations_count?: number
          created_at?: string
          decisions?: NonNullable<Json>
          file_name?: string
          id?: string
          metadata?: NonNullable<Json>
          notes?: NonNullable<Json>
          notes_count?: number
          project_id?: string | null
          status?: string
          summary?: NonNullable<Json>
          updated_at?: string
          user_id?: string
        }
        Relationships: []
      }
      email_send_log: {
        Row: {
          created_at: string
          error_message: string | null
          id: string
          message_id: string | null
          metadata: Json | null
          recipient_email: string
          status: string
          template_name: string
        }
        ComputedFields: never
        Insert: {
          created_at?: string
          error_message?: string | null
          id?: string
          message_id?: string | null
          metadata?: Json | null
          recipient_email: string
          status: string
          template_name: string
        }
        Update: {
          created_at?: string
          error_message?: string | null
          id?: string
          message_id?: string | null
          metadata?: Json | null
          recipient_email?: string
          status?: string
          template_name?: string
        }
        Relationships: []
      }
      email_send_state: {
        Row: {
          auth_email_ttl_minutes: number
          batch_size: number
          id: number
          retry_after_until: string | null
          send_delay_ms: number
          transactional_email_ttl_minutes: number
          updated_at: string
        }
        ComputedFields: never
        Insert: {
          auth_email_ttl_minutes?: number
          batch_size?: number
          id?: number
          retry_after_until?: string | null
          send_delay_ms?: number
          transactional_email_ttl_minutes?: number
          updated_at?: string
        }
        Update: {
          auth_email_ttl_minutes?: number
          batch_size?: number
          id?: number
          retry_after_until?: string | null
          send_delay_ms?: number
          transactional_email_ttl_minutes?: number
          updated_at?: string
        }
        Relationships: []
      }
      email_unsubscribe_tokens: {
        Row: {
          created_at: string
          email: string
          id: string
          token: string
          used_at: string | null
        }
        ComputedFields: never
        Insert: {
          created_at?: string
          email: string
          id?: string
          token: string
          used_at?: string | null
        }
        Update: {
          created_at?: string
          email?: string
          id?: string
          token?: string
          used_at?: string | null
        }
        Relationships: []
      }
      google_referral_config: {
        Row: {
          activated_at: string | null
          enabled: boolean
          singleton: boolean
        }
        ComputedFields: never
        Insert: {
          activated_at?: string | null
          enabled?: boolean
          singleton?: boolean
        }
        Update: {
          activated_at?: string | null
          enabled?: boolean
          singleton?: boolean
        }
        Relationships: []
      }
      legal_document_chunks: {
        Row: {
          chunk_index: number
          content: string
          created_at: string
          document_id: string
          embedding: string | null
          id: string
        }
        ComputedFields: never
        Insert: {
          chunk_index: number
          content: string
          created_at?: string
          document_id: string
          embedding?: string | null
          id?: string
        }
        Update: {
          chunk_index?: number
          content?: string
          created_at?: string
          document_id?: string
          embedding?: string | null
          id?: string
        }
        Relationships: [
          {
            foreignKeyName: "legal_document_chunks_document_id_fkey"
            columns: ["document_id"]
            isOneToOne: false
            referencedRelation: "legal_documents"
            referencedColumns: ["id"]
          },
        ]
      }
      legal_documents: {
        Row: {
          case_number: string | null
          citation: string
          content: string
          court: string | null
          created_at: string
          decision_date: string | null
          district: string | null
          docx_url: string | null
          embedding: string | null
          id: string
          ingestion_error: string | null
          ingestion_status: string
          judges: string | null
          metadata: Json | null
          pdf_url: string | null
          procedure_type: string | null
          scraped_at: string | null
          source_type: string
          source_url: string | null
          title: string
          updated_at: string
        }
        ComputedFields: never
        Insert: {
          case_number?: string | null
          citation: string
          content: string
          court?: string | null
          created_at?: string
          decision_date?: string | null
          district?: string | null
          docx_url?: string | null
          embedding?: string | null
          id?: string
          ingestion_error?: string | null
          ingestion_status?: string
          judges?: string | null
          metadata?: Json | null
          pdf_url?: string | null
          procedure_type?: string | null
          scraped_at?: string | null
          source_type: string
          source_url?: string | null
          title: string
          updated_at?: string
        }
        Update: {
          case_number?: string | null
          citation?: string
          content?: string
          court?: string | null
          created_at?: string
          decision_date?: string | null
          district?: string | null
          docx_url?: string | null
          embedding?: string | null
          id?: string
          ingestion_error?: string | null
          ingestion_status?: string
          judges?: string | null
          metadata?: Json | null
          pdf_url?: string | null
          procedure_type?: string | null
          scraped_at?: string | null
          source_type?: string
          source_url?: string | null
          title?: string
          updated_at?: string
        }
        Relationships: []
      }
      legal_research_jobs: {
        Row: {
          client_request_id: string | null
          completed_at: string | null
          completed_stages: string[]
          conversation_id: string | null
          created_at: string
          credit_request_id: string | null
          current_stage: string | null
          error: string | null
          id: string
          last_progress_at: string | null
          progress_label_he: string | null
          project_id: string | null
          question: string
          response_message_id: string | null
          result: Json | null
          resumed_at: string | null
          started_at: string | null
          status: string
          trigger_message_id: string | null
          updated_at: string
          user_id: string
        }
        ComputedFields: never
        Insert: {
          client_request_id?: string | null
          completed_at?: string | null
          completed_stages?: string[]
          conversation_id?: string | null
          created_at?: string
          credit_request_id?: string | null
          current_stage?: string | null
          error?: string | null
          id?: string
          last_progress_at?: string | null
          progress_label_he?: string | null
          project_id?: string | null
          question: string
          response_message_id?: string | null
          result?: Json | null
          resumed_at?: string | null
          started_at?: string | null
          status?: string
          trigger_message_id?: string | null
          updated_at?: string
          user_id: string
        }
        Update: {
          client_request_id?: string | null
          completed_at?: string | null
          completed_stages?: string[]
          conversation_id?: string | null
          created_at?: string
          credit_request_id?: string | null
          current_stage?: string | null
          error?: string | null
          id?: string
          last_progress_at?: string | null
          progress_label_he?: string | null
          project_id?: string | null
          question?: string
          response_message_id?: string | null
          result?: Json | null
          resumed_at?: string | null
          started_at?: string | null
          status?: string
          trigger_message_id?: string | null
          updated_at?: string
          user_id?: string
        }
        Relationships: [
          {
            foreignKeyName: "legal_research_jobs_conversation_id_fkey"
            columns: ["conversation_id"]
            isOneToOne: false
            referencedRelation: "research_conversations"
            referencedColumns: ["id"]
          },
        ]
      }
      operation_lock_events: {
        Row: {
          blocked_by_type: string | null
          created_at: string
          duration_ms: number | null
          event: string
          id: string
          operation_id: string | null
          operation_type: string | null
          user_id: string
        }
        ComputedFields: never
        Insert: {
          blocked_by_type?: string | null
          created_at?: string
          duration_ms?: number | null
          event: string
          id?: string
          operation_id?: string | null
          operation_type?: string | null
          user_id: string
        }
        Update: {
          blocked_by_type?: string | null
          created_at?: string
          duration_ms?: number | null
          event?: string
          id?: string
          operation_id?: string | null
          operation_type?: string | null
          user_id?: string
        }
        Relationships: []
      }
      profiles: {
        Row: {
          billing_period_ends_at: string | null
          billing_period_started_at: string | null
          citation_count: number
          created_at: string
          credits_reset_mode: string
          email: string | null
          full_name: string | null
          id: string
          included_credits_remaining: number
          included_credits_total: number
          is_subscribed: boolean
          legacy_bonus_remaining: number
          plan: string
          privacy_accepted_at: string | null
          privacy_version: string | null
          referral_bonus_granted: boolean
          referral_code: string
          referral_first_action_at: string | null
          referred_by_user_id: string | null
          terms_accepted_at: string | null
          terms_version: string | null
          topup_credits_remaining: number
          trial_granted: boolean
          window_started_at: string | null
          window_units_used: number
          _citation_trial_limited: boolean | null
        }
        ComputedFields: "_citation_trial_limited"
        Insert: {
          billing_period_ends_at?: string | null
          billing_period_started_at?: string | null
          citation_count?: number
          created_at?: string
          credits_reset_mode?: string
          email?: string | null
          full_name?: string | null
          id: string
          included_credits_remaining?: number
          included_credits_total?: number
          is_subscribed?: boolean
          legacy_bonus_remaining?: number
          plan?: string
          privacy_accepted_at?: string | null
          privacy_version?: string | null
          referral_bonus_granted?: boolean
          referral_code: string
          referral_first_action_at?: string | null
          referred_by_user_id?: string | null
          terms_accepted_at?: string | null
          terms_version?: string | null
          topup_credits_remaining?: number
          trial_granted?: boolean
          window_started_at?: string | null
          window_units_used?: number
        }
        Update: {
          billing_period_ends_at?: string | null
          billing_period_started_at?: string | null
          citation_count?: number
          created_at?: string
          credits_reset_mode?: string
          email?: string | null
          full_name?: string | null
          id?: string
          included_credits_remaining?: number
          included_credits_total?: number
          is_subscribed?: boolean
          legacy_bonus_remaining?: number
          plan?: string
          privacy_accepted_at?: string | null
          privacy_version?: string | null
          referral_bonus_granted?: boolean
          referral_code?: string
          referral_first_action_at?: string | null
          referred_by_user_id?: string | null
          terms_accepted_at?: string | null
          terms_version?: string | null
          topup_credits_remaining?: number
          trial_granted?: boolean
          window_started_at?: string | null
          window_units_used?: number
        }
        Relationships: []
      }
      projects: {
        Row: {
          created_at: string
          id: string
          name: string
          updated_at: string
          user_id: string
        }
        ComputedFields: never
        Insert: {
          created_at?: string
          id?: string
          name: string
          updated_at?: string
          user_id: string
        }
        Update: {
          created_at?: string
          id?: string
          name?: string
          updated_at?: string
          user_id?: string
        }
        Relationships: []
      }
      qa_logs: {
        Row: {
          answer: string | null
          created_at: string
          footnotes: Json | null
          id: string
          local_footnotes_count: number
          metadata: Json | null
          perplexity_footnotes_count: number
          project_id: string | null
          question: string
          task_mode: string | null
          total_footnotes: number
          user_id: string
        }
        ComputedFields: never
        Insert: {
          answer?: string | null
          created_at?: string
          footnotes?: Json | null
          id?: string
          local_footnotes_count?: number
          metadata?: Json | null
          perplexity_footnotes_count?: number
          project_id?: string | null
          question: string
          task_mode?: string | null
          total_footnotes?: number
          user_id: string
        }
        Update: {
          answer?: string | null
          created_at?: string
          footnotes?: Json | null
          id?: string
          local_footnotes_count?: number
          metadata?: Json | null
          perplexity_footnotes_count?: number
          project_id?: string | null
          question?: string
          task_mode?: string | null
          total_footnotes?: number
          user_id?: string
        }
        Relationships: []
      }
      quick_citation_groups: {
        Row: {
          group_id: string
          history_id: string | null
          items: NonNullable<Json>
          manifest_hash: string
          plan: Json | null
          user_id: string
        }
        ComputedFields: never
        Insert: {
          group_id: string
          history_id?: string | null
          items: NonNullable<Json>
          manifest_hash: string
          plan?: Json | null
          user_id: string
        }
        Update: {
          group_id?: string
          history_id?: string | null
          items?: NonNullable<Json>
          manifest_hash?: string
          plan?: Json | null
          user_id?: string
        }
        Relationships: [
          {
            foreignKeyName: "quick_citation_groups_history_id_fkey"
            columns: ["history_id"]
            isOneToOne: true
            referencedRelation: "citation_history"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "quick_citation_groups_user_id_fkey"
            columns: ["user_id"]
            isOneToOne: false
            referencedRelation: "profiles"
            referencedColumns: ["id"]
          },
        ]
      }
      quick_suggestion_limits: {
        Row: {
          hits: string[]
          user_id: string
        }
        ComputedFields: never
        Insert: {
          hits: string[]
          user_id: string
        }
        Update: {
          hits?: string[]
          user_id?: string
        }
        Relationships: [
          {
            foreignKeyName: "quick_suggestion_limits_user_id_fkey"
            columns: ["user_id"]
            isOneToOne: true
            referencedRelation: "profiles"
            referencedColumns: ["id"]
          },
        ]
      }
      research_conversations: {
        Row: {
          archived_at: string | null
          created_at: string
          id: string
          last_message_at: string
          project_id: string | null
          title: string | null
          updated_at: string
          user_id: string
        }
        ComputedFields: never
        Insert: {
          archived_at?: string | null
          created_at?: string
          id?: string
          last_message_at?: string
          project_id?: string | null
          title?: string | null
          updated_at?: string
          user_id: string
        }
        Update: {
          archived_at?: string | null
          created_at?: string
          id?: string
          last_message_at?: string
          project_id?: string | null
          title?: string | null
          updated_at?: string
          user_id?: string
        }
        Relationships: [
          {
            foreignKeyName: "research_conversations_project_id_fkey"
            columns: ["project_id"]
            isOneToOne: false
            referencedRelation: "projects"
            referencedColumns: ["id"]
          },
        ]
      }
      research_messages: {
        Row: {
          attachments: Json | null
          content: string
          conversation_id: string
          created_at: string
          footnotes: Json | null
          id: string
          job_id: string | null
          kind: string
          metadata: Json | null
          role: string
          used_sources: Json | null
        }
        ComputedFields: never
        Insert: {
          attachments?: Json | null
          content: string
          conversation_id: string
          created_at?: string
          footnotes?: Json | null
          id?: string
          job_id?: string | null
          kind?: string
          metadata?: Json | null
          role: string
          used_sources?: Json | null
        }
        Update: {
          attachments?: Json | null
          content?: string
          conversation_id?: string
          created_at?: string
          footnotes?: Json | null
          id?: string
          job_id?: string | null
          kind?: string
          metadata?: Json | null
          role?: string
          used_sources?: Json | null
        }
        Relationships: [
          {
            foreignKeyName: "research_messages_conversation_id_fkey"
            columns: ["conversation_id"]
            isOneToOne: false
            referencedRelation: "research_conversations"
            referencedColumns: ["id"]
          },
        ]
      }
      research_native_spend: {
        Row: {
          attempt_id: string
          created_at: string
          reserved_usd: number
          run_id: string
          settled_usd: number | null
          state: string
          updated_at: string
          utc_day: string
        }
        ComputedFields: never
        Insert: {
          attempt_id: string
          created_at?: string
          reserved_usd: number
          run_id: string
          settled_usd?: number | null
          state?: string
          updated_at?: string
          utc_day?: string
        }
        Update: {
          attempt_id?: string
          created_at?: string
          reserved_usd?: number
          run_id?: string
          settled_usd?: number | null
          state?: string
          updated_at?: string
          utc_day?: string
        }
        Relationships: []
      }
      secondary_source_bodies: {
        Row: {
          acquisition_path: string | null
          body: string
          body_chars: number
          content_hash: string
          content_type: string | null
          created_at: string
          extraction_method: string | null
          final_url: string | null
          id: string
          mapped_type: string | null
          source_type: string | null
          title: string | null
          type_confidence: string | null
          updated_at: string
          url: string
        }
        ComputedFields: never
        Insert: {
          acquisition_path?: string | null
          body: string
          body_chars?: number
          content_hash: string
          content_type?: string | null
          created_at?: string
          extraction_method?: string | null
          final_url?: string | null
          id?: string
          mapped_type?: string | null
          source_type?: string | null
          title?: string | null
          type_confidence?: string | null
          updated_at?: string
          url: string
        }
        Update: {
          acquisition_path?: string | null
          body?: string
          body_chars?: number
          content_hash?: string
          content_type?: string | null
          created_at?: string
          extraction_method?: string | null
          final_url?: string | null
          id?: string
          mapped_type?: string | null
          source_type?: string | null
          title?: string | null
          type_confidence?: string | null
          updated_at?: string
          url?: string
        }
        Relationships: []
      }
      suppressed_emails: {
        Row: {
          created_at: string
          email: string
          id: string
          metadata: Json | null
          reason: string
        }
        ComputedFields: never
        Insert: {
          created_at?: string
          email: string
          id?: string
          metadata?: Json | null
          reason: string
        }
        Update: {
          created_at?: string
          email?: string
          id?: string
          metadata?: Json | null
          reason?: string
        }
        Relationships: []
      }
      usage_terminal_failures: {
        Row: {
          created_at: string
          reason: string
          request_id: string
          source: string
          user_id: string
        }
        ComputedFields: never
        Insert: {
          created_at?: string
          reason: string
          request_id: string
          source: string
          user_id: string
        }
        Update: {
          created_at?: string
          reason?: string
          request_id?: string
          source?: string
          user_id?: string
        }
        Relationships: [
          {
            foreignKeyName: "usage_terminal_failures_user_id_fkey"
            columns: ["user_id"]
            isOneToOne: false
            referencedRelation: "profiles"
            referencedColumns: ["id"]
          },
        ]
      }
      user_roles: {
        Row: {
          id: string
          role: Database["public"]["Enums"]["app_role"]
          user_id: string
        }
        ComputedFields: never
        Insert: {
          id?: string
          role: Database["public"]["Enums"]["app_role"]
          user_id: string
        }
        Update: {
          id?: string
          role?: Database["public"]["Enums"]["app_role"]
          user_id?: string
        }
        Relationships: []
      }
      v2_eval_runs: {
        Row: {
          agent_state: Json | null
          auto_resume_count: number
          auto_resume_reason: string | null
          chunk_index: number
          created_at: string
          error: string | null
          finished_at: string | null
          id: string
          label: string | null
          last_beat_at: string | null
          question: string
          result: Json | null
          run_id: string
          status: string
          watchdog_claimed_at: string | null
        }
        ComputedFields: never
        Insert: {
          agent_state?: Json | null
          auto_resume_count?: number
          auto_resume_reason?: string | null
          chunk_index?: number
          created_at?: string
          error?: string | null
          finished_at?: string | null
          id?: string
          label?: string | null
          last_beat_at?: string | null
          question: string
          result?: Json | null
          run_id: string
          status?: string
          watchdog_claimed_at?: string | null
        }
        Update: {
          agent_state?: Json | null
          auto_resume_count?: number
          auto_resume_reason?: string | null
          chunk_index?: number
          created_at?: string
          error?: string | null
          finished_at?: string | null
          id?: string
          label?: string | null
          last_beat_at?: string | null
          question?: string
          result?: Json | null
          run_id?: string
          status?: string
          watchdog_claimed_at?: string | null
        }
        Relationships: []
      }
      v2_watchdog_ticks: {
        Row: {
          created_at: string
          nonce: string
          used_at: string | null
        }
        ComputedFields: never
        Insert: {
          created_at?: string
          nonce?: string
          used_at?: string | null
        }
        Update: {
          created_at?: string
          nonce?: string
          used_at?: string | null
        }
        Relationships: []
      }
      verified_legal_source_texts: {
        Row: {
          chunk_index: number
          created_at: string
          embedding: string | null
          id: string
          source_id: string
          source_url: string | null
          text: string
        }
        ComputedFields: never
        Insert: {
          chunk_index: number
          created_at?: string
          embedding?: string | null
          id?: string
          source_id: string
          source_url?: string | null
          text: string
        }
        Update: {
          chunk_index?: number
          created_at?: string
          embedding?: string | null
          id?: string
          source_id?: string
          source_url?: string | null
          text?: string
        }
        Relationships: [
          {
            foreignKeyName: "verified_legal_source_texts_source_id_fkey"
            columns: ["source_id"]
            isOneToOne: false
            referencedRelation: "verified_legal_sources"
            referencedColumns: ["id"]
          },
        ]
      }
      verified_legal_sources: {
        Row: {
          acquisition_method: string | null
          authority_type: string | null
          authors: string[]
          bibliographic_validated: boolean
          body_chars: number
          body_text_hash: string
          canonical_title: string | null
          case_prefix: string | null
          court: string | null
          created_at: string
          dedupe_docket: string | null
          dedupe_statute_section: string | null
          dedupe_statute_title: string | null
          discovery_strategy: string
          discovery_version: string
          failure_count: number
          id: string
          identity_confidence: string | null
          identity_evidence_summary: string | null
          identity_evidence_type: string[]
          identity_terms_matched: string[]
          identity_validated: boolean
          identity_validation_version: string | null
          institution: string | null
          invalidated_reason: string | null
          is_translation: boolean
          journal_or_publisher: string | null
          language: string | null
          last_failure_reason: string | null
          last_success_at: string | null
          last_used_at: string | null
          normalized_docket: string | null
          official_url: string | null
          party_names: string[]
          source_category: string
          source_host: string | null
          source_kind: string | null
          source_type: string
          status: string
          statute_section: string | null
          statute_title: string | null
          updated_at: string
          validated_docket: string | null
          validated_title: string | null
          validation_source: string | null
          verified_at: string | null
          year: number | null
        }
        ComputedFields: never
        Insert: {
          acquisition_method?: string | null
          authority_type?: string | null
          authors?: string[]
          bibliographic_validated?: boolean
          body_chars?: number
          body_text_hash: string
          canonical_title?: string | null
          case_prefix?: string | null
          court?: string | null
          created_at?: string
          dedupe_docket?: never
          dedupe_statute_section?: never
          dedupe_statute_title?: never
          discovery_strategy?: string
          discovery_version?: string
          failure_count?: number
          id?: string
          identity_confidence?: string | null
          identity_evidence_summary?: string | null
          identity_evidence_type?: string[]
          identity_terms_matched?: string[]
          identity_validated?: boolean
          identity_validation_version?: string | null
          institution?: string | null
          invalidated_reason?: string | null
          is_translation?: boolean
          journal_or_publisher?: string | null
          language?: string | null
          last_failure_reason?: string | null
          last_success_at?: string | null
          last_used_at?: string | null
          normalized_docket?: string | null
          official_url?: string | null
          party_names?: string[]
          source_category: string
          source_host?: string | null
          source_kind?: string | null
          source_type: string
          status?: string
          statute_section?: string | null
          statute_title?: string | null
          updated_at?: string
          validated_docket?: string | null
          validated_title?: string | null
          validation_source?: string | null
          verified_at?: string | null
          year?: number | null
        }
        Update: {
          acquisition_method?: string | null
          authority_type?: string | null
          authors?: string[]
          bibliographic_validated?: boolean
          body_chars?: number
          body_text_hash?: string
          canonical_title?: string | null
          case_prefix?: string | null
          court?: string | null
          created_at?: string
          dedupe_docket?: never
          dedupe_statute_section?: never
          dedupe_statute_title?: never
          discovery_strategy?: string
          discovery_version?: string
          failure_count?: number
          id?: string
          identity_confidence?: string | null
          identity_evidence_summary?: string | null
          identity_evidence_type?: string[]
          identity_terms_matched?: string[]
          identity_validated?: boolean
          identity_validation_version?: string | null
          institution?: string | null
          invalidated_reason?: string | null
          is_translation?: boolean
          journal_or_publisher?: string | null
          language?: string | null
          last_failure_reason?: string | null
          last_success_at?: string | null
          last_used_at?: string | null
          normalized_docket?: string | null
          official_url?: string | null
          party_names?: string[]
          source_category?: string
          source_host?: string | null
          source_kind?: string | null
          source_type?: string
          status?: string
          statute_section?: string | null
          statute_title?: string | null
          updated_at?: string
          validated_docket?: string | null
          validated_title?: string | null
          validation_source?: string | null
          verified_at?: string | null
          year?: number | null
        }
        Relationships: []
      }
      verified_sources: {
        Row: {
          auto_verified: boolean | null
          full_citation: string
          id: string
          identity_key: string | null
          metadata: Json | null
          page: string | null
          search_text: string
          source_name: string
          source_type: string
          usage_count: number
          verification_status: string
          verified_at: string
          verified_by: string | null
          volume: string | null
          year: string | null
        }
        ComputedFields: never
        Insert: {
          auto_verified?: boolean | null
          full_citation: string
          id?: string
          identity_key?: string | null
          metadata?: Json | null
          page?: string | null
          search_text: string
          source_name: string
          source_type: string
          usage_count?: number
          verification_status?: string
          verified_at?: string
          verified_by?: string | null
          volume?: string | null
          year?: string | null
        }
        Update: {
          auto_verified?: boolean | null
          full_citation?: string
          id?: string
          identity_key?: string | null
          metadata?: Json | null
          page?: string | null
          search_text?: string
          source_name?: string
          source_type?: string
          usage_count?: number
          verification_status?: string
          verified_at?: string
          verified_by?: string | null
          volume?: string | null
          year?: string | null
        }
        Relationships: []
      }
    }
    Views: {
      admin_usage_economics: {
        Row: {
          active_users: number | null
          bucket: string | null
          cost_is_estimate: boolean | null
          day: string | null
          estimated_cost_usd: number | null
          operation_type: string | null
          operations: number | null
          plan: string | null
          units_consumed: number | null
          units_refunded: number | null
        }
        ComputedFields: never
        Relationships: []
      }
      public_verified_sources: {
        Row: {
          auto_verified: boolean | null
          full_citation: string | null
          id: string | null
          identity_key: string | null
          metadata: Json | null
          page: string | null
          search_text: string | null
          source_name: string | null
          source_type: string | null
          usage_count: number | null
          verification_status: string | null
          verified_at: string | null
          volume: string | null
          year: string | null
        }
        ComputedFields: never
        Insert: {
          auto_verified?: boolean | null
          full_citation?: string | null
          id?: string | null
          identity_key?: string | null
          metadata?: Json | null
          page?: string | null
          search_text?: string | null
          source_name?: string | null
          source_type?: string | null
          usage_count?: number | null
          verification_status?: string | null
          verified_at?: string | null
          volume?: string | null
          year?: string | null
        }
        Update: {
          auto_verified?: boolean | null
          full_citation?: string | null
          id?: string | null
          identity_key?: string | null
          metadata?: Json | null
          page?: string | null
          search_text?: string | null
          source_name?: string | null
          source_type?: string | null
          usage_count?: number | null
          verification_status?: string | null
          verified_at?: string | null
          volume?: string | null
          year?: string | null
        }
        Relationships: []
      }
    }
    Functions: {
      _citation_canonical_json: { Args: { _value: Json }; Returns: string }
      _citation_execution_fingerprint: {
        Args: { _input: Json }
        Returns: string
      }
      _citation_json_shape: {
        Args: { _schema: Json; _value: Json }
        Returns: boolean
      }
      _citation_recovery_valid: {
        Args: { _kind: string; _value: Json }
        Returns: boolean
      }
      _citation_refund_receipt: {
        Args: { _request_id: string; _user_id: string }
        Returns: Json
      }
      _citation_source_bonus: { Args: { _user_id: string }; Returns: number }
      _citation_trial_limited: {
        Args: {
          _prof: Omit<
            Database["public"]["Tables"]["profiles"]["Row"],
            Database["public"]["Tables"]["profiles"]["ComputedFields"]
          >
        }
        Returns: boolean
      }
      _generate_referral_code: {
        Args: Record<PropertyKey, never>
        Returns: string
      }
      _plan_credits: { Args: { _plan: string }; Returns: number }
      _plan_is_paid: { Args: { _plan: string }; Returns: boolean }
      _plan_period_length: { Args: { _plan: string }; Returns: string }
      _plan_reset_mode: { Args: { _plan: string }; Returns: string }
      _plan_window_limit: { Args: { _plan: string }; Returns: number }
      _quick_group_view: {
        Args: { _group_id: string; _user_id: string }
        Returns: Json
      }
      _quick_literal: { Args: { _text: string }; Returns: string }
      _require_usage_service: {
        Args: Record<PropertyKey, never>
        Returns: undefined
      }
      _save_quick_group: {
        Args: { _group_id: string; _user_id: string }
        Returns: Json
      }
      acquire_operation_lock: {
        Args: {
          _operation_id: string
          _operation_type: string
          _project_id?: string
          _stale_after?: string
        }
        Returns: Json
      }
      add_topup_credits: {
        Args: { _amount: number; _reason?: string; _user_id: string }
        Returns: Json
      }
      admin_growth_report: {
        Args: { _channel: string; _days: number; _device: string }
        Returns: Json
      }
      allow_quick_suggestion: { Args: { _user_id: string }; Returns: boolean }
      attest_usage_failure: {
        Args: { _reason: string; _request_id: string; _user_id: string }
        Returns: Json
      }
      begin_citation_request: {
        Args: {
          _batch_id?: string
          _fingerprint: string
          _recovery_input?: Json
          _request_id: string
          _retry_of_request_id?: string
          _user_id: string
        }
        Returns: Json
      }
      begin_google_referral_intent: {
        Args: { _referral_code: string }
        Returns: Json
      }
      begin_quick_group: {
        Args: {
          _group_id: string
          _parts: Json
          _plan: Json
          _project_id: string
          _raw: string
          _retry?: Json
          _user_id: string
        }
        Returns: Json
      }
      bulk_update_legal_chunk_embeddings: {
        Args: { payload: Json }
        Returns: number
      }
      citation_pass_expiry: {
        Args: { _offer_id: string; _start: string }
        Returns: string
      }
      claim_google_referral_intent: { Args: { _token: string }; Returns: Json }
      cleanup_citation_recovery: { Args: { _limit?: number }; Returns: number }
      cleanup_email_unsubscribe_tokens: {
        Args: Record<PropertyKey, never>
        Returns: number
      }
      compute_verified_source_identity: {
        Args: {
          _full_citation: string
          _source_name: string
          _source_type: string
          _year: string
        }
        Returns: string
      }
      confirm_citation_referral_success: {
        Args: {
          _fingerprint: string
          _request_id: string
          _route: string
          _user_id: string
        }
        Returns: Json
      }
      consume_credits: {
        Args: { _amount: number; _reason: string; _request_id: string }
        Returns: Json
      }
      consume_local_citation_trial: {
        Args: {
          _expected_user: string
          _fingerprint: string
          _request_id: string
        }
        Returns: Json
      }
      consume_usage_batch: {
        Args: {
          _batch_id: string
          _group_size: number
          _reason: string
          _request_id: string
        }
        Returns: Json
      }
      create_citation_pass_order: {
        Args: { _offer_id: string; _user_id: string }
        Returns: Json
      }
      delete_email: {
        Args: { message_id: number; queue_name: string }
        Returns: boolean
      }
      email_queue_dispatch: {
        Args: Record<PropertyKey, never>
        Returns: undefined
      }
      enqueue_email: {
        Args: { payload: Json; queue_name: string }
        Returns: number
      }
      finish_citation_request: {
        Args: {
          _attempt_token: string
          _outcome: string
          _reason?: string
          _request_id: string
          _result?: Json
          _user_id: string
        }
        Returns: Json
      }
      finish_quick_item: {
        Args: {
          _attempt_token: string
          _group_id: string
          _output: string
          _recovery_result: Json
          _request_id: string
          _status: string
          _user_id: string
        }
        Returns: Json
      }
      get_citation_checkout_status: {
        Args: Record<PropertyKey, never>
        Returns: Json
      }
      get_citation_pass_status: {
        Args: Record<PropertyKey, never>
        Returns: Json
      }
      get_citation_trial_status: {
        Args: Record<PropertyKey, never>
        Returns: Json
      }
      get_google_referral_enabled: {
        Args: Record<PropertyKey, never>
        Returns: boolean
      }
      get_quick_group: {
        Args: { _group_id: string; _user_id: string }
        Returns: Json
      }
      get_usage_status: { Args: Record<PropertyKey, never>; Returns: Json }
      grant_referral_bonus_if_eligible: {
        Args: { _user_id: string }
        Returns: Json
      }
      heartbeat_operation_lock_for_user: {
        Args: { _operation_id: string; _user_id: string }
        Returns: boolean
      }
      increment_citation_count: {
        Args: Record<PropertyKey, never>
        Returns: undefined
      }
      increment_usage_count: { Args: { source_id: string }; Returns: undefined }
      local_caselaw_body_signals: {
        Args: { _doc_ids: string[] }
        Returns: {
          body_chars: number
          case_number: string
          document_id: string
          head_text: string
        }[]
      }
      mark_ordinary_native_spend_uncertain: {
        Args: { p_attempt_id: string }
        Returns: boolean
      }
      match_legal_chunks: {
        Args: {
          match_count?: number
          match_threshold?: number
          query_embedding: string
        }
        Returns: {
          chunk_content: string
          chunk_id: string
          document_citation: string
          document_id: string
          document_title: string
          metadata: Json
          similarity: number
          source_type: string
          source_url: string
        }[]
      }
      match_legal_chunks_filtered: {
        Args: {
          filter_source_type: string
          match_count?: number
          match_threshold?: number
          query_embedding: string
        }
        Returns: {
          chunk_content: string
          chunk_id: string
          document_citation: string
          document_id: string
          document_title: string
          metadata: Json
          similarity: number
          source_type: string
          source_url: string
        }[]
      }
      move_to_dlq: {
        Args: {
          dlq_name: string
          message_id: number
          payload: Json
          source_queue: string
        }
        Returns: number
      }
      read_citation_recovery: {
        Args: {
          _cursor?: string
          _limit?: number
          _parent_request_id?: string
          _request_id?: string
          _user_id: string
        }
        Returns: Json
      }
      read_email_batch: {
        Args: { batch_size: number; queue_name: string; vt: number }
        Returns: {
          message: Json
          msg_id: number
          read_ct: number
        }[]
      }
      reap_stale_research_jobs:
        | {
            Args: { _max_age?: string }
            Returns: {
              prior_stage: string
              reaped_id: string
              stale_seconds: number
            }[]
          }
        | {
            Args: { _absolute_max_age: string; _max_age: string }
            Returns: {
              prior_stage: string
              reaped_id: string
              stale_seconds: number
            }[]
          }
      rebuild_hnsw_index: {
        Args: Record<PropertyKey, never>
        Returns: undefined
      }
      record_growth_event: {
        Args: {
          _action: string
          _channel: string
          _device: string
          _event: string
          _method: string
          _origin: string
          _session: string
        }
        Returns: undefined
      }
      record_legal_acceptance: { Args: { _version: string }; Returns: Json }
      refund_credits: {
        Args: { _reason: string; _request_id: string }
        Returns: Json
      }
      refund_credits_for_user: {
        Args: { _reason: string; _request_id: string; _user_id: string }
        Returns: Json
      }
      release_operation_lock: {
        Args: { _operation_id: string; _reason?: string }
        Returns: Json
      }
      release_operation_lock_for_user: {
        Args: { _operation_id: string; _reason?: string; _user_id: string }
        Returns: Json
      }
      release_ordinary_native_spend: {
        Args: { p_attempt_id: string }
        Returns: boolean
      }
      reserve_ordinary_native_spend: {
        Args: {
          p_attempt_id: string
          p_day_cap: number
          p_run_cap: number
          p_run_id: string
          p_usd: number
        }
        Returns: string
      }
      reset_or_renew_credits: {
        Args: Record<PropertyKey, never>
        Returns: number
      }
      search_legal_chunks_text: {
        Args: { match_count?: number; search_query: string }
        Returns: {
          chunk_content: string
          chunk_id: string
          document_citation: string
          document_id: string
          document_title: string
          metadata: Json
          similarity: number
          source_type: string
          source_url: string
        }[]
      }
      search_legal_chunks_trigram: {
        Args: {
          match_count?: number
          search_terms: string[]
          similarity_threshold?: number
        }
        Returns: {
          chunk_content: string
          chunk_id: string
          document_citation: string
          document_id: string
          document_title: string
          metadata: Json
          similarity: number
          source_type: string
          source_url: string
        }[]
      }
      search_legal_chunks_tsquery: {
        Args: {
          match_count?: number
          raw_query?: string
          tsq_fallback?: string
          tsq_primary: string
        }
        Returns: {
          chunk_content: string
          chunk_id: string
          document_citation: string
          document_id: string
          document_title: string
          metadata: Json
          similarity: number
          source_type: string
          source_url: string
          tsquery_used: string
        }[]
      }
      set_user_plan: {
        Args: { _new_plan: string; _user_id: string }
        Returns: Json
      }
      settle_citation_pass_order: {
        Args: {
          _amount_ils: number
          _currency: string
          _order_number: string
          _order_status: number
          _reference: string
          _status_code: number
          _transaction_id: string
        }
        Returns: Json
      }
      settle_ordinary_native_spend: {
        Args: { p_attempt_id: string; p_usd: number }
        Returns: boolean
      }
      start_quick_item: {
        Args: {
          _attempt_token: string
          _group_id: string
          _request_id: string
          _user_id: string
        }
        Returns: Json
      }
      v2_resume_watchdog_tick: {
        Args: Record<PropertyKey, never>
        Returns: undefined
      }
    }
    Enums: {
      app_role: "admin" | "user"
    }
    CompositeTypes: {
      [_ in never]: never
    }
  }
}

type DatabaseWithoutInternals = Omit<Database, "__InternalSupabase">

type DefaultSchema = DatabaseWithoutInternals[Extract<keyof Database, "public">]

export type Tables<
  DefaultSchemaTableNameOrOptions extends
    | keyof (DefaultSchema["Tables"] & DefaultSchema["Views"])
    | { schema: keyof DatabaseWithoutInternals },
  TableName extends (DefaultSchemaTableNameOrOptions extends {
    schema: keyof DatabaseWithoutInternals
  }
    ? keyof (DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"] &
        DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Views"])
    : never) = never,
> = DefaultSchemaTableNameOrOptions extends {
  schema: keyof DatabaseWithoutInternals
}
  ? (DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"] &
      DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Views"])[TableName] extends {
      Row: infer R
    }
    ? R
    : never
  : DefaultSchemaTableNameOrOptions extends keyof (DefaultSchema["Tables"] &
        DefaultSchema["Views"])
    ? (DefaultSchema["Tables"] &
        DefaultSchema["Views"])[DefaultSchemaTableNameOrOptions] extends {
        Row: infer R
      }
      ? R
      : never
    : never

export type TablesInsert<
  DefaultSchemaTableNameOrOptions extends
    | keyof DefaultSchema["Tables"]
    | { schema: keyof DatabaseWithoutInternals },
  TableName extends (DefaultSchemaTableNameOrOptions extends {
    schema: keyof DatabaseWithoutInternals
  }
    ? keyof DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"]
    : never) = never,
> = DefaultSchemaTableNameOrOptions extends {
  schema: keyof DatabaseWithoutInternals
}
  ? DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"][TableName] extends {
      Insert: infer I
    }
    ? I
    : never
  : DefaultSchemaTableNameOrOptions extends keyof DefaultSchema["Tables"]
    ? DefaultSchema["Tables"][DefaultSchemaTableNameOrOptions] extends {
        Insert: infer I
      }
      ? I
      : never
    : never

export type TablesUpdate<
  DefaultSchemaTableNameOrOptions extends
    | keyof DefaultSchema["Tables"]
    | { schema: keyof DatabaseWithoutInternals },
  TableName extends (DefaultSchemaTableNameOrOptions extends {
    schema: keyof DatabaseWithoutInternals
  }
    ? keyof DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"]
    : never) = never,
> = DefaultSchemaTableNameOrOptions extends {
  schema: keyof DatabaseWithoutInternals
}
  ? DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"][TableName] extends {
      Update: infer U
    }
    ? U
    : never
  : DefaultSchemaTableNameOrOptions extends keyof DefaultSchema["Tables"]
    ? DefaultSchema["Tables"][DefaultSchemaTableNameOrOptions] extends {
        Update: infer U
      }
      ? U
      : never
    : never

export type Enums<
  DefaultSchemaEnumNameOrOptions extends
    | keyof DefaultSchema["Enums"]
    | { schema: keyof DatabaseWithoutInternals },
  EnumName extends (DefaultSchemaEnumNameOrOptions extends {
    schema: keyof DatabaseWithoutInternals
  }
    ? keyof DatabaseWithoutInternals[DefaultSchemaEnumNameOrOptions["schema"]]["Enums"]
    : never) = never,
> = DefaultSchemaEnumNameOrOptions extends {
  schema: keyof DatabaseWithoutInternals
}
  ? DatabaseWithoutInternals[DefaultSchemaEnumNameOrOptions["schema"]]["Enums"][EnumName]
  : DefaultSchemaEnumNameOrOptions extends keyof DefaultSchema["Enums"]
    ? DefaultSchema["Enums"][DefaultSchemaEnumNameOrOptions]
    : never

export type CompositeTypes<
  PublicCompositeTypeNameOrOptions extends
    | keyof DefaultSchema["CompositeTypes"]
    | { schema: keyof DatabaseWithoutInternals },
  CompositeTypeName extends (PublicCompositeTypeNameOrOptions extends {
    schema: keyof DatabaseWithoutInternals
  }
    ? keyof DatabaseWithoutInternals[PublicCompositeTypeNameOrOptions["schema"]]["CompositeTypes"]
    : never) = never,
> = PublicCompositeTypeNameOrOptions extends {
  schema: keyof DatabaseWithoutInternals
}
  ? DatabaseWithoutInternals[PublicCompositeTypeNameOrOptions["schema"]]["CompositeTypes"][CompositeTypeName]
  : PublicCompositeTypeNameOrOptions extends keyof DefaultSchema["CompositeTypes"]
    ? DefaultSchema["CompositeTypes"][PublicCompositeTypeNameOrOptions]
    : never

export const Constants = {
  public: {
    Enums: {
      app_role: ["admin", "user"],
    },
  },
} as const
