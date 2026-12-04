CREATE TABLE "aircraft_types" (
	"catalog_id" text NOT NULL,
	"entity_id" text NOT NULL,
	"model_code" text NOT NULL,
	"manufacturer" text NOT NULL,
	"name" text NOT NULL,
	"economy_seats" integer NOT NULL,
	"range_meters" integer NOT NULL,
	"cruise_kmh" integer NOT NULL,
	"turnaround_minutes" integer NOT NULL,
	"fuel_burn_kg_per_km_milli" integer NOT NULL,
	"fixed_fuel_kg_milli" integer NOT NULL,
	"maintenance_cents_per_block_hour" bigint NOT NULL,
	"crew_cents_per_block_hour" bigint NOT NULL,
	"purchase_price_cents" bigint NOT NULL,
	"min_runway_length_meters" integer NOT NULL,
	CONSTRAINT "aircraft_types_catalog_id_entity_id_pk" PRIMARY KEY("catalog_id","entity_id"),
	CONSTRAINT "aircraft_types_seats_chk" CHECK ("aircraft_types"."economy_seats" > 0),
	CONSTRAINT "aircraft_types_range_chk" CHECK ("aircraft_types"."range_meters" > 0),
	CONSTRAINT "aircraft_types_runway_chk" CHECK ("aircraft_types"."min_runway_length_meters" >= 0)
);
--> statement-breakpoint
CREATE TABLE "airports" (
	"catalog_id" text NOT NULL,
	"entity_id" text NOT NULL,
	"iata_code" text NOT NULL,
	"icao_code" text NOT NULL,
	"name" text NOT NULL,
	"city" text NOT NULL,
	"country" text NOT NULL,
	"region" text NOT NULL,
	"latitude_microdeg" integer NOT NULL,
	"longitude_microdeg" integer NOT NULL,
	"elevation_meters" integer NOT NULL,
	"population_catchment" bigint NOT NULL,
	"income_index_bps" integer NOT NULL,
	"tourism_index_bps" integer NOT NULL,
	"runway_count" integer NOT NULL,
	"longest_runway_meters" integer NOT NULL,
	"runway_efficiency_bps" integer NOT NULL,
	"capacity_provenance" text NOT NULL,
	"capacity_source_version" text NOT NULL,
	"movements_per_hour" integer NOT NULL,
	"movements_per_15_minutes" integer NOT NULL,
	"departure_fee_cents" bigint NOT NULL,
	"arrival_fee_cents" bigint NOT NULL,
	"utc_offset_minutes" integer NOT NULL,
	CONSTRAINT "airports_catalog_id_entity_id_pk" PRIMARY KEY("catalog_id","entity_id"),
	CONSTRAINT "airports_utc_offset_chk" CHECK ("airports"."utc_offset_minutes" BETWEEN -720 AND 840),
	CONSTRAINT "airports_runway_count_chk" CHECK ("airports"."runway_count" >= 0),
	CONSTRAINT "airports_longest_runway_chk" CHECK ("airports"."longest_runway_meters" >= 0),
	CONSTRAINT "airports_efficiency_bps_chk" CHECK ("airports"."runway_efficiency_bps" BETWEEN 0 AND 10000),
	CONSTRAINT "airports_capacity_provenance_chk" CHECK ("airports"."capacity_provenance" IN ('published', 'estimated')),
	CONSTRAINT "airports_movements_chk" CHECK ("airports"."movements_per_hour" >= 0 AND "airports"."movements_per_15_minutes" >= 0 AND "airports"."movements_per_15_minutes" <= "airports"."movements_per_hour"),
	CONSTRAINT "airports_zero_runway_capacity_chk" CHECK ("airports"."runway_count" > 0 OR ("airports"."movements_per_hour" = 0 AND "airports"."movements_per_15_minutes" = 0))
);
--> statement-breakpoint
CREATE TABLE "catalogs" (
	"id" text PRIMARY KEY NOT NULL,
	"content_hash" text NOT NULL,
	"provenance" text NOT NULL,
	"license_id" text NOT NULL,
	"version" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "command_batches" (
	"world_id" text NOT NULL,
	"batch_id" text NOT NULL,
	"airline_id" text NOT NULL,
	"expected_version" integer NOT NULL,
	"status" text NOT NULL,
	"applied_version" integer,
	"outcome_json" jsonb,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "command_batches_world_id_batch_id_pk" PRIMARY KEY("world_id","batch_id"),
	CONSTRAINT "command_batches_status_chk" CHECK ("command_batches"."status" IN ('PENDING', 'APPLIED', 'REJECTED'))
);
--> statement-breakpoint
CREATE TABLE "commands" (
	"world_id" text NOT NULL,
	"command_id" text NOT NULL,
	"sequence" integer NOT NULL,
	"airline_id" text NOT NULL,
	"expected_version" integer NOT NULL,
	"batch_id" text NOT NULL,
	"payload" jsonb NOT NULL,
	"status" text NOT NULL,
	"applied_version" integer,
	"error_json" jsonb,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "commands_world_id_command_id_pk" PRIMARY KEY("world_id","command_id"),
	CONSTRAINT "commands_status_chk" CHECK ("commands"."status" IN ('PENDING', 'APPLIED', 'REJECTED'))
);
--> statement-breakpoint
CREATE TABLE "events" (
	"world_id" text NOT NULL,
	"version" integer NOT NULL,
	"sequence" integer NOT NULL,
	"event_id" text NOT NULL,
	"sim_minute" integer NOT NULL,
	"type" text NOT NULL,
	"payload" jsonb NOT NULL,
	CONSTRAINT "events_world_id_version_sequence_pk" PRIMARY KEY("world_id","version","sequence")
);
--> statement-breakpoint
CREATE TABLE "jobs" (
	"id" text PRIMARY KEY NOT NULL,
	"world_id" text NOT NULL,
	"request_idempotency_key" text NOT NULL,
	"input_version" integer NOT NULL,
	"committed_version" integer,
	"status" text NOT NULL,
	"stage" text DEFAULT 'QUEUED' NOT NULL,
	"lease_until" timestamp with time zone,
	"fencing_token" text NOT NULL,
	"error" jsonb,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "jobs_status_chk" CHECK ("jobs"."status" IN ('PENDING', 'RUNNING', 'SUCCEEDED', 'FAILED'))
);
--> statement-breakpoint
CREATE TABLE "ledger_entries" (
	"world_id" text NOT NULL,
	"entry_id" text NOT NULL,
	"version" integer NOT NULL,
	"airline_id" text NOT NULL,
	"account" text NOT NULL,
	"debit_cents" bigint NOT NULL,
	"credit_cents" bigint NOT NULL,
	"transaction_id" text NOT NULL,
	"settlement_id" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "ledger_entries_world_id_entry_id_pk" PRIMARY KEY("world_id","entry_id"),
	CONSTRAINT "ledger_entries_single_nonzero_side_chk" CHECK ("ledger_entries"."debit_cents" >= 0 AND "ledger_entries"."credit_cents" >= 0 AND (("ledger_entries"."debit_cents" > 0 AND "ledger_entries"."credit_cents" = 0) OR ("ledger_entries"."debit_cents" = 0 AND "ledger_entries"."credit_cents" > 0)))
);
--> statement-breakpoint
CREATE TABLE "snapshots" (
	"world_id" text NOT NULL,
	"version" integer NOT NULL,
	"schema_version" integer NOT NULL,
	"state_json" jsonb NOT NULL,
	"state_hash" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "snapshots_world_id_version_pk" PRIMARY KEY("world_id","version")
);
--> statement-breakpoint
CREATE TABLE "weekly_reports" (
	"world_id" text NOT NULL,
	"week" integer NOT NULL,
	"airline_id" text NOT NULL,
	"metrics_json" jsonb NOT NULL,
	CONSTRAINT "weekly_reports_world_id_week_airline_id_pk" PRIMARY KEY("world_id","week","airline_id")
);
--> statement-breakpoint
CREATE TABLE "worlds" (
	"id" text PRIMARY KEY NOT NULL,
	"owner_id" text NOT NULL,
	"name" text NOT NULL,
	"seed" text NOT NULL,
	"rules_version" text NOT NULL,
	"catalog_id" text NOT NULL,
	"catalog_version" text NOT NULL,
	"current_version" integer DEFAULT 0 NOT NULL,
	"sim_minute" integer DEFAULT 0 NOT NULL,
	"event_cursor" text DEFAULT '0:0:0' NOT NULL,
	"status" text DEFAULT 'READY' NOT NULL,
	"claim_token" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "worlds_status_chk" CHECK ("worlds"."status" IN ('READY', 'RUNNING', 'FAILED')),
	CONSTRAINT "worlds_version_chk" CHECK ("worlds"."current_version" >= 0),
	CONSTRAINT "worlds_sim_minute_chk" CHECK ("worlds"."sim_minute" >= 0)
);
--> statement-breakpoint
ALTER TABLE "aircraft_types" ADD CONSTRAINT "aircraft_types_catalog_id_catalogs_id_fk" FOREIGN KEY ("catalog_id") REFERENCES "public"."catalogs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "airports" ADD CONSTRAINT "airports_catalog_id_catalogs_id_fk" FOREIGN KEY ("catalog_id") REFERENCES "public"."catalogs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "command_batches" ADD CONSTRAINT "command_batches_world_id_worlds_id_fk" FOREIGN KEY ("world_id") REFERENCES "public"."worlds"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "commands" ADD CONSTRAINT "commands_world_id_worlds_id_fk" FOREIGN KEY ("world_id") REFERENCES "public"."worlds"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "commands" ADD CONSTRAINT "commands_batch_fk" FOREIGN KEY ("world_id","batch_id") REFERENCES "public"."command_batches"("world_id","batch_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "events" ADD CONSTRAINT "events_world_id_worlds_id_fk" FOREIGN KEY ("world_id") REFERENCES "public"."worlds"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "jobs" ADD CONSTRAINT "jobs_world_id_worlds_id_fk" FOREIGN KEY ("world_id") REFERENCES "public"."worlds"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ledger_entries" ADD CONSTRAINT "ledger_entries_world_id_worlds_id_fk" FOREIGN KEY ("world_id") REFERENCES "public"."worlds"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "snapshots" ADD CONSTRAINT "snapshots_world_id_worlds_id_fk" FOREIGN KEY ("world_id") REFERENCES "public"."worlds"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "weekly_reports" ADD CONSTRAINT "weekly_reports_world_id_worlds_id_fk" FOREIGN KEY ("world_id") REFERENCES "public"."worlds"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "worlds" ADD CONSTRAINT "worlds_catalog_id_catalogs_id_fk" FOREIGN KEY ("catalog_id") REFERENCES "public"."catalogs"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "airports_catalog_iata_idx" ON "airports" USING btree ("catalog_id","iata_code");--> statement-breakpoint
CREATE INDEX "command_batches_world_status_idx" ON "command_batches" USING btree ("world_id","status");--> statement-breakpoint
CREATE UNIQUE INDEX "commands_world_sequence_uidx" ON "commands" USING btree ("world_id","sequence");--> statement-breakpoint
CREATE INDEX "commands_world_status_sequence_idx" ON "commands" USING btree ("world_id","status","sequence");--> statement-breakpoint
CREATE UNIQUE INDEX "events_world_event_id_uidx" ON "events" USING btree ("world_id","event_id");--> statement-breakpoint
CREATE UNIQUE INDEX "jobs_world_idempotency_uidx" ON "jobs" USING btree ("world_id","request_idempotency_key");--> statement-breakpoint
CREATE UNIQUE INDEX "jobs_world_active_uidx" ON "jobs" USING btree ("world_id") WHERE "jobs"."status" IN ('PENDING', 'RUNNING');--> statement-breakpoint
CREATE INDEX "ledger_entries_world_airline_version_idx" ON "ledger_entries" USING btree ("world_id","airline_id","version");--> statement-breakpoint
CREATE INDEX "weekly_reports_world_airline_week_idx" ON "weekly_reports" USING btree ("world_id","airline_id","week");