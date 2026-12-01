ALTER TABLE "reservations" ADD COLUMN "wallet_next_check_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "reservations" ADD COLUMN "wallet_client_exit" varchar(32);--> statement-breakpoint
ALTER TABLE "reservations" ADD COLUMN "wallet_checked_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "reservations" ADD COLUMN "wallet_support_thread_id" uuid;--> statement-breakpoint
ALTER TABLE "reservations" ADD COLUMN "wallet_charge_reported_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "reservations" ADD COLUMN "wallet_retry_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "reservations" ADD COLUMN "wallet_notified_state" varchar(24);--> statement-breakpoint
ALTER TABLE "reservations" ADD COLUMN "wallet_notice_after" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "reservations" ADD CONSTRAINT "reservations_wallet_support_thread_id_support_threads_id_fk" FOREIGN KEY ("wallet_support_thread_id") REFERENCES "public"."support_threads"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "idx_reservations_wallet_due" ON "reservations" USING btree ("wallet_next_check_at","id") WHERE "reservations"."wallet_next_check_at" is not null;