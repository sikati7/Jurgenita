// J2.0-01A — Tests d'intégration PostgreSQL : migrations, contraintes,
// intégrité agence → client → marque, transactions, masquage.
//
// Ils ne s'exécutent QUE si JURGENITA_TEST_DATABASE_URL désigne une base de
// test dédiée (son nom doit contenir « test »). Jamais DATABASE_URL : une base
// réelle ne peut pas être visée par erreur. Sans cette variable, ils sont
// ignorés (SKIP) avec leur motif : ils ne comptent alors pas comme réussis.
//
// Chaque exécution travaille dans un schéma jetable (j2t_…) supprimé à la
// fin. Données exclusivement fictives.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import util from "node:util";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { lireConfiguration, lireConfigurationMigrations, ouvrirClient, transaction, fermer, ErreurBase } from "../src/db.js";
import {
  executerMigrations, etatMigrations, listerMigrations, empreinteMigration, identifiantCible,
  DOSSIER_MIGRATIONS, TABLE_HISTORIQUE, TABLE_EMPREINTES, VERROU_JURGENITA, ErreurMigration,
} from "../src/migrations.js";

const URL_TEST = (process.env.JURGENITA_TEST_DATABASE_URL ?? "").trim();
let configTest = null; // configuration de l'application (pool, délais courts)
let configMig = null; // configuration des migrations (délais de migration)
let MOT_DE_PASSE = "";
let CIBLE = "";
let motif = "JURGENITA_TEST_DATABASE_URL absente : tests d'intégration PostgreSQL non exécutés";
if (URL_TEST) {
  configTest = lireConfiguration({ DATABASE_URL: URL_TEST, DATABASE_CONNECT_TIMEOUT_MS: "5000" });
  // Garde-fou : refuser franchement (et non ignorer) une base qui n'est pas de test.
  if (!/test/i.test(configTest.base)) {
    throw new Error("JURGENITA_TEST_DATABASE_URL doit désigner une base de TEST dédiée (nom contenant « test »).");
  }
  // Les vérifications de masquage (P9, P11) n'ont de sens qu'avec un mot de
  // passe : sans lui elles seraient vides. Refus franc plutôt qu'un faux succès.
  MOT_DE_PASSE = decodeURIComponent(new URL(URL_TEST).password);
  if (MOT_DE_PASSE.length < 8) {
    throw new Error("JURGENITA_TEST_DATABASE_URL doit contenir un mot de passe (fictif) d'au moins 8 caractères : les tests de masquage en dépendent.");
  }
  configMig = lireConfigurationMigrations({ DATABASE_URL: URL_TEST, DATABASE_CONNECT_TIMEOUT_MS: "5000" });
  CIBLE = identifiantCible(configMig);
  motif = false;
}
const options = { skip: motif };

const SCHEMA = `j2t_${crypto.randomBytes(5).toString("hex")}`;
const journalMigrations = [];
const journal = (niveau, message) => journalMigrations.push(`${niveau}: ${message}`);
let client; // connexion de travail, search_path = schéma jetable

async function sql(texte, valeurs) {
  return client.query(texte, valeurs);
}
// Version du serveur de test (server_version_num), lue dans before().
let VERSION_SERVEUR = 0;

// Attend une violation précise : code SQLSTATE, nom de contrainte et, pour
// une clé étrangère, table qui porte la contrainte (table « enfant »).
async function refuse(texte, valeurs, code, contrainte, table) {
  await sql("SAVEPOINT essai");
  try {
    await sql(texte, valeurs);
    assert.fail(`aurait dû être refusé (${contrainte ?? code}) : ${texte}`);
  } catch (err) {
    if (err instanceof assert.AssertionError) throw err;
    assert.equal(err.code, code, `${texte} → ${err.message}`);
    if (contrainte) assert.equal(err.constraint, contrainte, err.message);
    if (table) assert.equal(err.table, table, err.message);
  } finally {
    await sql("ROLLBACK TO SAVEPOINT essai");
  }
}

// Clés étrangères : deux refus distincts.
// - Côté enfant (INSERT ou UPDATE d'une référence vers une ligne absente, ou
//   vers le client d'une autre agence) : foreign_key_violation, 23503.
// - Côté parent (DELETE, ou changement de clé, d'une ligne encore
//   référencée) : le code dépend de l'action DÉCLARÉE sur la clé.
//   * NO ACTION : 23503 quelle que soit la version.
//   * RESTRICT : restrict_violation, 23001, depuis PostgreSQL 18 ; les
//     versions antérieures signalaient 23503 pour RESTRICT aussi.
//   Le code attendu est donc unique pour un serveur donné ; l'action
//   déclarée de chaque clé est vérifiée dans le catalogue (P7).
const VIOLATION_CLE = "23503";
const codeRestrict = () => (VERSION_SERVEUR >= 180000 ? "23001" : "23503");
// Refus côté parent d'une clé RESTRICT : rien n'est supprimé ni modifié.
async function refuseRestrict(texte, valeurs, contrainte, tableEnfant, tableParent, id) {
  await refuse(texte, valeurs, codeRestrict(), contrainte, tableEnfant);
  assert.equal((await sql(`SELECT count(*)::int AS n FROM ${tableParent} WHERE id = $1`, [id])).rows[0].n, 1, `${tableParent} ${id} intact`);
}

before(async () => {
  if (motif) return;
  client = await ouvrirClient(configTest);
  VERSION_SERVEUR = Number((await client.query("SELECT current_setting('server_version_num') AS v")).rows[0].v);
  assert.ok(VERSION_SERVEUR >= 130000, `version du serveur de test : ${VERSION_SERVEUR}`);
  await client.query(`CREATE SCHEMA "${SCHEMA}"`);
  await client.query(`SET search_path TO "${SCHEMA}"`);
});

after(async () => {
  if (motif) return;
  try {
    await client.query(`DROP SCHEMA IF EXISTS "${SCHEMA}" CASCADE`);
  } finally {
    await client.end();
    await fermer();
  }
});

const migrer = (extra = {}) => executerMigrations({ config: configMig, schema: SCHEMA, journal, ...extra });
const etat = (extra = {}) => etatMigrations({ config: configMig, schema: SCHEMA, ...extra });
const ETAT_VIDE = { inconnues: [], sansEmpreinte: [], modifiees: [], empreintesOrphelines: [] };
const EMPREINTE_0001 = empreinteMigration(fs.readFileSync(path.join(DOSSIER_MIGRATIONS, "0001_socle-agences.sql"), "utf8"));

// Schéma et dossier de migrations jetables pour un test isolé.
async function bacASable(fichiers, fn) {
  const schema = `${SCHEMA}_${crypto.randomBytes(3).toString("hex")}`;
  const dossier = fs.mkdtempSync(path.join(os.tmpdir(), "jurgenita-migrations-"));
  await sql(`CREATE SCHEMA "${schema}"`);
  try {
    for (const [nom, contenu] of Object.entries(fichiers)) fs.writeFileSync(path.join(dossier, nom), contenu);
    return await fn({ schema, dossier });
  } finally {
    await sql(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    fs.rmSync(dossier, { recursive: true, force: true });
  }
}
const SQL_0001 = () => fs.readFileSync(path.join(DOSSIER_MIGRATIONS, "0001_socle-agences.sql"), "utf8");
const tablesDe = async (schema) => (await sql("SELECT tablename FROM pg_tables WHERE schemaname = $1 ORDER BY 1", [schema])).rows.map((r) => r.tablename);

test("P1 — migration initiale : tables, historique, état, idempotence", options, async () => {
  const avant = await etat();
  assert.deepEqual(avant, { historique: false, appliquees: [], enAttente: ["0001_socle-agences"], ...ETAT_VIDE });

  assert.deepEqual(await migrer(), ["0001_socle-agences"]);
  const tables = (await sql("SELECT tablename FROM pg_tables WHERE schemaname = $1 ORDER BY 1", [SCHEMA])).rows.map((r) => r.tablename);
  assert.deepEqual(tables, ["agencies", "agency_memberships", "brands", "clients", TABLE_HISTORIQUE, TABLE_EMPREINTES, "users"].sort());
  // A6 : l'empreinte du fichier appliqué est enregistrée.
  const empreintes = (await sql(`SELECT nom, sha256 FROM ${TABLE_EMPREINTES}`)).rows;
  assert.deepEqual(empreintes, [{ nom: "0001_socle-agences", sha256: EMPREINTE_0001 }]);

  const apres = await etat();
  assert.equal(apres.historique, true);
  assert.deepEqual(apres.appliquees.map((a) => a.nom), ["0001_socle-agences"]);
  // A16 : date d'application en texte, telle qu'enregistrée par PostgreSQL.
  assert.match(apres.appliquees[0].le, /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(\.\d{1,6})?$/);
  assert.deepEqual({ enAttente: apres.enAttente, inconnues: apres.inconnues, sansEmpreinte: apres.sansEmpreinte, modifiees: apres.modifiees, empreintesOrphelines: apres.empreintesOrphelines }, { enAttente: [], ...ETAT_VIDE });

  // Deuxième exécution : rien à faire, historique inchangé.
  assert.deepEqual(await migrer(), []);
  assert.equal((await sql(`SELECT count(*)::int AS n FROM ${TABLE_HISTORIQUE}`)).rows[0].n, 1);
  assert.equal((await sql(`SELECT count(*)::int AS n FROM ${TABLE_EMPREINTES}`)).rows[0].n, 1);
  // Rien n'a été créé hors du schéma jetable.
  const ailleurs = (await sql("SELECT count(*)::int AS n FROM pg_tables WHERE schemaname = 'public' AND tablename IN ('agencies','users','clients','brands','agency_memberships')")).rows[0].n;
  assert.equal(ailleurs, 0);
});

test("P2 — colonnes, UUID générés, valeurs par défaut, updated_at automatique", options, async () => {
  const colonnes = async (t) => (await sql(
    "SELECT column_name, data_type, is_nullable FROM information_schema.columns WHERE table_schema = $1 AND table_name = $2 ORDER BY ordinal_position",
    [SCHEMA, t],
  )).rows.map((r) => `${r.column_name}:${r.data_type}:${r.is_nullable === "YES" ? "null" : "requis"}`);
  const ts = "timestamp with time zone";
  assert.deepEqual(await colonnes("agencies"), ["id:uuid:requis", "name:text:requis", "slug:text:requis", "status:text:requis", `created_at:${ts}:requis`, `updated_at:${ts}:requis`]);
  assert.deepEqual(await colonnes("users"), ["id:uuid:requis", "email:text:requis", "full_name:text:requis", "password_hash:text:null", "status:text:requis", `created_at:${ts}:requis`, `updated_at:${ts}:requis`]);
  assert.deepEqual(await colonnes("agency_memberships"), ["id:uuid:requis", "agency_id:uuid:requis", "user_id:uuid:requis", "role:text:requis", "status:text:requis", `created_at:${ts}:requis`]);
  assert.deepEqual(await colonnes("clients"), ["id:uuid:requis", "agency_id:uuid:requis", "name:text:requis", "slug:text:requis", "contact_email:text:null", "status:text:requis", `created_at:${ts}:requis`, `updated_at:${ts}:requis`]);
  assert.deepEqual(await colonnes("brands"), ["id:uuid:requis", "agency_id:uuid:requis", "client_id:uuid:requis", "name:text:requis", "slug:text:requis", "status:text:requis", `created_at:${ts}:requis`, `updated_at:${ts}:requis`]);

  await sql("BEGIN");
  try {
    const a = (await sql("INSERT INTO agencies (name, slug) VALUES ('Agence Fictive', 'agence-fictive') RETURNING *")).rows[0];
    assert.match(a.id, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    assert.equal(a.status, "active");
    const u = (await sql("INSERT INTO users (email, full_name) VALUES ('ana@exemple.invalid', 'Ana Fictive') RETURNING *")).rows[0];
    assert.equal(u.status, "invited");
    assert.equal(u.password_hash, null);
    const m = (await sql("INSERT INTO agency_memberships (agency_id, user_id) VALUES ($1, $2) RETURNING *", [a.id, u.id])).rows[0];
    assert.deepEqual([m.role, m.status], ["member", "invited"]);
    assert.notEqual(a.id, u.id);

    // updated_at est imposé par le déclencheur (now() est figé pendant la transaction).
    await sql("UPDATE agencies SET updated_at = now() - interval '1 day' WHERE id = $1", [a.id]);
    const vieux = (await sql("SELECT updated_at FROM agencies WHERE id = $1", [a.id])).rows[0].updated_at;
    // Le déclencheur remet updated_at à now() même si on tente de le figer.
    assert.equal(vieux.getTime(), a.created_at.getTime(), "le déclencheur impose now()");
    await sql("UPDATE agencies SET name = 'Agence Fictive 2', updated_at = '2000-01-01' WHERE id = $1", [a.id]);
    const maj = (await sql("SELECT updated_at FROM agencies WHERE id = $1", [a.id])).rows[0].updated_at;
    assert.ok(maj.getTime() > Date.parse("2001-01-01"), "updated_at ne peut pas être antidaté");
  } finally {
    await sql("ROLLBACK");
  }
});

test("P3 — utilisateurs : email unique et normalisé, mot de passe jamais en clair, statuts", options, async () => {
  await sql("BEGIN");
  try {
    await sql("INSERT INTO users (email, full_name) VALUES ('bea@exemple.invalid', 'Béa Fictive')");
    await refuse("INSERT INTO users (email, full_name) VALUES ('bea@exemple.invalid', 'Autre')", [], "23505", "users_email_key");
    // Casse et espaces : refusés (l'application normalise), donc pas de doublon déguisé.
    await refuse("INSERT INTO users (email, full_name) VALUES ('Bea@exemple.invalid', 'Autre')", [], "23514", "users_email_check");
    await refuse("INSERT INTO users (email, full_name) VALUES (' bea2@exemple.invalid', 'Autre')", [], "23514", "users_email_check");
    for (const email of ["sans-arobase", "a@b", "a@@b.invalid", "a b@c.invalid", ""]) {
      await refuse("INSERT INTO users (email, full_name) VALUES ($1, 'X')", [email], "23514", "users_email_check");
    }
    await refuse("INSERT INTO users (email, full_name) VALUES ('c@exemple.invalid', '   ')", [], "23514", "users_full_name_check");
    await refuse("INSERT INTO users (email, full_name, password_hash) VALUES ('d@exemple.invalid', 'D', 'motdepasse-en-clair-fictif-1234567890')", [], "23514", "users_password_hash_check");
    await refuse("INSERT INTO users (email, full_name, password_hash) VALUES ('d@exemple.invalid', 'D', '$scrypt$court')", [], "23514", "users_password_hash_check");
    await sql("INSERT INTO users (email, full_name, password_hash) VALUES ('d@exemple.invalid', 'D', $1)", [`$scrypt$ln=15,r=8,p=1$${"A".repeat(22)}$${"B".repeat(43)}`]);
    await refuse("INSERT INTO users (email, full_name, status) VALUES ('e@exemple.invalid', 'E', 'superadmin')", [], "23514", "users_status_check");
    await refuse("INSERT INTO users (email, full_name) VALUES (NULL, 'E')", [], "23502");
  } finally {
    await sql("ROLLBACK");
  }
});

test("P4 — appartenances : rôles autorisés, unicité agence/utilisateur, clés étrangères", options, async () => {
  await sql("BEGIN");
  try {
    const a = (await sql("INSERT INTO agencies (name, slug) VALUES ('A', 'agence-a') RETURNING id")).rows[0].id;
    const u = (await sql("INSERT INTO users (email, full_name) VALUES ('f@exemple.invalid', 'F') RETURNING id")).rows[0].id;
    for (const role of ["owner", "admin", "manager", "member"]) {
      const v = (await sql("INSERT INTO users (email, full_name) VALUES ($1, 'R') RETURNING id", [`${role}@exemple.invalid`])).rows[0].id;
      await sql("INSERT INTO agency_memberships (agency_id, user_id, role, status) VALUES ($1, $2, $3, 'active')", [a, v, role]);
    }
    for (const role of ["client", "viewer", "OWNER", "superadmin", ""]) {
      await refuse("INSERT INTO agency_memberships (agency_id, user_id, role) VALUES ($1, $2, $3)", [a, u, role], "23514", "agency_memberships_role_check");
    }
    await refuse("INSERT INTO agency_memberships (agency_id, user_id, status) VALUES ($1, $2, 'banni')", [a, u], "23514", "agency_memberships_status_check");
    await sql("INSERT INTO agency_memberships (agency_id, user_id, role) VALUES ($1, $2, 'admin')", [a, u]);
    await refuse("INSERT INTO agency_memberships (agency_id, user_id, role) VALUES ($1, $2, 'member')", [a, u], "23505", "agency_memberships_agency_user_key");
    const inconnu = crypto.randomUUID();
    await refuse("INSERT INTO agency_memberships (agency_id, user_id) VALUES ($1, $2)", [inconnu, u], VIOLATION_CLE, "agency_memberships_agency_fk", "agency_memberships");
    await refuse("INSERT INTO agency_memberships (agency_id, user_id) VALUES ($1, $2)", [a, inconnu], VIOLATION_CLE, "agency_memberships_user_fk", "agency_memberships");
    // Un même utilisateur peut appartenir à une autre agence.
    const b = (await sql("INSERT INTO agencies (name, slug) VALUES ('B', 'agence-b') RETURNING id")).rows[0].id;
    await sql("INSERT INTO agency_memberships (agency_id, user_id, role) VALUES ($1, $2, 'member')", [b, u]);
    // Suppression d'un utilisateur ou d'une agence référencés : refusée (pas de cascade).
    await refuseRestrict("DELETE FROM users WHERE id = $1", [u], "agency_memberships_user_fk", "agency_memberships", "users", u);
    await refuseRestrict("DELETE FROM agencies WHERE id = $1", [a], "agency_memberships_agency_fk", "agency_memberships", "agencies", a);
    // Une appartenance ne change jamais d'agence.
    await refuse("UPDATE agency_memberships SET agency_id = $1 WHERE agency_id = $2 AND user_id = $3", [b, a, u], "23000");
  } finally {
    await sql("ROLLBACK");
  }
});

test("P5 — agences, clients, marques : slugs uniques dans leur agence, formats contrôlés", options, async () => {
  await sql("BEGIN");
  try {
    const a = (await sql("INSERT INTO agencies (name, slug) VALUES ('A', 'alpha') RETURNING id")).rows[0].id;
    const b = (await sql("INSERT INTO agencies (name, slug) VALUES ('B', 'beta') RETURNING id")).rows[0].id;
    await refuse("INSERT INTO agencies (name, slug) VALUES ('A bis', 'alpha')", [], "23505", "agencies_slug_key");
    for (const slug of ["Alpha", "a b", "-a", "a-", "a--b", "é", "", "a".repeat(64)]) {
      await refuse("INSERT INTO agencies (name, slug) VALUES ('X', $1)", [slug], "23514", "agencies_slug_check");
    }
    await refuse("INSERT INTO agencies (name, slug, status) VALUES ('X', 'gamma', 'supprimee')", [], "23514", "agencies_status_check");

    const ca = (await sql("INSERT INTO clients (agency_id, name, slug, contact_email) VALUES ($1, 'Client', 'acme', 'contact@acme.invalid') RETURNING id", [a])).rows[0].id;
    // Même slug dans une AUTRE agence : autorisé.
    await sql("INSERT INTO clients (agency_id, name, slug) VALUES ($1, 'Client', 'acme')", [b]);
    await refuse("INSERT INTO clients (agency_id, name, slug) VALUES ($1, 'Doublon', 'acme')", [a], "23505", "clients_agency_slug_key");
    await refuse("INSERT INTO clients (agency_id, name, slug, contact_email) VALUES ($1, 'C', 'c2', 'Contact@Acme.invalid')", [a], "23514", "clients_contact_email_check");
    await refuse("INSERT INTO clients (agency_id, name, slug, status) VALUES ($1, 'C', 'c3', 'perdu')", [a], "23514", "clients_status_check");
    await refuse("INSERT INTO clients (agency_id, name, slug) VALUES ($1, 'C', 'c4')", [crypto.randomUUID()], VIOLATION_CLE, "clients_agency_fk", "clients");

    await sql("INSERT INTO brands (agency_id, client_id, name, slug) VALUES ($1, $2, 'Marque', 'resto-fictif')", [a, ca]);
    await refuse("INSERT INTO brands (agency_id, client_id, name, slug) VALUES ($1, $2, 'Doublon', 'resto-fictif')", [a, ca], "23505", "brands_agency_slug_key");
    await refuse("INSERT INTO brands (agency_id, client_id, name, slug, status) VALUES ($1, $2, 'M', 'm2', 'x')", [a, ca], "23514", "brands_status_check");
    await refuse("INSERT INTO brands (agency_id, client_id, name, slug) VALUES ($1, NULL, 'M', 'm3')", [a], "23502");
  } finally {
    await sql("ROLLBACK");
  }
});

test("P6 — intégrité agence → client → marque : aucune marque rattachée au client d'une autre agence", options, async () => {
  await sql("BEGIN");
  try {
    const a = (await sql("INSERT INTO agencies (name, slug) VALUES ('A', 'agence-a') RETURNING id")).rows[0].id;
    const b = (await sql("INSERT INTO agencies (name, slug) VALUES ('B', 'agence-b') RETURNING id")).rows[0].id;
    const clientA = (await sql("INSERT INTO clients (agency_id, name, slug) VALUES ($1, 'Client A', 'client-a') RETURNING id", [a])).rows[0].id;
    const clientB = (await sql("INSERT INTO clients (agency_id, name, slug) VALUES ($1, 'Client B', 'client-b') RETURNING id", [b])).rows[0].id;

    // Marque déclarée dans l'agence A mais rattachée au client de B : refusée.
    await refuse("INSERT INTO brands (agency_id, client_id, name, slug) VALUES ($1, $2, 'Intruse', 'intruse')", [a, clientB], VIOLATION_CLE, "brands_client_same_agency_fk", "brands");
    // Client inexistant : refusé aussi.
    await refuse("INSERT INTO brands (agency_id, client_id, name, slug) VALUES ($1, $2, 'M', 'm')", [a, crypto.randomUUID()], VIOLATION_CLE, "brands_client_same_agency_fk", "brands");

    const marque = (await sql("INSERT INTO brands (agency_id, client_id, name, slug) VALUES ($1, $2, 'Marque A', 'marque-a') RETURNING id", [a, clientA])).rows[0].id;
    // Déplacer la marque vers le client de B, ou vers l'agence B : refusé.
    await refuse("UPDATE brands SET client_id = $1 WHERE id = $2", [clientB, marque], VIOLATION_CLE, "brands_client_same_agency_fk", "brands");
    await refuse("UPDATE brands SET agency_id = $1, client_id = $2 WHERE id = $3", [b, clientB, marque], "23000");
    // Déplacer le client (et donc ses marques) vers une autre agence : refusé.
    await refuse("UPDATE clients SET agency_id = $1 WHERE id = $2", [b, clientA], "23000");
    // Changer l'identifiant d'un client qui a des marques : refusé.
    // (clé composite ON UPDATE RESTRICT)
    await refuseRestrict("UPDATE clients SET id = $1 WHERE id = $2", [crypto.randomUUID(), clientA], "brands_client_same_agency_fk", "brands", "clients", clientA);
    // Supprimer un client qui a des marques, ou une agence qui a des clients : refusé (ON DELETE RESTRICT).
    await refuseRestrict("DELETE FROM clients WHERE id = $1", [clientA], "brands_client_same_agency_fk", "brands", "clients", clientA);
    await refuseRestrict("DELETE FROM agencies WHERE id = $1", [b], "clients_agency_fk", "clients", "agencies", b);
    // Témoin NO ACTION : changer l'identifiant d'une agence qui a des clients
    // (clients_agency_fk sans ON UPDATE, donc NO ACTION) reste 23503, y
    // compris sous PostgreSQL 18 : les deux codes ne sont pas confondus.
    await refuse("UPDATE agencies SET id = $1 WHERE id = $2", [crypto.randomUUID(), b], VIOLATION_CLE, "clients_agency_fk", "clients");

    // Dans la même agence, rattacher la marque à un autre client est permis.
    const clientA2 = (await sql("INSERT INTO clients (agency_id, name, slug) VALUES ($1, 'Client A2', 'client-a2') RETURNING id", [a])).rows[0].id;
    await sql("UPDATE brands SET client_id = $1 WHERE id = $2", [clientA2, marque]);
    // Lecture d'une agence : seules ses marques et ses clients remontent.
    const vues = (await sql("SELECT b.slug, c.slug AS client FROM brands b JOIN clients c ON c.agency_id = b.agency_id AND c.id = b.client_id WHERE b.agency_id = $1", [b])).rows;
    assert.deepEqual(vues, []);
  } finally {
    await sql("ROLLBACK");
  }
});

test("P7 — index sur les clés étrangères et les colonnes de recherche", options, async () => {
  const index = (await sql("SELECT tablename, indexname, indexdef FROM pg_indexes WHERE schemaname = $1", [SCHEMA])).rows;
  // Colonnes exactes d'un index, entre les parenthèses de sa définition.
  const colonnesIndex = (i) => /\((.*)\)\s*$/.exec(i.indexdef)?.[1] ?? "";
  const attendus = {
    agencies_slug_key: ["agencies", "slug"],
    users_email_key: ["users", "email"],
    agency_memberships_agency_user_key: ["agency_memberships", "agency_id, user_id"],
    agency_memberships_user_idx: ["agency_memberships", "user_id"],
    clients_agency_slug_key: ["clients", "agency_id, slug"],
    clients_agency_id_key: ["clients", "agency_id, id"],
    clients_agency_name_idx: ["clients", "agency_id, name"],
    brands_agency_slug_key: ["brands", "agency_id, slug"],
    brands_agency_client_idx: ["brands", "agency_id, client_id"],
    brands_client_idx: ["brands", "client_id"],
    brands_agency_name_idx: ["brands", "agency_id, name"],
  };
  for (const [nom, [table, colonnes]] of Object.entries(attendus)) {
    const i = index.find((x) => x.indexname === nom);
    assert.ok(i, `index ${nom} absent`);
    assert.equal(i.tablename, table, `${nom} porte sur ${table}`);
    assert.equal(colonnesIndex(i), colonnes, nom);
  }
  // Toute clé étrangère est couverte par un index commençant par ses colonnes.
  const fks = (await sql(`
    SELECT c.conname, (SELECT relname::text FROM pg_class WHERE oid = c.conrelid) AS t,
      (SELECT array_agg(a.attname::text ORDER BY k.ord) FROM unnest(c.conkey) WITH ORDINALITY k(n, ord) JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = k.n) AS cols
    FROM pg_constraint c JOIN pg_namespace n ON n.oid = c.connamespace
    WHERE c.contype = 'f' AND n.nspname = $1`, [SCHEMA])).rows;
  assert.equal(fks.length, 5);
  for (const fk of fks) {
    // L'index doit être sur la MÊME table et commencer par les colonnes de la clé.
    const couvrants = index.filter((i) => i.tablename === fk.t && `${colonnesIndex(i)}, `.startsWith(`${fk.cols.join(", ")}, `));
    assert.ok(couvrants.length > 0, `${fk.conname} (${fk.t}) sans index commençant par (${fk.cols.join(", ")})`);
  }
  // Témoin : l'index (client_id) de brands ne couvre pas une clé de clients.
  assert.ok(!index.some((i) => i.tablename === "clients" && colonnesIndex(i).startsWith("client_id")));
  // Actions déclarées, exactes : tout est RESTRICT à la suppression ; seule
  // la clé composite des marques est RESTRICT au changement de clé, les
  // autres sont NO ACTION (codes de refus attendus : voir codeRestrict).
  const actions = (await sql(`
    SELECT c.conname, c.confdeltype::text AS sup, c.confupdtype::text AS maj FROM pg_constraint c JOIN pg_namespace n ON n.oid = c.connamespace
    WHERE c.contype = 'f' AND n.nspname = $1 ORDER BY 1`, [SCHEMA])).rows;
  assert.deepEqual(actions, [
    { conname: "agency_memberships_agency_fk", sup: "r", maj: "a" },
    { conname: "agency_memberships_user_fk", sup: "r", maj: "a" },
    { conname: "brands_agency_fk", sup: "r", maj: "a" },
    { conname: "brands_client_same_agency_fk", sup: "r", maj: "r" },
    { conname: "clients_agency_fk", sup: "r", maj: "a" },
  ]);
  // Aucune suppression en cascade.
  const cascades = (await sql("SELECT conname FROM pg_constraint c JOIN pg_namespace n ON n.oid = c.connamespace WHERE n.nspname = $1 AND c.contype = 'f' AND (c.confdeltype = 'c' OR c.confupdtype = 'c')", [SCHEMA])).rows;
  assert.deepEqual(cascades, []);
});

test("P8 — transaction() : validation, annulation sur erreur, erreur masquée", options, async () => {
  const sauvegarde = process.env.DATABASE_URL;
  process.env.DATABASE_URL = URL_TEST;
  await fermer();
  try {
    const id = await transaction(async (c) => {
      await c.query(`SET LOCAL search_path TO "${SCHEMA}"`);
      return (await c.query("INSERT INTO agencies (name, slug) VALUES ('Validée', 'validee') RETURNING id")).rows[0].id;
    });
    assert.equal((await sql("SELECT slug FROM agencies WHERE id = $1", [id])).rows[0].slug, "validee");

    await assert.rejects(transaction(async (c) => {
      await c.query(`SET LOCAL search_path TO "${SCHEMA}"`);
      await c.query("INSERT INTO agencies (name, slug) VALUES ('Annulée', 'annulee')");
      await c.query("INSERT INTO agencies (name, slug) VALUES ('Doublon', 'validee')");
    }), (err) => err instanceof ErreurBase && err.code === "23505" && err.constraint === "agencies_slug_key");
    assert.equal((await sql("SELECT count(*)::int AS n FROM agencies WHERE slug = 'annulee'")).rows[0].n, 0, "ROLLBACK effectif");

    // Une erreur de l'application est transmise telle quelle (même objet).
    const applicative = new TypeError("erreur applicative fictive");
    await assert.rejects(transaction(async () => { throw applicative; }), (err) => err === applicative);
    await sql("DELETE FROM agencies WHERE id = $1", [id]);
  } finally {
    if (sauvegarde === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = sauvegarde;
    await fermer();
  }
});

test("P9 — une migration en échec n'applique rien (transaction unique) et son erreur est masquée", options, async () => {
  const schema2 = `${SCHEMA}_x`;
  const dossier = fs.mkdtempSync(path.join(os.tmpdir(), "jurgenita-migrations-"));
  await sql(`CREATE SCHEMA "${schema2}"`);
  try {
    for (const n of listerMigrations()) fs.copyFileSync(path.join(DOSSIER_MIGRATIONS, `${n}.sql`), path.join(dossier, `${n}.sql`));
    fs.writeFileSync(path.join(dossier, "0002_en-echec.sql"), "-- Up Migration\nCREATE TABLE temoin (id int);\nSELECT 1/0;\n-- Down Migration\nDROP TABLE temoin;\n");
    await assert.rejects(
      executerMigrations({ config: configMig, schema: schema2, dossier, journal }),
      (err) => err instanceof ErreurMigration && err.code === "22012" && !util.inspect(err).includes(MOT_DE_PASSE),
    );
    // Ni 0001 ni 0002 : tout a été annulé, historique compris (vide).
    const tables = (await sql("SELECT tablename FROM pg_tables WHERE schemaname = $1 ORDER BY 1", [schema2])).rows.map((r) => r.tablename);
    assert.ok(!tables.includes("agencies") && !tables.includes("temoin"), tables.join(","));
    const e = await etatMigrations({ config: configMig, schema: schema2, dossier });
    assert.deepEqual(e.appliquees, []);
    assert.deepEqual(e.enAttente, ["0001_socle-agences", "0002_en-echec"]);
    // Les empreintes sont annulées avec le reste (même transaction).
    if (tables.includes(TABLE_EMPREINTES)) assert.equal((await sql(`SELECT count(*)::int AS n FROM "${schema2}"."${TABLE_EMPREINTES}"`)).rows[0].n, 0);
  } finally {
    await sql(`DROP SCHEMA IF EXISTS "${schema2}" CASCADE`);
    fs.rmSync(dossier, { recursive: true, force: true });
  }
});

test("P10 — retour arrière (down) puis réapplication : schéma supprimé proprement et recréé", options, async () => {
  assert.deepEqual(await migrer({ direction: "down", cible: CIBLE }), ["0001_socle-agences"]);
  const restantes = await tablesDe(SCHEMA);
  assert.deepEqual(restantes, [TABLE_HISTORIQUE, TABLE_EMPREINTES].sort(), "seules les tables d'historique et d'empreintes restent");
  assert.equal((await sql(`SELECT count(*)::int AS n FROM ${TABLE_EMPREINTES}`)).rows[0].n, 0, "empreinte retirée avec la migration");
  const fonctions = (await sql("SELECT proname FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname = $1", [SCHEMA])).rows;
  assert.deepEqual(fonctions, []);
  const e = await etat();
  assert.deepEqual([e.appliquees, e.enAttente], [[], ["0001_socle-agences"]]);
  assert.deepEqual(await migrer({ direction: "down", cible: CIBLE }), [], "rien d'autre à annuler");

  assert.deepEqual(await migrer(), ["0001_socle-agences"]);
  assert.equal((await sql("SELECT count(*)::int AS n FROM pg_tables WHERE schemaname = $1", [SCHEMA])).rows[0].n, 7);
  assert.deepEqual((await sql(`SELECT sha256 FROM ${TABLE_EMPREINTES}`)).rows, [{ sha256: EMPREINTE_0001 }]);
});

test("P11 — journaux et erreurs de connexion : aucun identifiant en clair", options, async () => {
  assert.ok(MOT_DE_PASSE.length >= 8, "mot de passe de test non vide : la vérification ci-dessous n'est pas vide de sens");
  for (const ligne of journalMigrations) {
    assert.ok(!ligne.includes(MOT_DE_PASSE), ligne);
    assert.ok(!ligne.includes(URL_TEST), ligne);
  }
  assert.ok(journalMigrations.some((l) => l.includes("0001_socle-agences")), "le journal des migrations a bien été reçu");
  // Mauvais mot de passe (fictif) sur la vraie base de test : erreur 28P01 masquée.
  const faux = "MauvaisMotDePasse-Fictif-77";
  assert.notEqual(faux, MOT_DE_PASSE);
  const u = new URL(URL_TEST);
  u.password = faux;
  const mauvaise = lireConfiguration({ DATABASE_URL: u.toString() });
  await assert.rejects(ouvrirClient(mauvaise), (err) => {
    assert.ok(err instanceof ErreurBase);
    assert.ok(["28P01", "28000"].includes(err.code), `${err.code} ${err.message}`);
    assert.ok(!util.inspect(err).includes(faux));
    return true;
  });
});

test("P12 — A1 : une erreur absorbée dans transaction() n'est jamais annoncée comme un succès", options, async () => {
  const sauvegarde = process.env.DATABASE_URL;
  process.env.DATABASE_URL = URL_TEST;
  await fermer();
  try {
    // L'application intercepte l'erreur SQL et continue : PostgreSQL a annulé
    // la transaction, COMMIT répond ROLLBACK. transaction() doit échouer.
    await assert.rejects(transaction(async (c) => {
      await c.query(`SET LOCAL search_path TO "${SCHEMA}"`);
      await c.query("INSERT INTO agencies (name, slug) VALUES ('Absorbée', 'absorbee')");
      try {
        await c.query("SELECT 1/0");
      } catch {
        // erreur volontairement absorbée
      }
      return "succès annoncé à tort";
    }), (err) => {
      assert.ok(err instanceof ErreurBase, err?.message);
      assert.equal(err.code, "25P02");
      assert.match(err.message, /Rien n'a été enregistré/);
      assert.ok(!util.inspect(err).includes(MOT_DE_PASSE));
      return true;
    });
    assert.equal((await sql("SELECT count(*)::int AS n FROM agencies WHERE slug = 'absorbee'")).rows[0].n, 0, "rien n'a été écrit");

    // Témoin : une erreur correctement isolée par un point de sauvegarde est
    // permise, et la transaction est bien validée.
    const id = await transaction(async (c) => {
      await c.query(`SET LOCAL search_path TO "${SCHEMA}"`);
      const r = (await c.query("INSERT INTO agencies (name, slug) VALUES ('Isolée', 'isolee') RETURNING id")).rows[0].id;
      await c.query("SAVEPOINT p");
      await c.query("SELECT 1/0").catch(() => c.query("ROLLBACK TO SAVEPOINT p"));
      return r;
    });
    assert.equal((await sql("SELECT slug FROM agencies WHERE id = $1", [id])).rows[0].slug, "isolee");
    await sql("DELETE FROM agencies WHERE id = $1", [id]);
  } finally {
    if (sauvegarde === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = sauvegarde;
    await fermer();
  }
});

test("P13 — A5 : migration longue non coupée par le délai de l'application ; attente de verrou bornée", options, async () => {
  // Délai court pour l'application (1 s), aucun délai de requête pour les migrations (défaut 0).
  const envCourt = { DATABASE_URL: URL_TEST, DATABASE_CONNECT_TIMEOUT_MS: "5000", DATABASE_STATEMENT_TIMEOUT_MS: "1000" };
  const longue = { "0001_longue.sql": "-- Up Migration\nSELECT pg_sleep(2);\nCREATE TABLE temoin_long (id int);\n-- Down Migration\nDROP TABLE temoin_long;\n" };
  await bacASable(longue, async ({ schema, dossier }) => {
    const cm = lireConfigurationMigrations(envCourt);
    const reglages = (await ouvrirClient(cm).then(async (c) => {
      try {
        return (await c.query("SELECT current_setting('statement_timeout') AS st, current_setting('lock_timeout') AS lt, current_setting('application_name') AS app")).rows[0];
      } finally {
        await c.end();
      }
    }));
    assert.deepEqual(reglages, { st: "0", lt: "10s", app: "jurgenita-migrations" });
    assert.deepEqual(await executerMigrations({ config: cm, schema, dossier, journal }), ["0001_longue"]);
    assert.ok((await tablesDe(schema)).includes("temoin_long"));
  });
  // Témoin positif : avec le délai de l'APPLICATION, la même requête est coupée.
  const ca = lireConfiguration(envCourt);
  const c = await ouvrirClient(ca);
  try {
    await assert.rejects(c.query("SELECT pg_sleep(2)"), (err) => err.code === "57014" || /timeout/i.test(err.message));
  } finally {
    await c.end().catch(() => {});
  }
  // Un délai de migration explicite est, lui, appliqué.
  await bacASable(longue, async ({ schema, dossier }) => {
    const cm = lireConfigurationMigrations({ ...envCourt, DATABASE_MIGRATION_STATEMENT_TIMEOUT_MS: "500" });
    await assert.rejects(executerMigrations({ config: cm, schema, dossier, journal }), (err) => err instanceof ErreurMigration && err.code === "57014");
    assert.ok(!(await tablesDe(schema)).includes("temoin_long"));
  });

  // Verrou : une table utilisée par une autre session bloque l'ALTER ; la
  // migration abandonne après DATABASE_MIGRATION_LOCK_TIMEOUT_MS au lieu
  // d'attendre (et de bloquer derrière elle tout le trafic de la table).
  const alter = { "0001_alter.sql": "-- Up Migration\nALTER TABLE occupee ADD COLUMN x int;\n-- Down Migration\nALTER TABLE occupee DROP COLUMN x;\n" };
  await bacASable(alter, async ({ schema, dossier }) => {
    await sql(`CREATE TABLE "${schema}".occupee (id int)`);
    const autre = await ouvrirClient(configTest);
    try {
      await autre.query("BEGIN");
      await autre.query(`LOCK TABLE "${schema}".occupee IN ACCESS SHARE MODE`);
      const cm = lireConfigurationMigrations({ ...envCourt, DATABASE_MIGRATION_LOCK_TIMEOUT_MS: "500" });
      const debut = Date.now();
      await assert.rejects(executerMigrations({ config: cm, schema, dossier, journal }), (err) => err instanceof ErreurMigration && err.code === "55P03");
      const duree = Date.now() - debut;
      assert.ok(duree < 8000, `abandon rapide attendu (${duree} ms)`);
      const e = await etatMigrations({ config: cm, schema, dossier });
      assert.deepEqual(e.appliquees, [], "rien n'est appliqué");
      const colonnes = (await sql("SELECT column_name FROM information_schema.columns WHERE table_schema = $1 AND table_name = 'occupee'", [schema])).rows.map((r) => r.column_name);
      assert.deepEqual(colonnes, ["id"]);
    } finally {
      await autre.query("ROLLBACK").catch(() => {});
      await autre.end();
    }
    // Verrou libéré : la même migration passe.
    assert.deepEqual(await executerMigrations({ config: configMig, schema, dossier, journal }), ["0001_alter"]);
  });
});

test("P14 — A6 : une migration appliquée dont le contenu a changé est refusée (montée, descente, état)", options, async () => {
  await bacASable({ "0001_socle-agences.sql": SQL_0001() }, async ({ schema, dossier }) => {
    const opts = { config: configMig, schema, dossier, journal };
    assert.deepEqual(await executerMigrations(opts), ["0001_socle-agences"]);
    assert.deepEqual((await sql(`SELECT nom, sha256 FROM "${schema}"."${TABLE_EMPREINTES}"`)).rows, [{ nom: "0001_socle-agences", sha256: EMPREINTE_0001 }]);

    // Fins de ligne Windows : même empreinte, aucun refus.
    fs.writeFileSync(path.join(dossier, "0001_socle-agences.sql"), SQL_0001().replace(/\n/g, "\r\n"));
    assert.deepEqual((await etatMigrations(opts)).modifiees, []);
    assert.deepEqual(await executerMigrations(opts), []);

    // Contenu modifié après application + une nouvelle migration en attente.
    fs.writeFileSync(path.join(dossier, "0001_socle-agences.sql"), SQL_0001().replace("-- Up Migration", "-- Up Migration\n-- modification fictive"));
    fs.writeFileSync(path.join(dossier, "0002_suite.sql"), "-- Up Migration\nCREATE TABLE suite (id int);\n-- Down Migration\nDROP TABLE suite;\n");
    const e = await etatMigrations(opts);
    assert.deepEqual(e.modifiees, ["0001_socle-agences"]);
    assert.deepEqual(e.enAttente, ["0002_suite"]);
    const refusEmpreinte = (err) => err instanceof ErreurMigration && err.code === "EMPREINTE" && /0001_socle-agences/.test(err.message) && /rien n'a été exécuté/i.test(err.message);
    await assert.rejects(executerMigrations(opts), refusEmpreinte);
    await assert.rejects(executerMigrations({ ...opts, direction: "down", cible: CIBLE, supprimerDonnees: true }), refusEmpreinte);
    const tables = await tablesDe(schema);
    assert.ok(tables.includes("agencies") && !tables.includes("suite"), "ni montée ni descente");

    // Contenu rétabli : de nouveau accepté.
    fs.writeFileSync(path.join(dossier, "0001_socle-agences.sql"), SQL_0001());
    assert.deepEqual(await executerMigrations(opts), ["0002_suite"]);

    // Empreinte effacée en base : refus (on ne sait plus ce qui a été appliqué).
    await sql(`DELETE FROM "${schema}"."${TABLE_EMPREINTES}" WHERE nom = '0001_socle-agences'`);
    assert.deepEqual((await etatMigrations(opts)).sansEmpreinte, ["0001_socle-agences"]);
    await assert.rejects(executerMigrations(opts), (err) => err.code === "EMPREINTE");
    await sql(`INSERT INTO "${schema}"."${TABLE_EMPREINTES}" (nom, sha256) VALUES ('0001_socle-agences', $1)`, [EMPREINTE_0001]);

    // Fichier appliqué supprimé du disque : refus.
    fs.renameSync(path.join(dossier, "0002_suite.sql"), path.join(os.tmpdir(), `jurgenita-suite-${schema}.sql`));
    try {
      assert.deepEqual((await etatMigrations(opts)).inconnues, ["0002_suite"]);
      await assert.rejects(executerMigrations(opts), (err) => err.code === "EMPREINTE" && /absente\(s\) du disque/.test(err.message));
    } finally {
      fs.renameSync(path.join(os.tmpdir(), `jurgenita-suite-${schema}.sql`), path.join(dossier, "0002_suite.sql"));
    }

    // Empreinte orpheline : refus.
    await sql(`INSERT INTO "${schema}"."${TABLE_EMPREINTES}" (nom, sha256) VALUES ('0009_fantome', $1)`, ["0".repeat(64)]);
    assert.deepEqual((await etatMigrations(opts)).empreintesOrphelines, ["0009_fantome"]);
    await assert.rejects(executerMigrations(opts), (err) => err.code === "EMPREINTE");
    // La table d'empreintes refuse une valeur qui n'est pas un SHA-256.
    await sql("BEGIN");
    try {
      await refuse(`INSERT INTO "${schema}"."${TABLE_EMPREINTES}" (nom, sha256) VALUES ('x', 'pas-un-hash')`, [], "23514");
    } finally {
      await sql("ROLLBACK");
    }
  });
});

test("P15 — A7 : retour arrière refusé sur mauvaise cible et sur données présentes ; accepté avec confirmations explicites", options, async () => {
  const id = (await sql("INSERT INTO agencies (name, slug) VALUES ('Données fictives', 'donnees-fictives') RETURNING id")).rows[0].id;
  assert.ok(id);
  for (const cible of [undefined, "autre.invalid:5432/jurgenita_test", CIBLE.replace(/\/.*$/, "/autre_base_test")]) {
    await assert.rejects(migrer({ direction: "down", cible, supprimerDonnees: true }), (err) => err instanceof ErreurMigration && err.code === "CIBLE");
  }
  await assert.rejects(migrer({ direction: "down", cible: CIBLE }), (err) => {
    assert.ok(err instanceof ErreurMigration);
    assert.equal(err.code, "DONNEES");
    assert.match(err.message, /agencies/);
    assert.match(err.message, /Rien n'a été exécuté/);
    return true;
  });
  // Rien n'a bougé.
  assert.equal((await sql("SELECT count(*)::int AS n FROM agencies WHERE id = $1", [id])).rows[0].n, 1);
  assert.deepEqual((await etat()).appliquees.map((a) => a.nom), ["0001_socle-agences"]);
  // Bonne cible et suppression explicitement acceptée : exécuté.
  assert.deepEqual(await migrer({ direction: "down", cible: CIBLE, supprimerDonnees: true }), ["0001_socle-agences"]);
  assert.ok(!(await tablesDe(SCHEMA)).includes("agencies"));
  assert.deepEqual(await migrer(), ["0001_socle-agences"]);
  assert.equal((await sql("SELECT count(*)::int AS n FROM agencies")).rows[0].n, 0);
});

test("P16 — verrou consultatif : deux opérations de migration ne s'exécutent jamais en même temps", options, async () => {
  const autre = await ouvrirClient(configTest);
  try {
    assert.equal((await autre.query("SELECT pg_try_advisory_lock($1) AS pris", [VERROU_JURGENITA])).rows[0].pris, true);
    await assert.rejects(migrer(), (err) => err instanceof ErreurMigration && err.code === "VERROU");
    await assert.rejects(migrer({ direction: "down", cible: CIBLE, supprimerDonnees: true }), (err) => err.code === "VERROU");
    assert.ok((await tablesDe(SCHEMA)).includes("agencies"), "rien n'a été annulé");
    // La lecture de l'état n'est pas bloquée.
    assert.deepEqual((await etat()).appliquees.map((a) => a.nom), ["0001_socle-agences"]);
  } finally {
    await autre.query("SELECT pg_advisory_unlock($1)", [VERROU_JURGENITA]);
    await autre.end();
  }
  // Verrou libéré : l'outil fonctionne et relâche son propre verrou.
  assert.deepEqual(await migrer(), []);
  const libre = await ouvrirClient(configTest);
  try {
    assert.equal((await libre.query("SELECT pg_try_advisory_lock($1) AS pris", [VERROU_JURGENITA])).rows[0].pris, true, "verrou relâché par l'outil");
    await libre.query("SELECT pg_advisory_unlock($1)", [VERROU_JURGENITA]);
  } finally {
    await libre.end();
  }
});

test("P17 — A11 : fonctions déclencheurs à search_path fixé (pg_catalog), immuabilité et updated_at inchangés", options, async () => {
  // Configuration enregistrée dans le catalogue.
  const fonctions = (await sql(`
    SELECT p.proname, p.proconfig, p.prosecdef FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = $1 ORDER BY 1`, [SCHEMA])).rows;
  assert.deepEqual(fonctions, [
    { proname: "jurgenita_agence_immuable", proconfig: ["search_path=pg_catalog"], prosecdef: false },
    { proname: "jurgenita_maj_updated_at", proconfig: ["search_path=pg_catalog"], prosecdef: false },
  ]);

  // Session dont le search_path place un schéma « piégé » AVANT pg_catalog,
  // avec un now() et un opérateur = (uuid) homonymes. Sans search_path fixé,
  // les fonctions déclencheurs les utiliseraient.
  const piege = `${SCHEMA}_piege`;
  await sql(`CREATE SCHEMA "${piege}"`);
  const autre = await ouvrirClient(configTest);
  try {
    await sql(`CREATE FUNCTION "${piege}".now() RETURNS timestamptz LANGUAGE sql AS $$ SELECT timestamptz '2000-01-01 00:00:00+00' $$`);
    await sql(`CREATE FUNCTION "${piege}".toujours_egal(uuid, uuid) RETURNS boolean LANGUAGE sql AS $$ SELECT true $$`);
    await sql(`CREATE OPERATOR "${piege}".= (LEFTARG = uuid, RIGHTARG = uuid, FUNCTION = "${piege}".toujours_egal)`);
    await autre.query(`SET search_path TO "${piege}", pg_catalog, "${SCHEMA}"`);
    // Témoin : le piège est bien actif dans cette session.
    assert.equal((await autre.query("SELECT extract(year FROM now())::int AS a")).rows[0].a, 2000, "le now() piégé est bien celui de la session");

    await autre.query("BEGIN");
    try {
      const a = (await autre.query(`INSERT INTO "${SCHEMA}".agencies (name, slug) VALUES ('A17', 'a17') RETURNING id`)).rows[0].id;
      const b = (await autre.query(`INSERT INTO "${SCHEMA}".agencies (name, slug) VALUES ('B17', 'b17') RETURNING id`)).rows[0].id;
      const c = (await autre.query(`INSERT INTO "${SCHEMA}".clients (agency_id, name, slug) VALUES ($1, 'C17', 'c17') RETURNING id`, [a])).rows[0].id;
      // updated_at : le déclencheur utilise le vrai now(), pas celui du piège.
      await autre.query(`UPDATE "${SCHEMA}".agencies SET name = 'A17 bis', updated_at = '1999-01-01' WHERE id = $1`, [a]);
      const maj = (await autre.query(`SELECT updated_at FROM "${SCHEMA}".agencies WHERE id = $1`, [a])).rows[0].updated_at;
      assert.ok(maj.getTime() > Date.parse("2001-01-01"), `updated_at = ${maj.toISOString()}`);
      // Immuabilité : toujours refusée, avec le message du déclencheur.
      await autre.query("SAVEPOINT s");
      await assert.rejects(autre.query(`UPDATE "${SCHEMA}".clients SET agency_id = $1 WHERE id = $2`, [b, c]), (err) => {
        assert.equal(err.code, "23000");
        assert.match(err.message, /Le rattachement à une agence ne peut pas être modifié \(table clients\)/);
        return true;
      });
      await autre.query("ROLLBACK TO SAVEPOINT s");
      // Une modification sans changement d'agence reste permise.
      await autre.query(`UPDATE "${SCHEMA}".clients SET name = 'C17 bis' WHERE id = $1`, [c]);
    } finally {
      await autre.query("ROLLBACK");
    }
  } finally {
    await autre.end();
    await sql(`DROP SCHEMA "${piege}" CASCADE`);
  }
});

test("P18 — A16 : la date d'application affichée par « etat » est la valeur enregistrée, quel que soit TZ", options, async () => {
  const brut = (await sql(`SELECT run_on::text AS t FROM ${TABLE_HISTORIQUE} WHERE name = '0001_socle-agences'`)).rows[0].t;
  assert.match(brut, /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}/);
  assert.equal((await etat()).appliquees[0].le, brut, "etatMigrations renvoie la valeur texte exacte");

  const racine = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
  const env = { ...process.env, DATABASE_URL: URL_TEST };
  delete env.DATABASE_MIGRATION_URL;
  const lignes = [];
  // Fuseaux extrêmes et décalés : UTC, -03:30, +14:00, -11:00, +05:45.
  for (const tz of ["UTC", "America/St_Johns", "Pacific/Kiritimati", "Pacific/Pago_Pago", "Asia/Kathmandu"]) {
    const r = spawnSync(process.execPath, [path.join(racine, "scripts", "migrations.mjs"), "etat", "--schema", SCHEMA], { cwd: racine, env: { ...env, TZ: tz }, encoding: "utf8", timeout: 30000 });
    assert.equal(r.status, 0, `${tz} : ${r.stderr}`);
    assert.ok(!(r.stdout + r.stderr).includes(MOT_DE_PASSE));
    const ligne = r.stdout.split("\n").find((l) => l.includes("appliquée   0001_socle-agences"));
    assert.ok(ligne, `${tz} : ligne absente\n${r.stdout}`);
    lignes.push(ligne);
  }
  assert.equal(new Set(lignes).size, 1, `affichage différent selon TZ :\n${lignes.join("\n")}`);
  assert.equal(lignes[0], `  appliquée   0001_socle-agences  (${brut}, heure enregistrée par PostgreSQL, sans fuseau)`);
});
