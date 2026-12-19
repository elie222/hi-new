CREATE TABLE "rotated_owner_tokens" (
	"token_hash" text PRIMARY KEY NOT NULL,
	"handle_id" bigint NOT NULL,
	"rotated_at" timestamp with time zone NOT NULL,
	"last_rejected_at" timestamp with time zone
);

--> statement-breakpoint
ALTER TABLE "rotated_owner_tokens" ADD CONSTRAINT "rotated_owner_tokens_handle_id_handles_id_fk" FOREIGN KEY ("handle_id") REFERENCES "public"."handles"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
CREATE INDEX "rotated_owner_handle_idx" ON "rotated_owner_tokens" USING btree ("handle_id");
--> statement-breakpoint
CREATE INDEX "rotated_owner_time_idx" ON "rotated_owner_tokens" USING btree ("rotated_at");
