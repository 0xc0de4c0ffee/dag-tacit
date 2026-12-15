CREATE TABLE `assets` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`asset_id` text NOT NULL,
	`ticker` text NOT NULL,
	`decimals` integer NOT NULL,
	`kind` text NOT NULL,
	`is_mintable` integer DEFAULT 0,
	`mint_authority` text,
	`cap_amount` text,
	`mint_limit` text,
	`mint_start_height` integer,
	`mint_end_height` integer,
	`minted_count` integer DEFAULT 0,
	`commit_c` text,
	`amount_ct` text,
	`etch_tx_id` integer NOT NULL,
	`image_uri` text,
	FOREIGN KEY (`etch_tx_id`) REFERENCES `txs`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX `assets_asset_id_unique` ON `assets` (`asset_id`);--> statement-breakpoint
CREATE TABLE `blocks` (
	`height` integer PRIMARY KEY NOT NULL,
	`hash` text NOT NULL,
	`time` integer NOT NULL,
	`block` integer NOT NULL,
	`tx` integer DEFAULT 0 NOT NULL,
	`n_tx` integer DEFAULT 0,
	`dag_version` integer,
	`parent_cid` text,
	`dag_cid` text,
	`dag_complete` integer,
	`header_json` text
);
--> statement-breakpoint
CREATE TABLE `carrier_envelopes` (
	`tx_id` integer NOT NULL,
	`vin_index` integer NOT NULL,
	`payload_hex` text NOT NULL,
	`opcode_byte` integer NOT NULL,
	`canonical_frame` integer NOT NULL,
	PRIMARY KEY(`tx_id`, `vin_index`),
	FOREIGN KEY (`tx_id`) REFERENCES `txs`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE TABLE `txs` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`txid` text NOT NULL,
	`height` integer NOT NULL,
	`index` integer NOT NULL,
	`version` integer NOT NULL,
	`locktime` integer NOT NULL,
	`fee` integer,
	`envelope_valid` integer DEFAULT 0,
	`opcode` text,
	`opcode_byte` integer,
	`asset_id` integer,
	`payload_hex` text,
	`chain_status` text DEFAULT 'confirmed',
	`mint_valid` integer,
	`commitment_valid` integer,
	`commitment_error` text,
	`issuer_sig_valid` integer,
	`issuer_sig_error` text,
	`burn_valid` integer,
	`blinding_valid` integer,
	`dag_position` integer,
	`dag_valid` integer,
	`raw_hex` text,
	`wtxid_hex` text,
	`size` integer,
	`weight` integer,
	`merkle_proof_json` text,
	FOREIGN KEY (`height`) REFERENCES `blocks`(`height`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`asset_id`) REFERENCES `assets`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX `txs_txid_idx` ON `txs` (`txid`);--> statement-breakpoint
CREATE INDEX `txs_height_idx` ON `txs` (`height`);--> statement-breakpoint
CREATE INDEX `txs_asset_idx` ON `txs` (`asset_id`);--> statement-breakpoint
CREATE INDEX `txs_opcode_idx` ON `txs` (`opcode`);--> statement-breakpoint
CREATE UNIQUE INDEX `txs_height_dag_position_idx` ON `txs` (`height`,`dag_position`);--> statement-breakpoint
CREATE TABLE `vin_witness_items` (
	`vin_id` integer NOT NULL,
	`item_index` integer NOT NULL,
	`data_hex` text NOT NULL,
	PRIMARY KEY(`vin_id`, `item_index`),
	FOREIGN KEY (`vin_id`) REFERENCES `vins`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE TABLE `vins` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`tx_id` integer NOT NULL,
	`vin_index` integer NOT NULL,
	`txid_prev` text,
	`vout_prev` integer,
	`sequence` integer NOT NULL,
	`value` integer,
	`prevout` text,
	`prevout_address` text,
	`sig` text NOT NULL,
	`witness_complete` integer NOT NULL,
	`source_height` integer,
	`source_generated` integer,
	FOREIGN KEY (`tx_id`) REFERENCES `txs`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `vins_tx_id_idx` ON `vins` (`tx_id`);--> statement-breakpoint
CREATE INDEX `vins_prev_idx` ON `vins` (`txid_prev`,`vout_prev`);--> statement-breakpoint
CREATE TABLE `vouts` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`tx_id` integer NOT NULL,
	`vout_index` integer NOT NULL,
	`pubkey` text,
	`value` integer DEFAULT 0 NOT NULL,
	`address` text,
	`script_type` text,
	`is_tacit` integer DEFAULT 0,
	`asset_id` integer,
	`commitment_c` text,
	`encrypted_amount` text,
	`spent` integer DEFAULT 0,
	`spent_in_tx_id` integer,
	FOREIGN KEY (`tx_id`) REFERENCES `txs`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`asset_id`) REFERENCES `assets`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `vouts_tx_id_idx` ON `vouts` (`tx_id`);--> statement-breakpoint
CREATE INDEX `vouts_addr_idx` ON `vouts` (`address`);--> statement-breakpoint
CREATE INDEX `vouts_asset_idx` ON `vouts` (`asset_id`);--> statement-breakpoint
CREATE INDEX `vouts_spent_idx` ON `vouts` (`spent`);