ALTER TABLE `sales_invoice_items` ADD `qty_milli` integer;--> statement-breakpoint
ALTER TABLE `sales_invoice_items` ADD `display_unit_id` integer REFERENCES product_units(id);--> statement-breakpoint
ALTER TABLE `sales_invoice_items` ADD `display_unit_price` integer;--> statement-breakpoint
ALTER TABLE `sales_return_items` ADD `qty_milli` integer;--> statement-breakpoint
ALTER TABLE `sales_return_items` ADD `display_unit_id` integer REFERENCES product_units(id);