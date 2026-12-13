CREATE TABLE "world_last_week_replays" (
	"world_id" text PRIMARY KEY NOT NULL,
	"week_index" integer NOT NULL,
	"state_version" integer NOT NULL,
	"payload_json" jsonb NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "world_last_week_replays_week_chk" CHECK ("world_last_week_replays"."week_index" >= 0),
	CONSTRAINT "world_last_week_replays_version_chk" CHECK ("world_last_week_replays"."state_version" >= 0)
);
--> statement-breakpoint
ALTER TABLE "command_batches" ADD COLUMN "queue_order" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "command_batches" ADD COLUMN "plan_revision" integer DEFAULT 1 NOT NULL;--> statement-breakpoint
ALTER TABLE "command_batches" ADD COLUMN "idempotency_key" text;--> statement-breakpoint
ALTER TABLE "command_batches" ADD COLUMN "label" text;--> statement-breakpoint
ALTER TABLE "world_saves" ADD COLUMN "operating_base_ids" jsonb;--> statement-breakpoint
ALTER TABLE "world_saves" ADD COLUMN "pending_plan_count" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "worlds" ADD COLUMN "plan_queue_revision" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "world_last_week_replays" ADD CONSTRAINT "world_last_week_replays_world_id_worlds_id_fk" FOREIGN KEY ("world_id") REFERENCES "public"."worlds"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "command_batches_world_status_order_idx" ON "command_batches" USING btree ("world_id","status","queue_order","batch_id");--> statement-breakpoint
CREATE UNIQUE INDEX "command_batches_world_idempotency_uidx" ON "command_batches" USING btree ("world_id","idempotency_key") WHERE "command_batches"."idempotency_key" IS NOT NULL;--> statement-breakpoint
ALTER TABLE "command_batches" ADD CONSTRAINT "command_batches_queue_order_chk" CHECK ("command_batches"."queue_order" >= 0);--> statement-breakpoint
ALTER TABLE "command_batches" ADD CONSTRAINT "command_batches_plan_revision_chk" CHECK ("command_batches"."plan_revision" >= 1);--> statement-breakpoint
ALTER TABLE "world_saves" ADD CONSTRAINT "world_saves_pending_plan_count_chk" CHECK ("world_saves"."pending_plan_count" >= 0);--> statement-breakpoint
ALTER TABLE "worlds" ADD CONSTRAINT "worlds_plan_queue_revision_chk" CHECK ("worlds"."plan_queue_revision" >= 0);