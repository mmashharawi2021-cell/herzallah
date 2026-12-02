ALTER TABLE `purchase_return_items` ADD `purchase_item_id` integer REFERENCES purchase_items(id);--> statement-breakpoint
CREATE INDEX `pri_purchase_item_idx` ON `purchase_return_items` (`purchase_item_id`);--> statement-breakpoint
-- Backfill: link a legacy return row only when exactly one line of its purchase has the same product, unit and batch.
-- Ambiguous rows stay NULL; getPurchaseDetail spreads them over the matching lines in line order (never double counted).
UPDATE `purchase_return_items` SET `purchase_item_id` = (
  SELECT it.id FROM `purchase_items` it JOIN `purchase_returns` r ON r.id = `purchase_return_items`.return_id
  WHERE it.purchase_id = r.purchase_id AND it.product_id = `purchase_return_items`.product_id
    AND it.unit_id = `purchase_return_items`.unit_id AND it.batch_id IS `purchase_return_items`.batch_id
)
WHERE `purchase_item_id` IS NULL AND (
  SELECT COUNT(*) FROM `purchase_items` it JOIN `purchase_returns` r ON r.id = `purchase_return_items`.return_id
  WHERE r.purchase_id IS NOT NULL AND it.purchase_id = r.purchase_id AND it.product_id = `purchase_return_items`.product_id
    AND it.unit_id = `purchase_return_items`.unit_id AND it.batch_id IS `purchase_return_items`.batch_id
) = 1;
