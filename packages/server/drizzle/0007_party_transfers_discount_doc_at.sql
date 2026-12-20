CREATE TABLE `party_transfers` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`number` integer NOT NULL,
	`party_type` text NOT NULL,
	`from_party_id` integer NOT NULL,
	`to_party_id` integer NOT NULL,
	`amount` integer DEFAULT 0 NOT NULL,
	`date` text NOT NULL,
	`doc_at` text,
	`reference_invoice_id` integer,
	`reference` text,
	`status` text DEFAULT 'posted' NOT NULL,
	`voided_at` integer,
	`voided_by` integer,
	`session_id` integer,
	`user_id` integer NOT NULL,
	`notes` text,
	`created_at` integer DEFAULT (CAST(unixepoch('subsec') * 1000 AS INTEGER)) NOT NULL,
	FOREIGN KEY (`reference_invoice_id`) REFERENCES `sales_invoices`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`voided_by`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`session_id`) REFERENCES `cash_sessions`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "party_transfers_type_chk" CHECK("party_transfers"."party_type" IN ('customer', 'supplier')),
	CONSTRAINT "party_transfers_amount_chk" CHECK("party_transfers"."amount" > 0),
	CONSTRAINT "party_transfers_diff_chk" CHECK("party_transfers"."from_party_id" <> "party_transfers"."to_party_id")
);
--> statement-breakpoint
CREATE UNIQUE INDEX `party_transfers_number_unique` ON `party_transfers` (`number`);--> statement-breakpoint
CREATE INDEX `party_transfers_from_idx` ON `party_transfers` (`party_type`,`from_party_id`);--> statement-breakpoint
CREATE INDEX `party_transfers_to_idx` ON `party_transfers` (`party_type`,`to_party_id`);--> statement-breakpoint
ALTER TABLE `clearing_vouchers` ADD `doc_at` text;--> statement-breakpoint
ALTER TABLE `expenses` ADD `doc_at` text;--> statement-breakpoint
ALTER TABLE `vouchers` ADD `doc_at` text;--> statement-breakpoint
ALTER TABLE `vouchers` ADD `discount` integer DEFAULT 0 NOT NULL;