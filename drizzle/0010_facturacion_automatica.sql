CREATE TABLE "arca_tickets" (
	"key" text PRIMARY KEY NOT NULL,
	"token" text NOT NULL,
	"sign" text NOT NULL,
	"expires_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
ALTER TABLE "arca_tickets" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "electronic_vouchers" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"sale_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"voucher_type" integer NOT NULL,
	"environment" text NOT NULL,
	"point_of_sale" integer NOT NULL,
	"number" integer,
	"issued_on" date NOT NULL,
	"amount_ars_minor" bigint NOT NULL,
	"service_from" date NOT NULL,
	"service_to" date NOT NULL,
	"payment_due" date NOT NULL,
	"cae" text,
	"cae_due_on" date,
	"associated_voucher_id" uuid,
	"status" text DEFAULT 'pending' NOT NULL,
	"late" boolean DEFAULT false NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"last_error" text,
	"attempt_started_at" timestamp with time zone,
	"shared_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "electronic_vouchers_kind_valid" CHECK ("electronic_vouchers"."kind" in ('invoice', 'credit_note')),
	CONSTRAINT "electronic_vouchers_status_valid" CHECK ("electronic_vouchers"."status" in ('pending', 'authorized')),
	CONSTRAINT "electronic_vouchers_environment_valid" CHECK ("electronic_vouchers"."environment" in ('homologacion', 'produccion', 'local')),
	CONSTRAINT "electronic_vouchers_type_matches_kind" CHECK (("electronic_vouchers"."kind" = 'invoice' and "electronic_vouchers"."voucher_type" = 11)
        or ("electronic_vouchers"."kind" = 'credit_note' and "electronic_vouchers"."voucher_type" = 13)),
	CONSTRAINT "electronic_vouchers_amount_positive" CHECK ("electronic_vouchers"."amount_ars_minor" > 0),
	CONSTRAINT "electronic_vouchers_point_of_sale_positive" CHECK ("electronic_vouchers"."point_of_sale" > 0),
	CONSTRAINT "electronic_vouchers_number_positive" CHECK ("electronic_vouchers"."number" is null or "electronic_vouchers"."number" > 0),
	CONSTRAINT "electronic_vouchers_attempts_not_negative" CHECK ("electronic_vouchers"."attempts" >= 0),
	CONSTRAINT "electronic_vouchers_service_period_valid" CHECK ("electronic_vouchers"."service_from" <= "electronic_vouchers"."service_to"),
	CONSTRAINT "electronic_vouchers_authorized_needs_data" CHECK ("electronic_vouchers"."status" <> 'authorized' or ("electronic_vouchers"."number" is not null and "electronic_vouchers"."cae" is not null and "electronic_vouchers"."cae_due_on" is not null)),
	CONSTRAINT "electronic_vouchers_credit_note_needs_invoice" CHECK (("electronic_vouchers"."kind" = 'credit_note') = ("electronic_vouchers"."associated_voucher_id" is not null))
);
--> statement-breakpoint
ALTER TABLE "electronic_vouchers" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "invoicing_turn" (
	"id" text PRIMARY KEY NOT NULL,
	"holder" text,
	"expires_at" timestamp with time zone
);
--> statement-breakpoint
ALTER TABLE "invoicing_turn" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "orders" ALTER COLUMN "adult_confirmed_at" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "sales" ADD COLUMN "unused_reminder_sent_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "sales" ADD COLUMN "credit_note_dismissed_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "electronic_vouchers" ADD CONSTRAINT "electronic_vouchers_sale_id_sales_id_fk" FOREIGN KEY ("sale_id") REFERENCES "public"."sales"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "electronic_vouchers" ADD CONSTRAINT "electronic_vouchers_associated_voucher_id_electronic_vouchers_id_fk" FOREIGN KEY ("associated_voucher_id") REFERENCES "public"."electronic_vouchers"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "electronic_vouchers_sale_invoice_unique" ON "electronic_vouchers" USING btree ("sale_id","environment") WHERE "electronic_vouchers"."kind" = 'invoice';--> statement-breakpoint
CREATE UNIQUE INDEX "electronic_vouchers_sale_pending_credit_note_unique" ON "electronic_vouchers" USING btree ("sale_id","environment") WHERE "electronic_vouchers"."kind" = 'credit_note' and "electronic_vouchers"."status" = 'pending';--> statement-breakpoint
CREATE UNIQUE INDEX "electronic_vouchers_authorized_number_unique" ON "electronic_vouchers" USING btree ("environment","point_of_sale","voucher_type","number") WHERE "electronic_vouchers"."status" = 'authorized';--> statement-breakpoint
CREATE INDEX "electronic_vouchers_status_idx" ON "electronic_vouchers" USING btree ("status");--> statement-breakpoint
CREATE INDEX "electronic_vouchers_sale_id_idx" ON "electronic_vouchers" USING btree ("sale_id");--> statement-breakpoint
CREATE INDEX "electronic_vouchers_associated_voucher_id_idx" ON "electronic_vouchers" USING btree ("associated_voucher_id");