-- Admin & Temporary Password Reset columns for users table
ALTER TABLE users ADD COLUMN is_admin INTEGER DEFAULT 0;
ALTER TABLE users ADD COLUMN plain_password TEXT;
ALTER TABLE users ADD COLUMN plain_password_expires_at INTEGER;
UPDATE users SET is_admin = 1 WHERE id = '743205f7-aff1-44e5-b8a3-9f4e6fef4992';
