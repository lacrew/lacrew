CREATE TABLE "orchestrator_epoch_cleared" (
	"org_id" text DEFAULT 'default' NOT NULL,
	"key" text NOT NULL,
	"cleared_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "orchestrator_epoch_cleared_org_id_key_pk" PRIMARY KEY("org_id","key")
);
