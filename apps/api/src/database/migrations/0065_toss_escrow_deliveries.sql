CREATE TABLE "toss_escrow_deliveries" (
	"payment_id" uuid PRIMARY KEY NOT NULL,
	"confirmed_at" timestamp with time zone NOT NULL,
	"outcome" varchar(32) NOT NULL,
	"reason" varchar(100),
	"delivery_id" varchar(64),
	"request_hash" varchar(64),
	"claim_token" uuid,
	"next_attempt_at" timestamp with time zone,
	"attempts" integer DEFAULT 1 NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "toss_escrow_deliveries" ADD CONSTRAINT "toss_escrow_deliveries_payment_id_payments_id_fk" FOREIGN KEY ("payment_id") REFERENCES "public"."payments"("id") ON DELETE cascade ON UPDATE no action;