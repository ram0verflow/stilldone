CREATE ROLE app LOGIN PASSWORD 'app';
CREATE DATABASE shop OWNER app;
-- What checks connect as: can read everything, can change nothing. (Checks
-- also run in a READ ONLY transaction, one statement at a time. No role-level
-- read-only setting: it would hide the database's own setting from checks.)
CREATE ROLE stilldone_reader LOGIN PASSWORD 'reader';
GRANT pg_read_all_data TO stilldone_reader;
\connect shop
CREATE TABLE orders (id serial PRIMARY KEY, customer text NOT NULL, total_cents int NOT NULL, created_at timestamptz NOT NULL DEFAULT now());
INSERT INTO orders (customer, total_cents) SELECT 'customer-' || g, (g * 137) % 10000 FROM generate_series(1, 500) g;
ALTER TABLE orders OWNER TO app;
ALTER SEQUENCE orders_id_seq OWNER TO app;
