-- DORÉ Chicken : base Cloudflare D1 (SQLite)
-- npx wrangler d1 execute dore-chicken --remote --file=schema.sql

-- 1. Carte des produits (les prix font foi côté serveur)
CREATE TABLE IF NOT EXISTS products (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  price INTEGER NOT NULL CHECK (price >= 0),
  active INTEGER NOT NULL DEFAULT 1
);

INSERT INTO products (id, name, price) VALUES
  ('seau8','Seau 8 pièces',12000),
  ('burger-piquant','Menu Burger Piquant',4500),
  ('hot5','5 pièces Hot & Crispy',8000),
  ('ailes','Box Ailes Croustillantes',6500),
  ('seau-famille','Seau Famille',18000),
  ('double-cheese','Double Cheese Burger',4000),
  ('burger-classique','Burger Classique',3000),
  ('tenders','Tenders Poulet',3500),
  ('grande-frite','Grande Frite',1500),
  ('frites-ketchup','Frites & Ketchup',1200),
  ('soda','Soda Glacé',800),
  ('sundae','Sundae Chocolat',2000)
ON CONFLICT (id) DO UPDATE SET name = excluded.name, price = excluded.price;

-- 2. Commandes : numéro unique DC-00001, DC-00002… (calculé depuis id)
CREATE TABLE IF NOT EXISTS orders (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  numero TEXT UNIQUE,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  mode TEXT NOT NULL CHECK (mode IN ('sur_place','livraison','emporter')),
  table_no TEXT,
  client_name TEXT NOT NULL,
  phone TEXT,
  address TEXT,
  note TEXT,
  items TEXT NOT NULL,              -- JSON [{id,name,price,qty}]
  subtotal INTEGER NOT NULL,
  delivery INTEGER NOT NULL DEFAULT 0,
  total INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'nouvelle'
    CHECK (status IN ('nouvelle','preparation','prete','terminee','annulee')),
  -- Paiement en ligne SasPay
  pay_method TEXT NOT NULL DEFAULT 'caisse' CHECK (pay_method IN ('caisse','en_ligne')),
  customer_email TEXT,
  payment_status TEXT NOT NULL DEFAULT 'non_paye'
    CHECK (payment_status IN ('non_paye','en_attente','paye','echoue')),
  payment_session_id TEXT UNIQUE,
  payment_tx_id TEXT,
  paid_net INTEGER,
  paid_at TEXT
);
CREATE INDEX IF NOT EXISTS orders_updated ON orders (updated_at);
CREATE INDEX IF NOT EXISTS orders_created ON orders (created_at);

-- 3. Personnel de la page cuisine (mot de passe haché PBKDF2, jamais en clair)
CREATE TABLE IF NOT EXISTS staff (
  email TEXT PRIMARY KEY,
  pw_hash TEXT NOT NULL
);

-- 4. Sessions de connexion de la cuisine (on ne stocke que l'empreinte du jeton)
CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY,
  email TEXT NOT NULL,
  expires_at TEXT NOT NULL
);

-- 5. Anti-abus : tentatives de connexion par adresse IP
CREATE TABLE IF NOT EXISTS login_attempts (
  ip TEXT PRIMARY KEY,
  count INTEGER NOT NULL,
  window_start TEXT NOT NULL
);
