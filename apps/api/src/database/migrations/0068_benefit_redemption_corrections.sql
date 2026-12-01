CREATE TABLE "ticket_benefit_redemption_corrections" (
	"redemption_record_id" uuid PRIMARY KEY NOT NULL,
	"operator_user_id" uuid NOT NULL,
	"reason" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "ticket_benefit_redemption_corrections" ADD CONSTRAINT "tbrc_redemption_record_fk" FOREIGN KEY ("redemption_record_id") REFERENCES "public"."ticket_benefit_redemption_records"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ticket_benefit_redemption_corrections" ADD CONSTRAINT "tbrc_operator_fk" FOREIGN KEY ("operator_user_id") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE no action;