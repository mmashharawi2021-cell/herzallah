ALTER TABLE `sales_returns` ADD `status` text DEFAULT 'posted' NOT NULL;--> statement-breakpoint
ALTER TABLE `sales_returns` ADD `voided_at` integer;--> statement-breakpoint
ALTER TABLE `sales_returns` ADD `voided_by` integer REFERENCES users(id);--> statement-breakpoint
ALTER TABLE `purchase_returns` ADD `status` text DEFAULT 'posted' NOT NULL;--> statement-breakpoint
ALTER TABLE `purchase_returns` ADD `voided_at` integer;--> statement-breakpoint
ALTER TABLE `purchase_returns` ADD `voided_by` integer REFERENCES users(id);