-- Rollback script for 20261130150000_add_saas_subscriptions_multi_waba_usage
-- NOTE: Preserves historical wallets, wallet_transactions, and legacy invoices.

SET FOREIGN_KEY_CHECKS = 0;

DROP TABLE IF EXISTS `meta_usage_logs`;
DROP TABLE IF EXISTS `meta_rate_cards`;
DROP TABLE IF EXISTS `webhook_events`;
DROP TABLE IF EXISTS `refunds`;
DROP TABLE IF EXISTS `payment_attempts`;
DROP TABLE IF EXISTS `subscriptions`;
DROP TABLE IF EXISTS `plans`;

ALTER TABLE `invoices`
  DROP FOREIGN KEY `invoices_subscription_id_fkey`,
  DROP FOREIGN KEY `invoices_payment_attempt_id_fkey`,
  DROP INDEX `invoices_subscription_id_idx`,
  DROP COLUMN `subscription_id`,
  DROP COLUMN `payment_attempt_id`,
  DROP COLUMN `invoice_type`,
  DROP COLUMN `currency`,
  DROP COLUMN `gst_rate`,
  DROP COLUMN `cgst`,
  DROP COLUMN `sgst`,
  DROP COLUMN `igst`,
  DROP COLUMN `customer_gstin`,
  DROP COLUMN `billing_name`,
  DROP COLUMN `billing_address`,
  DROP COLUMN `razorpay_payment_id`,
  DROP COLUMN `paid_at`,
  DROP COLUMN `line_items`;

ALTER TABLE `messages`
  DROP COLUMN `sender_origin`,
  DROP COLUMN `meta_pricing_category`,
  DROP COLUMN `meta_pricing_model`,
  DROP COLUMN `meta_pricing_type`,
  DROP COLUMN `is_billable`;

ALTER TABLE `whatsapp_numbers`
  DROP INDEX `whatsapp_numbers_phone_number_id_idx`,
  DROP COLUMN `coexistence_active`,
  DROP COLUMN `throughput_cap_mps`,
  DROP COLUMN `history_sync_status`,
  DROP COLUMN `contacts_sync_status`,
  DROP COLUMN `last_biz_app_sync_at`,
  DROP COLUMN `messaging_limit_tier`;

ALTER TABLE `waba_accounts`
  DROP INDEX `waba_accounts_waba_id_idx`,
  DROP COLUMN `waac_id`,
  DROP COLUMN `messaging_account_id`,
  DROP COLUMN `onboarding_mode`,
  DROP COLUMN `is_coexistence`,
  DROP COLUMN `token_iv`,
  DROP COLUMN `token_tag`,
  DROP COLUMN `token_key_version`,
  DROP COLUMN `webhook_secret_iv`,
  DROP COLUMN `webhook_secret_tag`,
  DROP COLUMN `webhook_secret_key_version`,
  DROP COLUMN `app_webhook_subscribed`,
  DROP COLUMN `subscribed_fields`,
  DROP COLUMN `coexistence_consent_at`,
  DROP COLUMN `connected_by_user_id`,
  DROP COLUMN `meta_verification_status`;

ALTER TABLE `organizations`
  DROP COLUMN `gstin`,
  DROP COLUMN `billing_name`,
  DROP COLUMN `billing_address`,
  DROP COLUMN `billing_state`,
  DROP COLUMN `billing_state_code`;

SET FOREIGN_KEY_CHECKS = 1;
