CREATE TABLE `daily_usage` (
	`owner_day` text PRIMARY KEY NOT NULL,
	`count` integer DEFAULT 0 NOT NULL,
	`token` text
);
