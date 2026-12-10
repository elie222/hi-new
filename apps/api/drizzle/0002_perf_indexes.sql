CREATE INDEX "groups_owner_idx" ON "groups" USING btree ("owner_id");--> statement-breakpoint
CREATE INDEX "handles_email_idx" ON "handles" USING btree ("email");--> statement-breakpoint
CREATE INDEX "handles_status_created_idx" ON "handles" USING btree ("status","created_at");--> statement-breakpoint
CREATE INDEX "handles_setup_code_hash_idx" ON "handles" USING btree ("setup_code_hash");--> statement-breakpoint
CREATE INDEX "invites_creator_idx" ON "invites" USING btree ("creator_id");--> statement-breakpoint
CREATE INDEX "messages_to_id_idx" ON "messages" USING btree ("to_id","id");--> statement-breakpoint
CREATE INDEX "messages_from_id_idx" ON "messages" USING btree ("from_id","id");