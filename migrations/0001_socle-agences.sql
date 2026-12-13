-- J2.0-01A — Socle relationnel de JURGENITA 2.0 : agences, utilisateurs,
-- appartenances, clients, marques.
--
-- Ce fichier est exécuté par node-pg-migrate (scripts/migrations.mjs), dans
-- une transaction : en cas d'erreur, rien n'est appliqué. Les noms de tables
-- ne sont pas préfixés par un schéma : le schéma visé est fixé par l'outil
-- (search_path), ce qui permet aux tests d'utiliser un schéma jetable.
--
-- Choix (détails dans docs/postgresql.md) :
-- - identifiants UUID générés par PostgreSQL (gen_random_uuid, intégré
--   depuis PostgreSQL 13 : aucune extension requise) ;
-- - statuts et rôles en texte contrôlé par CHECK (plus simples à faire
--   évoluer que des types ENUM) ;
-- - suppression RESTRICT partout : aucune suppression en cascade implicite ;
-- - toute table propre à une agence porte agency_id NOT NULL, et le
--   rattachement d'une ligne à son agence ne peut plus changer ensuite ;
-- - une marque ne peut référencer qu'un client de SA propre agence (clé
--   étrangère composite (agency_id, client_id)).

-- Up Migration

DO $$
BEGIN
  IF current_setting('server_version_num')::int < 130000 THEN
    RAISE EXCEPTION 'JURGENITA requiert PostgreSQL 13 ou plus récent (gen_random_uuid intégré).';
  END IF;
END
$$;

-- Les deux fonctions déclencheurs fixent leur propre search_path à
-- pg_catalog : quel que soit le search_path de la session qui modifie une
-- ligne, now() et les opérateurs de comparaison sont ceux de PostgreSQL et
-- ne peuvent pas être remplacés par des objets homonymes d'un autre schéma.
-- Elles n'accèdent à aucune table ; now() est en outre qualifié.

-- Mise à jour automatique de updated_at à chaque modification.
CREATE FUNCTION jurgenita_maj_updated_at() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog
AS $$
BEGIN
  NEW.updated_at := pg_catalog.now();
  RETURN NEW;
END
$$;

-- Le rattachement d'une ligne à son agence est définitif : le changer
-- déplacerait des données d'un client (locataire) vers un autre.
CREATE FUNCTION jurgenita_agence_immuable() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog
AS $$
BEGIN
  IF NEW.agency_id IS DISTINCT FROM OLD.agency_id THEN
    RAISE EXCEPTION 'Le rattachement à une agence ne peut pas être modifié (table %).', TG_TABLE_NAME
      USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  RETURN NEW;
END
$$;

-- AGENCIES : chaque agence est un locataire indépendant.
CREATE TABLE agencies (
  id          uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  name        text        NOT NULL,
  slug        text        NOT NULL,
  status      text        NOT NULL DEFAULT 'active',
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT agencies_name_check   CHECK (length(btrim(name)) BETWEEN 1 AND 200),
  CONSTRAINT agencies_slug_check   CHECK (slug ~ '^[a-z0-9]+(-[a-z0-9]+)*$' AND length(slug) <= 63),
  CONSTRAINT agencies_status_check CHECK (status IN ('active', 'suspended', 'archived')),
  CONSTRAINT agencies_slug_key     UNIQUE (slug)
);

-- USERS : personnes de l'équipe d'une ou plusieurs agences. Table globale
-- (une adresse = un compte), l'accès à une agence passe par
-- agency_memberships. Les accès des clients externes seront modélisés à part.
CREATE TABLE users (
  id             uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  email          text        NOT NULL,
  full_name      text        NOT NULL,
  password_hash  text,
  status         text        NOT NULL DEFAULT 'invited',
  created_at     timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz NOT NULL DEFAULT now(),
  -- L'application doit normaliser l'adresse (minuscules, sans espaces) :
  -- l'unicité est ainsi insensible à la casse sans extension citext.
  CONSTRAINT users_email_check     CHECK (
    email = lower(btrim(email))
    AND length(email) BETWEEN 3 AND 254
    AND email ~ '^[^@[:space:]]+@[^@[:space:]]+\.[^@[:space:]]+$'
  ),
  CONSTRAINT users_full_name_check CHECK (length(btrim(full_name)) BETWEEN 1 AND 200),
  -- Garde-fou contre un mot de passe enregistré en clair : seule une
  -- empreinte au format « $algorithme$… » est acceptée (format exact fixé
  -- avec l'authentification, J2.0-01B).
  CONSTRAINT users_password_hash_check CHECK (
    password_hash IS NULL OR (password_hash ~ '^\$[a-z0-9-]+\$' AND length(password_hash) >= 32)
  ),
  CONSTRAINT users_status_check    CHECK (status IN ('invited', 'active', 'disabled')),
  CONSTRAINT users_email_key       UNIQUE (email)
);

-- AGENCY_MEMBERSHIPS : appartenance d'un collaborateur à une agence, avec
-- son rôle. Réservé aux collaborateurs de l'agence : aucun rôle « client ».
CREATE TABLE agency_memberships (
  id          uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  agency_id   uuid        NOT NULL,
  user_id     uuid        NOT NULL,
  role        text        NOT NULL DEFAULT 'member',
  status      text        NOT NULL DEFAULT 'invited',
  created_at  timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT agency_memberships_agency_fk  FOREIGN KEY (agency_id) REFERENCES agencies (id) ON DELETE RESTRICT,
  CONSTRAINT agency_memberships_user_fk    FOREIGN KEY (user_id)   REFERENCES users (id)    ON DELETE RESTRICT,
  CONSTRAINT agency_memberships_role_check   CHECK (role IN ('owner', 'admin', 'manager', 'member')),
  CONSTRAINT agency_memberships_status_check CHECK (status IN ('invited', 'active', 'suspended', 'revoked')),
  CONSTRAINT agency_memberships_agency_user_key UNIQUE (agency_id, user_id)
);
CREATE INDEX agency_memberships_user_idx ON agency_memberships (user_id);

-- CLIENTS : clients d'une agence.
CREATE TABLE clients (
  id             uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  agency_id      uuid        NOT NULL,
  name           text        NOT NULL,
  slug           text        NOT NULL,
  contact_email  text,
  status         text        NOT NULL DEFAULT 'active',
  created_at     timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT clients_agency_fk FOREIGN KEY (agency_id) REFERENCES agencies (id) ON DELETE RESTRICT,
  CONSTRAINT clients_name_check   CHECK (length(btrim(name)) BETWEEN 1 AND 200),
  CONSTRAINT clients_slug_check   CHECK (slug ~ '^[a-z0-9]+(-[a-z0-9]+)*$' AND length(slug) <= 63),
  CONSTRAINT clients_contact_email_check CHECK (
    contact_email IS NULL OR (
      contact_email = lower(btrim(contact_email))
      AND length(contact_email) BETWEEN 3 AND 254
      AND contact_email ~ '^[^@[:space:]]+@[^@[:space:]]+\.[^@[:space:]]+$'
    )
  ),
  CONSTRAINT clients_status_check CHECK (status IN ('active', 'paused', 'archived')),
  -- Slug unique dans l'agence (deux agences peuvent avoir un client « acme »).
  CONSTRAINT clients_agency_slug_key UNIQUE (agency_id, slug),
  -- Cible de la clé composite des marques : (agence, client) doit exister.
  CONSTRAINT clients_agency_id_key   UNIQUE (agency_id, id)
);
CREATE INDEX clients_agency_name_idx ON clients (agency_id, name);

-- BRANDS : marques d'un client, dans la même agence que ce client.
CREATE TABLE brands (
  id          uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  agency_id   uuid        NOT NULL,
  client_id   uuid        NOT NULL,
  name        text        NOT NULL,
  slug        text        NOT NULL,
  status      text        NOT NULL DEFAULT 'active',
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT brands_agency_fk FOREIGN KEY (agency_id) REFERENCES agencies (id) ON DELETE RESTRICT,
  -- Une marque ne peut être rattachée qu'à un client de sa propre agence.
  CONSTRAINT brands_client_same_agency_fk FOREIGN KEY (agency_id, client_id)
    REFERENCES clients (agency_id, id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT brands_name_check   CHECK (length(btrim(name)) BETWEEN 1 AND 200),
  CONSTRAINT brands_slug_check   CHECK (slug ~ '^[a-z0-9]+(-[a-z0-9]+)*$' AND length(slug) <= 63),
  CONSTRAINT brands_status_check CHECK (status IN ('active', 'paused', 'archived')),
  CONSTRAINT brands_agency_slug_key UNIQUE (agency_id, slug)
);
CREATE INDEX brands_agency_client_idx ON brands (agency_id, client_id);
CREATE INDEX brands_client_idx        ON brands (client_id);
CREATE INDEX brands_agency_name_idx   ON brands (agency_id, name);

CREATE TRIGGER agencies_maj_updated_at BEFORE UPDATE ON agencies
  FOR EACH ROW EXECUTE FUNCTION jurgenita_maj_updated_at();
CREATE TRIGGER users_maj_updated_at BEFORE UPDATE ON users
  FOR EACH ROW EXECUTE FUNCTION jurgenita_maj_updated_at();
CREATE TRIGGER clients_maj_updated_at BEFORE UPDATE ON clients
  FOR EACH ROW EXECUTE FUNCTION jurgenita_maj_updated_at();
CREATE TRIGGER brands_maj_updated_at BEFORE UPDATE ON brands
  FOR EACH ROW EXECUTE FUNCTION jurgenita_maj_updated_at();

CREATE TRIGGER agency_memberships_agence_immuable BEFORE UPDATE ON agency_memberships
  FOR EACH ROW EXECUTE FUNCTION jurgenita_agence_immuable();
CREATE TRIGGER clients_agence_immuable BEFORE UPDATE ON clients
  FOR EACH ROW EXECUTE FUNCTION jurgenita_agence_immuable();
CREATE TRIGGER brands_agence_immuable BEFORE UPDATE ON brands
  FOR EACH ROW EXECUTE FUNCTION jurgenita_agence_immuable();

-- Down Migration

DROP TABLE brands;
DROP TABLE clients;
DROP TABLE agency_memberships;
DROP TABLE users;
DROP TABLE agencies;
DROP FUNCTION jurgenita_agence_immuable();
DROP FUNCTION jurgenita_maj_updated_at();
