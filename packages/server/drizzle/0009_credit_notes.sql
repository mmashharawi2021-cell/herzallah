CREATE TABLE `credit_notes` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`number` integer NOT NULL,
	`kind` text NOT NULL,
	`invoice_id` integer,
	`purchase_id` integer,
	`party_type` text NOT NULL,
	`party_id` integer NOT NULL,
	`amount` integer DEFAULT 0 NOT NULL,
	`stock_adjusted` integer DEFAULT 0 NOT NULL,
	`profit_earned` integer DEFAULT 0 NOT NULL,
	`date` text NOT NULL,
	`doc_at` text,
	`reason` text,
	`status` text DEFAULT 'posted' NOT NULL,
	`voided_at` integer,
	`voided_by` integer,
	`session_id` integer,
	`user_id` integer NOT NULL,
	`created_at` integer DEFAULT (CAST(unixepoch('subsec') * 1000 AS INTEGER)) NOT NULL,
	FOREIGN KEY (`invoice_id`) REFERENCES `sales_invoices`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`purchase_id`) REFERENCES `purchase_invoices`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`voided_by`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`session_id`) REFERENCES `cash_sessions`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "credit_notes_kind_chk" CHECK("credit_notes"."kind" IN ('sale', 'purchase')),
	CONSTRAINT "credit_notes_party_chk" CHECK("credit_notes"."party_type" IN ('customer', 'supplier')),
	CONSTRAINT "credit_notes_amount_chk" CHECK("credit_notes"."amount" > 0),
	CONSTRAINT "credit_notes_split_chk" CHECK("credit_notes"."stock_adjusted" >= 0 AND "credit_notes"."profit_earned" >= 0)
);
--> statement-breakpoint
CREATE UNIQUE INDEX `credit_notes_number_unique` ON `credit_notes` (`number`);--> statement-breakpoint
CREATE INDEX `credit_notes_invoice_idx` ON `credit_notes` (`invoice_id`);--> statement-breakpoint
CREATE INDEX `credit_notes_purchase_idx` ON `credit_notes` (`purchase_id`);--> statement-breakpoint
CREATE INDEX `credit_notes_party_idx` ON `credit_notes` (`party_type`,`party_id`);