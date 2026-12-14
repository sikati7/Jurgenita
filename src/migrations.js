// Migrations PostgreSQL de JURGENITA 2.0 (J2.0-01A), avec node-pg-migrate.
//
// - Les migrations sont des fichiers SQL versionnés dans migrations/,
//   nommés NNNN_description.sql, avec une section « -- Up Migration » et une
//   section « -- Down Migration » (retour arrière).
// - Historique : table jurgenita_migrations (créée par node-pg-migrate).
//   Empreintes : table jurgenita_migrations_empreintes (SHA-256 du contenu
//   de chaque migration appliquée, enregistrée dans la même transaction que
//   la migration). Une migration appliquée dont le fichier a changé est
//   refusée : toute évolution passe par une NOUVELLE migration.
// - Toutes les migrations d'une exécution passent dans UNE transaction : en
//   cas d'erreur, aucune n'est appliquée. Deux verrous consultatifs
//   (JURGENITA et node-pg-migrate) empêchent deux exécutions simultanées.
// - Délais propres aux migrations (lireConfigurationMigrations) : pas de
//   limite de durée par défaut, attente de verrou bornée.
// - Retour arrière : il faut nommer la base visée (« cible ») et il est
//   refusé si des tables du schéma contiennent des données, sauf accord
//   explicite (supprimerDonnees).
// - Rien n'est jamais exécuté automatiquement : seules les commandes
//   explicites de scripts/migrations.mjs (ou les tests) appellent ce module.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { lireConfigurationMigrations, ouvrirClient, masquerTexte, erreurSure, valeursSensibles, ErreurConfigurationBase, ErreurBase } from "./db.js";

export const DOSSIER_MIGRATIONS = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "migrations");
export const TABLE_HISTORIQUE = "jurgenita_migrations";
export const TABLE_EMPREINTES = "jurgenita_migrations_empreintes";
// Verrou consultatif propre à JURGENITA (en plus de celui de node-pg-migrate).
export const VERROU_JURGENITA = 4_741_829_150_001;
const NOM_FICHIER = /^(\d{4})_([a-z0-9]+(?:-[a-z0-9]+)*)\.sql$/;
const NOM_SCHEMA = /^[a-z_][a-z0-9_]{0,62}$/;

export class ErreurMigration extends Error {
  constructor(message, { code } = {}) {
    super(message);
    this.name = "ErreurMigration";
    if (code) this.code = code;
  }
}

// Empreinte d'une migration : SHA-256 du contenu, fins de ligne normalisées
// (une extraction Git sous Windows peut convertir LF en CRLF).
export function empreinteMigration(contenu) {
  return crypto.createHash("sha256").update(String(contenu).replace(/\r\n/g, "\n"), "utf8").digest("hex");
}

// Liste les migrations présentes sur le disque, dans l'ordre. Refuse tout
// fichier inattendu dans le dossier (l'outil tenterait de l'exécuter).
export function listerMigrations(dossier = DOSSIER_MIGRATIONS) {
  const noms = fs.readdirSync(dossier).filter((n) => !n.startsWith("."));
  const intrus = noms.filter((n) => !NOM_FICHIER.test(n));
  if (intrus.length) {
    throw new ErreurMigration(`Fichiers inattendus dans le dossier des migrations : ${intrus.join(", ")} (forme attendue : 0001_description.sql).`);
  }
  const triees = noms.sort();
  const numeros = triees.map((n) => n.slice(0, 4));
  const doublons = numeros.filter((n, i) => numeros.indexOf(n) !== i);
  if (doublons.length) throw new ErreurMigration(`Numéros de migration en double : ${[...new Set(doublons)].join(", ")}.`);
  return triees.map((n) => n.replace(/\.sql$/, ""));
}

// Empreintes des migrations du disque : Map nom → sha256.
export function empreintesSurDisque(dossier = DOSSIER_MIGRATIONS) {
  return new Map(listerMigrations(dossier).map((nom) => [nom, empreinteMigration(fs.readFileSync(path.join(dossier, `${nom}.sql`), "utf8"))]));
}

function verifierSchema(schema) {
  if (!NOM_SCHEMA.test(schema)) throw new ErreurMigration("Nom de schéma invalide (lettres minuscules, chiffres et _ uniquement).");
  return schema;
}

// Identifiant de la base visée, à recopier pour autoriser un retour arrière.
export function identifiantCible(config) {
  const hote = config.hote.includes(":") ? `[${config.hote}]` : config.hote;
  return `${hote}:${config.port}/${config.base}`;
}

// Journal masqué : les messages de l'outil passent par masquerTexte.
function journalMasque(config, ecrire) {
  const sortie = (niveau) => (...args) => ecrire(niveau, masquerTexte(args.map(String).join(" "), valeursSensibles(config)));
  return { debug: undefined, info: sortie("info"), warn: sortie("warn"), error: sortie("error") };
}

const journalParDefaut = (niveau, message) => (niveau === "info" ? console.log(message) : console.error(message));

async function avecClient(config, fn) {
  const client = await ouvrirClient(config);
  try {
    return await fn(client);
  } catch (err) {
    if (err instanceof ErreurMigration || err instanceof ErreurConfigurationBase) throw err;
    const sur = err instanceof ErreurBase ? err : erreurSure(err, config);
    throw new ErreurMigration(sur.message, { code: sur.code });
  } finally {
    await client.end().catch(() => {});
  }
}

// Découpe une migration SQL en sections, comme node-pg-migrate (legacy SQL).
function sections(contenu) {
  const debutUp = contenu.search(/^\s*--[\s-]*up\s+migration/im);
  const debutDown = contenu.search(/^\s*--[\s-]*down\s+migration/im);
  const up = debutUp >= 0 ? contenu.slice(debutUp, debutDown < debutUp ? undefined : debutDown) : contenu;
  const down = debutDown >= 0 ? contenu.slice(debutDown, debutUp < debutDown ? undefined : debutUp) : undefined;
  return { up, down };
}

// Chargeur des fichiers SQL : exécute la migration ET enregistre (ou retire)
// son empreinte dans la même transaction.
function chargeurAvecEmpreintes() {
  return async (chemins) => chemins.map((chemin) => {
    const contenu = fs.readFileSync(chemin, "utf8");
    const nom = path.basename(chemin, ".sql");
    if (!NOM_FICHIER.test(`${nom}.sql`)) throw new ErreurMigration(`Nom de migration invalide : ${nom}.`);
    const sha = empreinteMigration(contenu);
    const { up, down } = sections(contenu);
    // nom (validé par NOM_FICHIER) et sha (hexadécimal) ne contiennent aucune
    // apostrophe : insertion littérale sûre.
    return {
      id: chemin,
      filePaths: [chemin],
      actions: {
        up: (pgm) => {
          pgm.sql(up);
          pgm.sql(`INSERT INTO ${TABLE_EMPREINTES} (nom, sha256) VALUES ('${nom}', '${sha}')`);
        },
        down: down === undefined ? false : (pgm) => {
          pgm.sql(down);
          pgm.sql(`DELETE FROM ${TABLE_EMPREINTES} WHERE nom = '${nom}'`);
        },
      },
    };
  });
}

async function tableExiste(client, schema, table) {
  return (await client.query("SELECT to_regclass($1) IS NOT NULL AS existe", [`"${schema}"."${table}"`])).rows[0].existe;
}

// Lit l'historique et les empreintes, et les compare au disque.
async function lireEtat(client, schema, dossier) {
  const disque = empreintesSurDisque(dossier);
  const historique = await tableExiste(client, schema, TABLE_HISTORIQUE);
  const avecEmpreintes = await tableExiste(client, schema, TABLE_EMPREINTES);
  // run_on est un « timestamp without time zone » : il est lu en TEXTE pour
  // afficher exactement la valeur enregistrée par PostgreSQL. Lu comme Date,
  // le pilote l'interpréterait dans le fuseau du processus Node (TZ).
  const lignes = historique ? (await client.query(`SELECT name, run_on::text AS run_on FROM "${schema}"."${TABLE_HISTORIQUE}" ORDER BY "${TABLE_HISTORIQUE}".run_on, id`)).rows : [];
  const enregistrees = new Map(avecEmpreintes
    ? (await client.query(`SELECT nom, sha256 FROM "${schema}"."${TABLE_EMPREINTES}"`)).rows.map((l) => [l.nom, l.sha256])
    : []);
  const appliquees = lignes.map((l) => ({ nom: l.name, le: l.run_on }));
  const nomsAppliques = new Set(appliquees.map((a) => a.nom));
  return {
    historique,
    appliquees,
    enAttente: [...disque.keys()].filter((n) => !nomsAppliques.has(n)),
    inconnues: appliquees.filter((a) => !disque.has(a.nom)).map((a) => a.nom),
    sansEmpreinte: appliquees.filter((a) => disque.has(a.nom) && !enregistrees.has(a.nom)).map((a) => a.nom),
    modifiees: appliquees.filter((a) => disque.has(a.nom) && enregistrees.has(a.nom) && enregistrees.get(a.nom) !== disque.get(a.nom)).map((a) => a.nom),
    empreintesOrphelines: [...enregistrees.keys()].filter((n) => !nomsAppliques.has(n)),
  };
}

// Refuse toute exécution si l'état enregistré ne correspond pas au disque.
function exigerCoherence(etat) {
  const problemes = [];
  if (etat.modifiees.length) problemes.push(`contenu modifié après application : ${etat.modifiees.join(", ")} (créez une nouvelle migration au lieu de modifier celle-ci)`);
  if (etat.sansEmpreinte.length) problemes.push(`empreinte absente : ${etat.sansEmpreinte.join(", ")}`);
  if (etat.inconnues.length) problemes.push(`appliquée(s) mais absente(s) du disque : ${etat.inconnues.join(", ")}`);
  if (etat.empreintesOrphelines.length) problemes.push(`empreinte(s) sans historique : ${etat.empreintesOrphelines.join(", ")}`);
  if (problemes.length) throw new ErreurMigration(`Migrations incohérentes, rien n'a été exécuté : ${problemes.join(" ; ")}.`, { code: "EMPREINTE" });
}

async function prendreVerrou(client) {
  const pris = (await client.query("SELECT pg_try_advisory_lock($1) AS pris", [VERROU_JURGENITA])).rows[0].pris;
  if (!pris) throw new ErreurMigration("Une autre opération de migration est en cours sur cette base. Rien n'a été exécuté.", { code: "VERROU" });
}

// Tables du schéma (hors historique et empreintes) qui contiennent des lignes.
async function tablesNonVides(client, schema) {
  const tables = (await client.query(
    "SELECT tablename FROM pg_tables WHERE schemaname = $1 AND tablename <> ALL($2) ORDER BY 1",
    [schema, [TABLE_HISTORIQUE, TABLE_EMPREINTES]],
  )).rows.map((l) => l.tablename);
  const pleines = [];
  for (const t of tables) {
    if ((await client.query(`SELECT EXISTS (SELECT 1 FROM "${schema}"."${t.replaceAll('"', '""')}") AS plein`)).rows[0].plein) pleines.push(t);
  }
  return pleines;
}

// Applique (up) ou annule (down) des migrations.
// - direction "up" : toutes les migrations en attente (ou `nombre`).
// - direction "down" : la dernière migration appliquée (ou `nombre`) ; exige
//   `cible` = identifiantCible(config), et `supprimerDonnees: true` si des
//   tables du schéma contiennent des lignes.
// Renvoie la liste des noms de migrations exécutées.
export async function executerMigrations({
  direction = "up",
  nombre,
  schema = "public",
  config = lireConfigurationMigrations(),
  dossier = DOSSIER_MIGRATIONS,
  journal = journalParDefaut,
  cible,
  supprimerDonnees = false,
} = {}) {
  if (!config) throw new ErreurConfigurationBase("PostgreSQL n'est pas configuré (DATABASE_URL absente) : aucune migration exécutée.");
  if (direction !== "up" && direction !== "down") throw new ErreurMigration("Direction inconnue (up ou down).");
  if (nombre !== undefined && !(Number.isInteger(nombre) && nombre >= 1)) throw new ErreurMigration("Le nombre de migrations doit être un entier positif.");
  verifierSchema(schema);
  listerMigrations(dossier); // valide le contenu du dossier avant toute connexion
  if (direction === "down" && cible !== identifiantCible(config)) {
    throw new ErreurMigration(`Retour arrière refusé : la base visée doit être nommée exactement (attendu : ${identifiantCible(config)}). Rien n'a été exécuté.`, { code: "CIBLE" });
  }
  const { runner } = await import("node-pg-migrate");
  return avecClient(config, async (client) => {
    await prendreVerrou(client);
    try {
      if (direction === "up") {
        await client.query(`CREATE TABLE IF NOT EXISTS "${schema}"."${TABLE_EMPREINTES}" (
          nom text PRIMARY KEY,
          sha256 text NOT NULL CHECK (sha256 ~ '^[0-9a-f]{64}$'),
          enregistree_le timestamptz NOT NULL DEFAULT now()
        )`);
      }
      exigerCoherence(await lireEtat(client, schema, dossier));
      if (direction === "down") {
        const pleines = await tablesNonVides(client, schema);
        if (pleines.length && !supprimerDonnees) {
          throw new ErreurMigration(`Retour arrière refusé : des tables contiennent des données (${pleines.join(", ")}). Sauvegardez la base, puis confirmez explicitement la suppression des données. Rien n'a été exécuté.`, { code: "DONNEES" });
        }
      }
      let executees;
      try {
        executees = await runner({
          dbClient: client,
          dir: dossier,
          migrationsTable: TABLE_HISTORIQUE,
          schema,
          migrationsSchema: schema,
          direction,
          count: nombre ?? (direction === "down" ? 1 : Infinity),
          singleTransaction: true,
          checkOrder: true,
          createSchema: false,
          createMigrationsSchema: false,
          migrationLoaderStrategies: [{ extensions: [".sql"], loader: chargeurAvecEmpreintes() }],
          logger: journalMasque(config, journal),
        });
      } catch (err) {
        const sur = erreurSure(err, config);
        throw new ErreurMigration(sur.message, { code: sur.code });
      }
      return executees.map((m) => m.name);
    } finally {
      await client.query("SELECT pg_advisory_unlock($1)", [VERROU_JURGENITA]).catch(() => {});
    }
  });
}

// État des migrations : appliquées (avec leur date), en attente, inconnues
// (en base mais absentes du disque), sans empreinte, modifiées depuis leur
// application, empreintes orphelines. Lecture seule : ne crée rien.
export async function etatMigrations({
  schema = "public",
  config = lireConfigurationMigrations(),
  dossier = DOSSIER_MIGRATIONS,
} = {}) {
  if (!config) throw new ErreurConfigurationBase("PostgreSQL n'est pas configuré (DATABASE_URL absente).");
  verifierSchema(schema);
  listerMigrations(dossier);
  return avecClient(config, (client) => lireEtat(client, schema, dossier));
}
