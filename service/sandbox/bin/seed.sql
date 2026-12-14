CREATE ROLE app LOGIN PASSWORD 'app';
CREATE DATABASE shop OWNER app;
\connect shop
CREATE TABLE orders (id serial PRIMARY KEY, customer text NOT NULL, total_cents int NOT NULL, created_at timestamptz NOT NULL DEFAULT now());
INSERT INTO orders (customer, total_cents) SELECT 'customer-' || g, (g * 137) % 10000 FROM generate_series(1, 500) g;
ALTER TABLE orders OWNER TO app;
ALTER SEQUENCE orders_id_seq OWNER TO app;
