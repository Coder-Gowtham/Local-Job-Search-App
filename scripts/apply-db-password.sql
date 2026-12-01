-- Sets the database password to the POSTGRES_PASSWORD the db container was started with (from .env).
-- Only needed when .env no longer matches the database. See "Database password" in README.md.
SET log_min_error_statement = panic; -- keep the password out of the database logs, even if this fails
\getenv new_password POSTGRES_PASSWORD
ALTER ROLE CURRENT_USER PASSWORD :'new_password';
