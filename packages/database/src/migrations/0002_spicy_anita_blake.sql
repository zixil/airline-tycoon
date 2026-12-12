ALTER TABLE "aircraft_types" ADD COLUMN "extended_physics" jsonb;--> statement-breakpoint
ALTER TABLE "airports" ADD COLUMN "plateau_category" text;--> statement-breakpoint
ALTER TABLE "airports" ADD CONSTRAINT "airports_plateau_category_chk" CHECK ("airports"."plateau_category" IS NULL OR "airports"."plateau_category" IN ('standard', 'plateau', 'high_plateau'));