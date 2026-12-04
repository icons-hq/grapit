CREATE TABLE "ax_read_log" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"outcome" varchar(16) NOT NULL,
	"table_name" varchar(80),
	"column_names" jsonb,
	"filter_columns" jsonb,
	"row_count" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX "idx_ax_read_log_created_at" ON "ax_read_log" USING btree ("created_at");