CREATE TABLE `audit_log` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`created_at` integer DEFAULT (CAST(unixepoch('subsec') * 1000 AS INTEGER)) NOT NULL,
	`user_id` integer NOT NULL,
	`approved_by_user_id` integer,
	`session_id` integer,
	`action` text NOT NULL,
	`entity` text,
	`entity_id` integer,
	`before` text,
	`after` text,
	`note` text,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`approved_by_user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `audit_at_idx` ON `audit_log` (`created_at`);--> statement-breakpoint
CREATE INDEX `audit_approved_idx` ON `audit_log` (`approved_by_user_id`,`created_at`);--> statement-breakpoint
CREATE TABLE `backups` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`created_at` integer DEFAULT (CAST(unixepoch('subsec') * 1000 AS INTEGER)) NOT NULL,
	`kind` text NOT NULL,
	`status` text NOT NULL,
	`path` text,
	`size_bytes` integer,
	`encrypted` integer DEFAULT false NOT NULL,
	`error` text
);
--> statement-breakpoint
CREATE TABLE `doc_sequences` (
	`doc_type` text PRIMARY KEY NOT NULL,
	`next_number` integer DEFAULT 1 NOT NULL
);
--> statement-breakpoint
CREATE TABLE `settings` (
	`key` text PRIMARY KEY NOT NULL,
	`value` text NOT NULL,
	`created_at` integer DEFAULT (CAST(unixepoch('subsec') * 1000 AS INTEGER)) NOT NULL
);
--> statement-breakpoint
CREATE TABLE `users` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`name` text NOT NULL,
	`role` text NOT NULL,
	`pin_hash` text NOT NULL,
	`active` integer DEFAULT true NOT NULL,
	`created_at` integer DEFAULT (CAST(unixepoch('subsec') * 1000 AS INTEGER)) NOT NULL,
	CONSTRAINT "users_role_chk" CHECK("users"."role" IN ('owner', 'cashier'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `users_name_unique` ON `users` (`name`);--> statement-breakpoint
CREATE TABLE `batches` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`product_id` integer NOT NULL,
	`expiry_date` text,
	`qty_received` integer NOT NULL,
	`qty_remaining` integer NOT NULL,
	`source_type` text NOT NULL,
	`source_id` integer,
	`created_at` integer DEFAULT (CAST(unixepoch('subsec') * 1000 AS INTEGER)) NOT NULL,
	FOREIGN KEY (`product_id`) REFERENCES `products`(`id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "batches_qty_chk" CHECK("batches"."qty_remaining" >= 0 AND "batches"."qty_remaining" <= "batches"."qty_received")
);
--> statement-breakpoint
CREATE INDEX `batches_fefo_idx` ON `batches` (`product_id`,`expiry_date`);--> statement-breakpoint
CREATE TABLE `categories` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`name` text NOT NULL,
	`sort` integer DEFAULT 0 NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `categories_name_unique` ON `categories` (`name`);--> statement-breakpoint
CREATE TABLE `product_units` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`product_id` integer NOT NULL,
	`name` text NOT NULL,
	`factor` integer NOT NULL,
	`price_retail` integer DEFAULT 0 NOT NULL,
	`price_wholesale` integer DEFAULT 0 NOT NULL,
	`price_super_wholesale` integer DEFAULT 0 NOT NULL,
	`is_default_sale` integer DEFAULT false NOT NULL,
	`is_default_purchase` integer DEFAULT false NOT NULL,
	`active` integer DEFAULT true NOT NULL,
	FOREIGN KEY (`product_id`) REFERENCES `products`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "product_units_factor_chk" CHECK("product_units"."factor" >= 1),
	CONSTRAINT "product_units_prices_chk" CHECK("product_units"."price_retail" >= 0 AND "product_units"."price_wholesale" >= 0 AND "product_units"."price_super_wholesale" >= 0)
);
--> statement-breakpoint
CREATE UNIQUE INDEX `product_units_name_uq` ON `product_units` (`product_id`,`name`);--> statement-breakpoint
CREATE UNIQUE INDEX `product_units_one_base_uq` ON `product_units` (`product_id`) WHERE "product_units"."factor" = 1;--> statement-breakpoint
CREATE TABLE `products` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`code` text NOT NULL,
	`name` text NOT NULL,
	`name_normalized` text NOT NULL,
	`category_id` integer,
	`min_stock_base` integer DEFAULT 0 NOT NULL,
	`track_expiry` integer DEFAULT false NOT NULL,
	`active` integer DEFAULT true NOT NULL,
	`notes` text,
	`stock_qty` integer DEFAULT 0 NOT NULL,
	`stock_value` integer DEFAULT 0 NOT NULL,
	`last_cost_agorot` integer DEFAULT 0 NOT NULL,
	`last_cost_base_qty` integer DEFAULT 1 NOT NULL,
	`created_at` integer DEFAULT (CAST(unixepoch('subsec') * 1000 AS INTEGER)) NOT NULL,
	FOREIGN KEY (`category_id`) REFERENCES `categories`(`id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "products_last_cost_qty_chk" CHECK("products"."last_cost_base_qty" > 0)
);
--> statement-breakpoint
CREATE UNIQUE INDEX `products_code_unique` ON `products` (`code`);--> statement-breakpoint
CREATE INDEX `products_name_norm_idx` ON `products` (`name_normalized`);--> statement-breakpoint
CREATE INDEX `products_category_idx` ON `products` (`category_id`);--> statement-breakpoint
CREATE TABLE `stock_movements` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`product_id` integer NOT NULL,
	`type` text NOT NULL,
	`ref_type` text,
	`ref_id` integer,
	`qty_base` integer NOT NULL,
	`value` integer NOT NULL,
	`qty_after` integer NOT NULL,
	`value_after` integer NOT NULL,
	`user_id` integer NOT NULL,
	`created_at` integer DEFAULT (CAST(unixepoch('subsec') * 1000 AS INTEGER)) NOT NULL,
	FOREIGN KEY (`product_id`) REFERENCES `products`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `stock_mov_product_idx` ON `stock_movements` (`product_id`,`created_at`);--> statement-breakpoint
CREATE TABLE `unit_barcodes` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`unit_id` integer NOT NULL,
	`barcode` text NOT NULL,
	FOREIGN KEY (`unit_id`) REFERENCES `product_units`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `unit_barcodes_barcode_unique` ON `unit_barcodes` (`barcode`);--> statement-breakpoint
CREATE TABLE `customers` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`code` text NOT NULL,
	`name` text NOT NULL,
	`name_normalized` text NOT NULL,
	`phone` text,
	`address` text,
	`price_tier` text DEFAULT 'retail' NOT NULL,
	`credit_limit` integer DEFAULT 0 NOT NULL,
	`opening_balance` integer DEFAULT 0 NOT NULL,
	`opening_date` text,
	`is_walk_in` integer DEFAULT false NOT NULL,
	`active` integer DEFAULT true NOT NULL,
	`notes` text,
	`created_at` integer DEFAULT (CAST(unixepoch('subsec') * 1000 AS INTEGER)) NOT NULL,
	CONSTRAINT "customers_tier_chk" CHECK("customers"."price_tier" IN ('retail', 'wholesale', 'super_wholesale')),
	CONSTRAINT "customers_credit_chk" CHECK("customers"."credit_limit" >= 0)
);
--> statement-breakpoint
CREATE UNIQUE INDEX `customers_code_unique` ON `customers` (`code`);--> statement-breakpoint
CREATE INDEX `customers_name_norm_idx` ON `customers` (`name_normalized`);--> statement-breakpoint
CREATE TABLE `party_ledger` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`party_type` text NOT NULL,
	`party_id` integer NOT NULL,
	`date` text NOT NULL,
	`doc_type` text NOT NULL,
	`doc_id` integer,
	`debit` integer DEFAULT 0 NOT NULL,
	`credit` integer DEFAULT 0 NOT NULL,
	`description` text,
	`session_id` integer,
	`user_id` integer NOT NULL,
	`created_at` integer DEFAULT (CAST(unixepoch('subsec') * 1000 AS INTEGER)) NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "party_ledger_amounts_chk" CHECK("party_ledger"."debit" >= 0 AND "party_ledger"."credit" >= 0)
);
--> statement-breakpoint
CREATE INDEX `party_ledger_party_idx` ON `party_ledger` (`party_type`,`party_id`,`date`);--> statement-breakpoint
CREATE TABLE `suppliers` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`name` text NOT NULL,
	`name_normalized` text NOT NULL,
	`phone` text,
	`address` text,
	`opening_balance` integer DEFAULT 0 NOT NULL,
	`opening_date` text,
	`active` integer DEFAULT true NOT NULL,
	`notes` text,
	`created_at` integer DEFAULT (CAST(unixepoch('subsec') * 1000 AS INTEGER)) NOT NULL
);
--> statement-breakpoint
CREATE TABLE `box_transfers` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`number` integer NOT NULL,
	`session_id` integer NOT NULL,
	`from_method_id` integer,
	`to_method_id` integer,
	`ils_amount` integer DEFAULT 0 NOT NULL,
	`notes` text,
	`user_id` integer NOT NULL,
	`created_at` integer DEFAULT (CAST(unixepoch('subsec') * 1000 AS INTEGER)) NOT NULL,
	FOREIGN KEY (`session_id`) REFERENCES `cash_sessions`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`from_method_id`) REFERENCES `payment_methods`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`to_method_id`) REFERENCES `payment_methods`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX `box_transfers_number_unique` ON `box_transfers` (`number`);--> statement-breakpoint
CREATE TABLE `cash_sessions` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`business_date` text NOT NULL,
	`status` text DEFAULT 'open' NOT NULL,
	`created_at` integer DEFAULT (CAST(unixepoch('subsec') * 1000 AS INTEGER)) NOT NULL,
	`opened_by` integer NOT NULL,
	`closed_at` integer,
	`closed_by` integer,
	`notes` text,
	FOREIGN KEY (`opened_by`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`closed_by`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "cash_sessions_status_chk" CHECK("cash_sessions"."status" IN ('open', 'closed'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `cash_sessions_one_open_uq` ON `cash_sessions` (`status`) WHERE "cash_sessions"."status" = 'open';--> statement-breakpoint
CREATE TABLE `cash_transactions` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`session_id` integer NOT NULL,
	`payment_method_id` integer NOT NULL,
	`direction` text NOT NULL,
	`currency` text NOT NULL,
	`foreign_amount` integer NOT NULL,
	`exchange_rate_micro` integer NOT NULL,
	`ils_amount` integer DEFAULT 0 NOT NULL,
	`doc_type` text NOT NULL,
	`doc_id` integer,
	`reference` text,
	`user_id` integer NOT NULL,
	`created_at` integer DEFAULT (CAST(unixepoch('subsec') * 1000 AS INTEGER)) NOT NULL,
	FOREIGN KEY (`session_id`) REFERENCES `cash_sessions`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`payment_method_id`) REFERENCES `payment_methods`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "cash_tx_dir_chk" CHECK("cash_transactions"."direction" IN ('in', 'out')),
	CONSTRAINT "cash_tx_amounts_chk" CHECK("cash_transactions"."foreign_amount" > 0 AND "cash_transactions"."ils_amount" >= 0 AND "cash_transactions"."exchange_rate_micro" > 0),
	CONSTRAINT "cash_tx_ils_rate_chk" CHECK("cash_transactions"."currency" <> 'ILS' OR ("cash_transactions"."exchange_rate_micro" = 1000000 AND "cash_transactions"."foreign_amount" = "cash_transactions"."ils_amount"))
);
--> statement-breakpoint
CREATE INDEX `cash_tx_session_idx` ON `cash_transactions` (`session_id`,`payment_method_id`);--> statement-breakpoint
CREATE INDEX `cash_tx_doc_idx` ON `cash_transactions` (`doc_type`,`doc_id`);--> statement-breakpoint
CREATE TABLE `exchange_rates` (
	`currency` text PRIMARY KEY NOT NULL,
	`rate_micro` integer NOT NULL,
	`created_at` integer DEFAULT (CAST(unixepoch('subsec') * 1000 AS INTEGER)) NOT NULL,
	`updated_by` integer,
	FOREIGN KEY (`updated_by`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE TABLE `payment_methods` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`name` text NOT NULL,
	`kind` text NOT NULL,
	`currency` text DEFAULT 'ILS' NOT NULL,
	`active` integer DEFAULT true NOT NULL,
	`sort` integer DEFAULT 0 NOT NULL,
	`created_by` integer,
	`created_at` integer DEFAULT (CAST(unixepoch('subsec') * 1000 AS INTEGER)) NOT NULL,
	FOREIGN KEY (`created_by`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "pm_kind_chk" CHECK("payment_methods"."kind" IN ('cash', 'electronic', 'credit')),
	CONSTRAINT "pm_currency_chk" CHECK("payment_methods"."currency" IN ('ILS', 'USD', 'JOD')),
	CONSTRAINT "pm_credit_ils_chk" CHECK("payment_methods"."kind" <> 'credit' OR "payment_methods"."currency" = 'ILS')
);
--> statement-breakpoint
CREATE UNIQUE INDEX `payment_methods_name_unique` ON `payment_methods` (`name`);--> statement-breakpoint
CREATE TABLE `session_counts` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`session_id` integer NOT NULL,
	`payment_method_id` integer NOT NULL,
	`opening_amount` integer DEFAULT 0 NOT NULL,
	`expected_amount` integer,
	`counted_amount` integer,
	`variance` integer,
	FOREIGN KEY (`session_id`) REFERENCES `cash_sessions`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`payment_method_id`) REFERENCES `payment_methods`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX `session_counts_uq` ON `session_counts` (`session_id`,`payment_method_id`);--> statement-breakpoint
CREATE TABLE `invoice_item_batches` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`invoice_item_id` integer NOT NULL,
	`batch_id` integer NOT NULL,
	`qty_base` integer NOT NULL,
	FOREIGN KEY (`invoice_item_id`) REFERENCES `sales_invoice_items`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`batch_id`) REFERENCES `batches`(`id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "iib_qty_chk" CHECK("invoice_item_batches"."qty_base" > 0)
);
--> statement-breakpoint
CREATE UNIQUE INDEX `iib_uq` ON `invoice_item_batches` (`invoice_item_id`,`batch_id`);--> statement-breakpoint
CREATE TABLE `return_item_batches` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`return_item_id` integer NOT NULL,
	`batch_id` integer NOT NULL,
	`qty_base` integer NOT NULL,
	FOREIGN KEY (`return_item_id`) REFERENCES `sales_return_items`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`batch_id`) REFERENCES `batches`(`id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "rib_qty_chk" CHECK("return_item_batches"."qty_base" > 0)
);
--> statement-breakpoint
CREATE TABLE `sales_invoice_items` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`invoice_id` integer NOT NULL,
	`line_no` integer NOT NULL,
	`product_id` integer NOT NULL,
	`unit_id` integer NOT NULL,
	`factor` integer NOT NULL,
	`qty` integer NOT NULL,
	`base_qty` integer NOT NULL,
	`unit_price` integer DEFAULT 0 NOT NULL,
	`price_overridden` integer DEFAULT false NOT NULL,
	`discount` integer DEFAULT 0 NOT NULL,
	`total` integer DEFAULT 0 NOT NULL,
	`cogs` integer DEFAULT 0 NOT NULL,
	FOREIGN KEY (`invoice_id`) REFERENCES `sales_invoices`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`product_id`) REFERENCES `products`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`unit_id`) REFERENCES `product_units`(`id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "sales_items_qty_chk" CHECK("sales_invoice_items"."qty" > 0 AND "sales_invoice_items"."factor" >= 1 AND "sales_invoice_items"."base_qty" = "sales_invoice_items"."qty" * "sales_invoice_items"."factor"),
	CONSTRAINT "sales_items_total_chk" CHECK("sales_invoice_items"."total" = "sales_invoice_items"."qty" * "sales_invoice_items"."unit_price" - "sales_invoice_items"."discount")
);
--> statement-breakpoint
CREATE UNIQUE INDEX `sales_items_line_uq` ON `sales_invoice_items` (`invoice_id`,`line_no`);--> statement-breakpoint
CREATE TABLE `sales_invoices` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`number` integer,
	`version` integer DEFAULT 1 NOT NULL,
	`replaces_invoice_id` integer,
	`status` text DEFAULT 'draft' NOT NULL,
	`price_tier` text DEFAULT 'retail' NOT NULL,
	`customer_id` integer NOT NULL,
	`session_id` integer,
	`user_id` integer NOT NULL,
	`subtotal` integer DEFAULT 0 NOT NULL,
	`invoice_discount` integer DEFAULT 0 NOT NULL,
	`total` integer DEFAULT 0 NOT NULL,
	`paid` integer DEFAULT 0 NOT NULL,
	`on_account` integer DEFAULT 0 NOT NULL,
	`notes` text,
	`hold_label` text,
	`created_at` integer DEFAULT (CAST(unixepoch('subsec') * 1000 AS INTEGER)) NOT NULL,
	`updated_at` integer,
	`posted_at` integer,
	`voided_at` integer,
	`voided_by` integer,
	FOREIGN KEY (`replaces_invoice_id`) REFERENCES `sales_invoices`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`customer_id`) REFERENCES `customers`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`session_id`) REFERENCES `cash_sessions`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`voided_by`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "sales_invoices_status_chk" CHECK("sales_invoices"."status" IN ('draft', 'held', 'posted', 'voided')),
	CONSTRAINT "sales_invoices_tier_chk" CHECK("sales_invoices"."price_tier" IN ('retail', 'wholesale', 'super_wholesale')),
	CONSTRAINT "sales_invoices_posted_number_chk" CHECK("sales_invoices"."status" NOT IN ('posted','voided') OR "sales_invoices"."number" IS NOT NULL),
	CONSTRAINT "sales_invoices_totals_chk" CHECK("sales_invoices"."total" = "sales_invoices"."subtotal" - "sales_invoices"."invoice_discount" AND "sales_invoices"."on_account" = "sales_invoices"."total" - "sales_invoices"."paid")
);
--> statement-breakpoint
CREATE UNIQUE INDEX `sales_invoices_active_number_uq` ON `sales_invoices` (`number`) WHERE "sales_invoices"."status" <> 'voided' AND "sales_invoices"."number" IS NOT NULL;--> statement-breakpoint
CREATE INDEX `sales_invoices_status_idx` ON `sales_invoices` (`status`);--> statement-breakpoint
CREATE INDEX `sales_invoices_customer_idx` ON `sales_invoices` (`customer_id`,`posted_at`);--> statement-breakpoint
CREATE INDEX `sales_invoices_session_idx` ON `sales_invoices` (`session_id`);--> statement-breakpoint
CREATE TABLE `sales_return_items` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`return_id` integer NOT NULL,
	`invoice_item_id` integer,
	`product_id` integer NOT NULL,
	`unit_id` integer NOT NULL,
	`factor` integer NOT NULL,
	`qty` integer NOT NULL,
	`base_qty` integer NOT NULL,
	`unit_price` integer DEFAULT 0 NOT NULL,
	`total` integer DEFAULT 0 NOT NULL,
	`cogs` integer DEFAULT 0 NOT NULL,
	`to_damaged` integer DEFAULT false NOT NULL,
	FOREIGN KEY (`return_id`) REFERENCES `sales_returns`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`invoice_item_id`) REFERENCES `sales_invoice_items`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`product_id`) REFERENCES `products`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`unit_id`) REFERENCES `product_units`(`id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "sri_qty_chk" CHECK("sales_return_items"."qty" > 0 AND "sales_return_items"."base_qty" = "sales_return_items"."qty" * "sales_return_items"."factor")
);
--> statement-breakpoint
CREATE TABLE `sales_returns` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`number` integer NOT NULL,
	`invoice_id` integer,
	`customer_id` integer NOT NULL,
	`session_id` integer NOT NULL,
	`user_id` integer NOT NULL,
	`refund_type` text NOT NULL,
	`total` integer DEFAULT 0 NOT NULL,
	`notes` text,
	`created_at` integer DEFAULT (CAST(unixepoch('subsec') * 1000 AS INTEGER)) NOT NULL,
	FOREIGN KEY (`invoice_id`) REFERENCES `sales_invoices`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`customer_id`) REFERENCES `customers`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`session_id`) REFERENCES `cash_sessions`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "sales_returns_refund_chk" CHECK("sales_returns"."refund_type" IN ('cash', 'account'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `sales_returns_number_unique` ON `sales_returns` (`number`);--> statement-breakpoint
CREATE TABLE `purchase_invoices` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`number` integer NOT NULL,
	`supplier_id` integer NOT NULL,
	`supplier_invoice_no` text,
	`date` text NOT NULL,
	`status` text DEFAULT 'posted' NOT NULL,
	`subtotal` integer DEFAULT 0 NOT NULL,
	`discount` integer DEFAULT 0 NOT NULL,
	`total` integer DEFAULT 0 NOT NULL,
	`paid` integer DEFAULT 0 NOT NULL,
	`session_id` integer,
	`user_id` integer NOT NULL,
	`notes` text,
	`created_at` integer DEFAULT (CAST(unixepoch('subsec') * 1000 AS INTEGER)) NOT NULL,
	FOREIGN KEY (`supplier_id`) REFERENCES `suppliers`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`session_id`) REFERENCES `cash_sessions`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "purchase_status_chk" CHECK("purchase_invoices"."status" IN ('posted', 'voided')),
	CONSTRAINT "purchase_totals_chk" CHECK("purchase_invoices"."total" = "purchase_invoices"."subtotal" - "purchase_invoices"."discount")
);
--> statement-breakpoint
CREATE UNIQUE INDEX `purchase_invoices_number_unique` ON `purchase_invoices` (`number`);--> statement-breakpoint
CREATE INDEX `purchase_supplier_idx` ON `purchase_invoices` (`supplier_id`,`date`);--> statement-breakpoint
CREATE TABLE `purchase_items` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`purchase_id` integer NOT NULL,
	`product_id` integer NOT NULL,
	`unit_id` integer NOT NULL,
	`factor` integer NOT NULL,
	`qty` integer NOT NULL,
	`base_qty` integer NOT NULL,
	`unit_cost` integer DEFAULT 0 NOT NULL,
	`total` integer DEFAULT 0 NOT NULL,
	`stock_cost` integer DEFAULT 0 NOT NULL,
	`expiry_date` text,
	`batch_id` integer,
	FOREIGN KEY (`purchase_id`) REFERENCES `purchase_invoices`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`product_id`) REFERENCES `products`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`unit_id`) REFERENCES `product_units`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`batch_id`) REFERENCES `batches`(`id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "purchase_items_qty_chk" CHECK("purchase_items"."qty" > 0 AND "purchase_items"."base_qty" = "purchase_items"."qty" * "purchase_items"."factor"),
	CONSTRAINT "purchase_items_total_chk" CHECK("purchase_items"."total" = "purchase_items"."qty" * "purchase_items"."unit_cost")
);
--> statement-breakpoint
CREATE TABLE `purchase_return_items` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`return_id` integer NOT NULL,
	`product_id` integer NOT NULL,
	`unit_id` integer NOT NULL,
	`factor` integer NOT NULL,
	`qty` integer NOT NULL,
	`base_qty` integer NOT NULL,
	`unit_cost` integer DEFAULT 0 NOT NULL,
	`total` integer DEFAULT 0 NOT NULL,
	`stock_value` integer DEFAULT 0 NOT NULL,
	`batch_id` integer,
	FOREIGN KEY (`return_id`) REFERENCES `purchase_returns`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`product_id`) REFERENCES `products`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`unit_id`) REFERENCES `product_units`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`batch_id`) REFERENCES `batches`(`id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "pri_qty_chk" CHECK("purchase_return_items"."qty" > 0 AND "purchase_return_items"."base_qty" = "purchase_return_items"."qty" * "purchase_return_items"."factor")
);
--> statement-breakpoint
CREATE TABLE `purchase_returns` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`number` integer NOT NULL,
	`purchase_id` integer,
	`supplier_id` integer NOT NULL,
	`session_id` integer,
	`user_id` integer NOT NULL,
	`total` integer DEFAULT 0 NOT NULL,
	`stock_value` integer DEFAULT 0 NOT NULL,
	`notes` text,
	`created_at` integer DEFAULT (CAST(unixepoch('subsec') * 1000 AS INTEGER)) NOT NULL,
	FOREIGN KEY (`purchase_id`) REFERENCES `purchase_invoices`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`supplier_id`) REFERENCES `suppliers`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`session_id`) REFERENCES `cash_sessions`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX `purchase_returns_number_unique` ON `purchase_returns` (`number`);--> statement-breakpoint
CREATE TABLE `stock_adjustment_items` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`adjustment_id` integer NOT NULL,
	`product_id` integer NOT NULL,
	`system_base_qty` integer,
	`counted_base_qty` integer,
	`qty_delta` integer NOT NULL,
	`value_delta` integer NOT NULL,
	`batch_id` integer,
	`expiry_date` text,
	FOREIGN KEY (`adjustment_id`) REFERENCES `stock_adjustments`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`product_id`) REFERENCES `products`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`batch_id`) REFERENCES `batches`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE TABLE `stock_adjustments` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`number` integer NOT NULL,
	`type` text NOT NULL,
	`reason` text,
	`user_id` integer NOT NULL,
	`approved_by_user_id` integer,
	`notes` text,
	`created_at` integer DEFAULT (CAST(unixepoch('subsec') * 1000 AS INTEGER)) NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`approved_by_user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "adj_type_chk" CHECK("stock_adjustments"."type" IN ('damage', 'count', 'opening'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `stock_adjustments_number_unique` ON `stock_adjustments` (`number`);--> statement-breakpoint
CREATE TABLE `expense_categories` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`name` text NOT NULL,
	`active` integer DEFAULT true NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `expense_categories_name_unique` ON `expense_categories` (`name`);--> statement-breakpoint
CREATE TABLE `expenses` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`number` integer NOT NULL,
	`category_id` integer NOT NULL,
	`date` text NOT NULL,
	`amount` integer DEFAULT 0 NOT NULL,
	`session_id` integer NOT NULL,
	`user_id` integer NOT NULL,
	`notes` text,
	`created_at` integer DEFAULT (CAST(unixepoch('subsec') * 1000 AS INTEGER)) NOT NULL,
	FOREIGN KEY (`category_id`) REFERENCES `expense_categories`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`session_id`) REFERENCES `cash_sessions`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "expenses_amount_chk" CHECK("expenses"."amount" > 0)
);
--> statement-breakpoint
CREATE UNIQUE INDEX `expenses_number_unique` ON `expenses` (`number`);--> statement-breakpoint
CREATE INDEX `expenses_date_idx` ON `expenses` (`date`);--> statement-breakpoint
CREATE TABLE `vouchers` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`type` text NOT NULL,
	`number` integer NOT NULL,
	`party_type` text,
	`party_id` integer,
	`date` text NOT NULL,
	`amount_ils` integer DEFAULT 0 NOT NULL,
	`status` text DEFAULT 'posted' NOT NULL,
	`session_id` integer NOT NULL,
	`user_id` integer NOT NULL,
	`notes` text,
	`created_at` integer DEFAULT (CAST(unixepoch('subsec') * 1000 AS INTEGER)) NOT NULL,
	FOREIGN KEY (`session_id`) REFERENCES `cash_sessions`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "vouchers_type_chk" CHECK("vouchers"."type" IN ('receipt', 'payment')),
	CONSTRAINT "vouchers_amount_chk" CHECK("vouchers"."amount_ils" > 0)
);
--> statement-breakpoint
CREATE INDEX `vouchers_party_idx` ON `vouchers` (`party_type`,`party_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `vouchers_type_number_uq` ON `vouchers` (`type`,`number`);