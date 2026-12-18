-- paperclip:migration-compat online_compatible: creates additive provider-admission tables and indexes; no existing table is rewritten.
CREATE TABLE "provider_admission_bindings" (
	"agent_id" uuid PRIMARY KEY NOT NULL,
	"lane_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "provider_admission_lanes" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"lane_key" text NOT NULL,
	"selector_json" jsonb,
	"enabled" boolean DEFAULT true NOT NULL,
	"reserve_basis_points" integer DEFAULT 1000 NOT NULL,
	"reservation_basis_points" integer DEFAULT 100 NOT NULL,
	"snapshot_max_age_seconds" integer DEFAULT 3600 NOT NULL,
	"window_id" text,
	"provider_used_basis_points" integer,
	"observed_at" timestamp with time zone,
	"reset_at" timestamp with time zone,
	"next_admissible_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "provider_admission_reservations" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"lane_id" uuid NOT NULL,
	"run_id" uuid NOT NULL,
	"window_id" text NOT NULL,
	"amount_basis_points" integer NOT NULL,
	"status" text DEFAULT 'reserved' NOT NULL,
	"reserved_at" timestamp with time zone DEFAULT now() NOT NULL,
	"completed_at" timestamp with time zone,
	"released_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "provider_admission_bindings" ADD CONSTRAINT "provider_admission_bindings_agent_id_agents_id_fk" FOREIGN KEY ("agent_id") REFERENCES "public"."agents"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "provider_admission_bindings" ADD CONSTRAINT "provider_admission_bindings_lane_id_provider_admission_lanes_id_fk" FOREIGN KEY ("lane_id") REFERENCES "public"."provider_admission_lanes"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "provider_admission_reservations" ADD CONSTRAINT "provider_admission_reservations_lane_id_provider_admission_lanes_id_fk" FOREIGN KEY ("lane_id") REFERENCES "public"."provider_admission_lanes"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "provider_admission_reservations" ADD CONSTRAINT "provider_admission_reservations_run_id_heartbeat_runs_id_fk" FOREIGN KEY ("run_id") REFERENCES "public"."heartbeat_runs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "provider_admission_bindings_lane_idx" ON "provider_admission_bindings" USING btree ("lane_id");--> statement-breakpoint
CREATE UNIQUE INDEX "provider_admission_lanes_lane_key_uq" ON "provider_admission_lanes" USING btree ("lane_key");--> statement-breakpoint
CREATE INDEX "provider_admission_lanes_enabled_deadline_idx" ON "provider_admission_lanes" USING btree ("enabled","next_admissible_at");--> statement-breakpoint
CREATE UNIQUE INDEX "provider_admission_reservations_run_uq" ON "provider_admission_reservations" USING btree ("run_id");--> statement-breakpoint
CREATE INDEX "provider_admission_reservations_active_lane_window_idx" ON "provider_admission_reservations" USING btree ("lane_id","window_id","status") WHERE "provider_admission_reservations"."status" in ('reserved', 'completed');
