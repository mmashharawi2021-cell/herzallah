CREATE TABLE `stock_count_lines` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`session_id` integer NOT NULL,
	`product_id` integer NOT NULL,
	`counted_base` integer,
	`system_base` integer NOT NULL,
	`counted_at` integer,
	`counted_by` integer,
	FOREIGN KEY (`session_id`) REFERENCES `stock_count_sessions`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`product_id`) REFERENCES `products`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`counted_by`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "stock_count_counted_chk" CHECK("stock_count_lines"."counted_base" IS NULL OR "stock_count_lines"."counted_base" >= 0)
);
--> statement-breakpoint
CREATE UNIQUE INDEX `stock_count_line_uq` ON `stock_count_lines` (`session_id`,`product_id`);--> statement-breakpoint
CREATE INDEX `stock_count_line_session_idx` ON `stock_count_lines` (`session_id`);--> statement-breakpoint
CREATE TABLE `stock_count_sessions` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`number` integer NOT NULL,
	`status` text DEFAULT 'open' NOT NULL,
	`category_id` integer,
	`title` text NOT NULL,
	`notes` text,
	`created_by` integer NOT NULL,
	`created_at` integer DEFAULT (CAST(unixepoch('subsec') * 1000 AS INTEGER)) NOT NULL,
	`updated_at` integer,
	`posted_by` integer,
	`approved_by` integer,
	`posted_at` integer,
	`adjustment_id` integer,
	FOREIGN KEY (`category_id`) REFERENCES `categories`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`created_by`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`posted_by`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`approved_by`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`adjustment_id`) REFERENCES `stock_adjustments`(`id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "stock_count_status_chk" CHECK("stock_count_sessions"."status" IN ('open', 'posted', 'cancelled'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `stock_count_sessions_number_unique` ON `stock_count_sessions` (`number`);