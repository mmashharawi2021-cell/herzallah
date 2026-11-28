CREATE TABLE `clearing_vouchers` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`number` integer NOT NULL,
	`customer_id` integer NOT NULL,
	`supplier_id` integer NOT NULL,
	`date` text NOT NULL,
	`amount` integer DEFAULT 0 NOT NULL,
	`reference` text,
	`status` text DEFAULT 'posted' NOT NULL,
	`session_id` integer,
	`user_id` integer NOT NULL,
	`notes` text,
	`created_at` integer DEFAULT (CAST(unixepoch('subsec') * 1000 AS INTEGER)) NOT NULL,
	FOREIGN KEY (`customer_id`) REFERENCES `customers`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`supplier_id`) REFERENCES `suppliers`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`session_id`) REFERENCES `cash_sessions`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "clearing_amount_chk" CHECK("clearing_vouchers"."amount" > 0)
);
--> statement-breakpoint
CREATE UNIQUE INDEX `clearing_vouchers_number_unique` ON `clearing_vouchers` (`number`);--> statement-breakpoint
CREATE INDEX `clearing_customer_idx` ON `clearing_vouchers` (`customer_id`);--> statement-breakpoint
CREATE INDEX `clearing_supplier_idx` ON `clearing_vouchers` (`supplier_id`);--> statement-breakpoint
UPDATE `party_ledger` SET `doc_type` = 'purchase_payment' WHERE `party_type` = 'supplier' AND `doc_type` = 'payment' AND `description` LIKE 'دفعة على فاتورة شراء%';
