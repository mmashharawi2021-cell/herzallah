DROP INDEX `purchase_invoices_number_unique`;--> statement-breakpoint
ALTER TABLE `purchase_invoices` ADD `version` integer DEFAULT 1 NOT NULL;--> statement-breakpoint
ALTER TABLE `purchase_invoices` ADD `replaces_purchase_id` integer REFERENCES purchase_invoices(id);--> statement-breakpoint
ALTER TABLE `purchase_invoices` ADD `voided_at` integer;--> statement-breakpoint
ALTER TABLE `purchase_invoices` ADD `voided_by` integer REFERENCES users(id);--> statement-breakpoint
CREATE UNIQUE INDEX `purchase_invoices_active_number_uq` ON `purchase_invoices` (`number`) WHERE "purchase_invoices"."status" <> 'voided';