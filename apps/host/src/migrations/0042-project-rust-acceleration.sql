-- Optional per-project Rust build acceleration mode: inherit host setting, enable, or disable.
ALTER TABLE project ADD COLUMN rust_acceleration TEXT NOT NULL DEFAULT 'inherit'
  CHECK (rust_acceleration IN ('inherit', 'enabled', 'disabled'));
