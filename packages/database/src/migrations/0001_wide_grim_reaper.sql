CREATE TABLE "world_saves" (
	"save_id" text PRIMARY KEY NOT NULL,
	"world_id" text NOT NULL,
	"slot_kind" text NOT NULL,
	"name" text NOT NULL,
	"airline_name" text NOT NULL,
	"sim_minute" integer NOT NULL,
	"week_number" integer NOT NULL,
	"cash_cents" bigint NOT NULL,
	"fleet_count" integer NOT NULL,
	"route_count" integer NOT NULL,
	"state_version" integer NOT NULL,
	"state_hash" text NOT NULL,
	"compressed_byte_length" integer NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "world_saves_slot_kind_chk" CHECK ("world_saves"."slot_kind" IN ('manual', 'autosave')),
	CONSTRAINT "world_saves_sim_minute_chk" CHECK ("world_saves"."sim_minute" >= 0),
	CONSTRAINT "world_saves_week_number_chk" CHECK ("world_saves"."week_number" >= 0),
	CONSTRAINT "world_saves_fleet_count_chk" CHECK ("world_saves"."fleet_count" >= 0),
	CONSTRAINT "world_saves_route_count_chk" CHECK ("world_saves"."route_count" >= 0),
	CONSTRAINT "world_saves_state_version_chk" CHECK ("world_saves"."state_version" >= 0),
	CONSTRAINT "world_saves_compressed_bytes_chk" CHECK ("world_saves"."compressed_byte_length" >= 0)
);
--> statement-breakpoint
ALTER TABLE "worlds" ADD COLUMN "autosave_enabled" boolean DEFAULT true NOT NULL;--> statement-breakpoint
ALTER TABLE "worlds" ADD COLUMN "last_manual_save_version" integer;--> statement-breakpoint
ALTER TABLE "world_saves" ADD CONSTRAINT "world_saves_world_id_worlds_id_fk" FOREIGN KEY ("world_id") REFERENCES "public"."worlds"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "world_saves_world_kind_updated_idx" ON "world_saves" USING btree ("world_id","slot_kind","updated_at");--> statement-breakpoint
CREATE INDEX "world_saves_updated_idx" ON "world_saves" USING btree ("updated_at");--> statement-breakpoint
ALTER TABLE "worlds" ADD CONSTRAINT "worlds_last_manual_save_version_chk" CHECK ("worlds"."last_manual_save_version" IS NULL OR "worlds"."last_manual_save_version" >= 0);