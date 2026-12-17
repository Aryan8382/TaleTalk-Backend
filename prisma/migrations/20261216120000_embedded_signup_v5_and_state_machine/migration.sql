-- Additive migration for Meta Embedded Signup v5, Graph API v27.0,
-- WAAC/Messaging Account separation, granular provisioning status, and display-name tracking.
-- Safe rollback: DROP INDEXes below and DROP COLUMN the added nullable/default columns without deleting customer rows.

ALTER TABLE `waba_accounts`
    MODIFY COLUMN `status` VARCHAR(40) NOT NULL DEFAULT 'connected',
    ADD COLUMN `onboarding_status` VARCHAR(40) NOT NULL DEFAULT 'NOT_CONNECTED',
    ADD COLUMN `embedded_signup_version` VARCHAR(10) NOT NULL DEFAULT 'v5',
    ADD COLUMN `provisioning_error` TEXT NULL,
    ADD COLUMN `last_attempt_id` VARCHAR(100) NULL,
    ADD COLUMN `last_verified_at` DATETIME(3) NULL,
    ADD COLUMN `last_token_error_at` DATETIME(3) NULL;

-- Preserve existing connected/disconnected/restricted WABA states cleanly
UPDATE `waba_accounts`
SET `onboarding_status` = CASE
    WHEN LOWER(`status`) = 'connected' THEN 'CONNECTED'
    WHEN LOWER(`status`) = 'disconnected' THEN 'DISCONNECTED'
    WHEN LOWER(`status`) = 'reauth_required' THEN 'REAUTHORIZATION_REQUIRED'
    WHEN LOWER(`status`) = 'payment_required' THEN 'PAYMENT_REQUIRED'
    ELSE 'CONNECTED'
END;

ALTER TABLE `whatsapp_numbers`
    ADD COLUMN `waac_id` VARCHAR(100) NULL,
    ADD COLUMN `display_name_status` VARCHAR(40) NOT NULL DEFAULT 'UNKNOWN',
    ADD COLUMN `requested_display_name` VARCHAR(150) NULL,
    ADD COLUMN `name_rejection_reason` TEXT NULL,
    ADD COLUMN `pin_protected` BOOLEAN NOT NULL DEFAULT false,
    ADD COLUMN `last_verified_at` DATETIME(3) NULL,
    ADD COLUMN `status_updated_at` DATETIME(3) NULL;

CREATE INDEX `waba_accounts_messaging_account_id_idx` ON `waba_accounts`(`messaging_account_id`);
CREATE INDEX `waba_accounts_waac_id_idx` ON `waba_accounts`(`waac_id`);
CREATE INDEX `waba_accounts_onboarding_status_idx` ON `waba_accounts`(`onboarding_status`);
CREATE INDEX `whatsapp_numbers_waac_id_idx` ON `whatsapp_numbers`(`waac_id`);
