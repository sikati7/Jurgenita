// J2.0-01A — Module de connexion PostgreSQL et outillage de migration, sans
// base de données : configuration, absence de DATABASE_URL, validation,
// chargement sans connexion, masquage des identifiants, garde-fous.
// Données exclusivement fictives ; aucune connexion à un service externe
// (seule une tentative vers un port fermé de 127.0.0.1 est faite en D10 et
// D16 ; les négociations TLS réelles sont dans j2-01a-tls.test.js).
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import util from "node:util";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import {
  lireConfiguration, lireConfigurationMigrations, decrireConfiguration, optionsPilote, masquerTexte, erreurSure, valeursSensibles,
  estConfiguree, obtenirPool, requete, transaction, ouvrirClient, fermer, _etatPourTests,
  ErreurConfigurationBase, ErreurBase,
} from "../src/db.js";
import { listerMigrations, executerMigrations, etatMigrations, empreinteMigration, identifiantCible, DOSSIER_MIGRATIONS, ErreurMigration } from "../src/migrations.js";

const racine = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const MDP = "MotDePasse-Fictif-9f3e2a";
const URL_FICTIVE = `postgres://agence_fictive:${MDP}@db.exemple.invalid:6543/jurgenita_dev`;

// Environnement sans aucune variable PostgreSQL (ni celles de la machine).
function envSansBase(extra = {}) {
  const env = { ...process.env };
  for (const k of Object.keys(env)) if (k.startsWith("DATABASE_") || k === "JURGENITA_TEST_DATABASE_URL") delete env[k];
  return { ...env, DATABASE_URL: "", ...extra };
}

test("D1 — sans DATABASE_URL (absente, vide ou blanche), PostgreSQL est simplement désactivé", () => {
  assert.equal(lireConfiguration({}), null);
  assert.equal(lireConfiguration({ DATABASE_URL: "" }), null);
  assert.equal(lireConfiguration({ DATABASE_URL: "   " }), null);
  // Les autres réglages sont ignorés tant que DATABASE_URL est absente.
  assert.equal(lireConfiguration({ DATABASE_POOL_MAX: "abc", DATABASE_SSL: "n'importe" }), null);
  assert.equal(decrireConfiguration(null), "PostgreSQL non configuré (DATABASE_URL absente)");
});

test("D2 — configuration valide : champs séparés, valeurs par défaut, TLS selon l'hôte", () => {
  const c = lireConfiguration({ DATABASE_URL: URL_FICTIVE });
  assert.equal(c.hote, "db.exemple.invalid");
  assert.equal(c.port, 6543);
  assert.equal(c.base, "jurgenita_dev");
  assert.equal(c.utilisateur, "agence_fictive");
  assert.equal(optionsPilote(c).password, MDP, "le mot de passe atteint bien le pilote");
  assert.equal(c.tls, "verify-full", "hôte distant : TLS vérifié par défaut");
  assert.equal(c.poolMax, 10);
  assert.equal(c.connectTimeoutMs, 5000);
  assert.equal(c.statementTimeoutMs, 30000);
  assert.ok(Object.isFrozen(c));

  for (const hote of ["localhost", "127.0.0.1", "[::1]"]) {
    const l = lireConfiguration({ DATABASE_URL: `postgresql://u:${MDP}@${hote}/base_test` });
    assert.equal(l.tls, "disable", `${hote} : pas de TLS par défaut en local`);
    assert.equal(l.port, 5432);
  }
  const l6 = lireConfiguration({ DATABASE_URL: `postgres://u:${MDP}@[::1]:5433/b` });
  assert.equal(l6.hote, "::1");
  assert.equal(decrireConfiguration(l6), "[::1]:5433/b (utilisateur u, TLS disable)");

  // Encodage du mot de passe et du nom de base.
  const e = lireConfiguration({ DATABASE_URL: "postgres://u%40x:p%40ss%2Fw0rd-fictif@h.invalid/ma%20base" });
  assert.equal(e.utilisateur, "u@x");
  assert.equal(optionsPilote(e).password, "p@ss/w0rd-fictif");
  assert.equal(e.base, "ma base");

  const r = lireConfiguration({
    DATABASE_URL: URL_FICTIVE, DATABASE_SSL: " Require ", DATABASE_POOL_MAX: "3",
    DATABASE_CONNECT_TIMEOUT_MS: "2500", DATABASE_STATEMENT_TIMEOUT_MS: "1000",
  });
  assert.deepEqual([r.tls, r.poolMax, r.connectTimeoutMs, r.statementTimeoutMs], ["require", 3, 2500, 1000]);
});

test("D3 — paramètres de connexion invalides : refus explicite, sans recopier la valeur", () => {
  const cas = [
    ["adresse-invalide-xyz", /n'est pas une adresse valide/],
    [`mysql://u:${MDP}@h/b`, /postgres:\/\/ ou postgresql:\/\//],
    [`postgres://u:${MDP}@h.invalid/`, /nom de base/],
    [`postgres://u:${MDP}@h.invalid/a/b`, /nom de base/],
    [`postgres://:${MDP}@h.invalid/b`, /utilisateur/],
    [`postgres://u:${MDP}@h.invalid/b?sslmode=disable`, /sslmode=disable est refusé pour un hôte distant/],
    [`postgres://u:${MDP}@h.invalid/b?host=/var/run/postgresql`, /Paramètre non pris en charge dans DATABASE_URL \(host\)/],
    [`postgres://u:${MDP}@h.invalid/b?options=-c%20search_path%3Dx`, /\(options\)/],
    [`postgres://u:${MDP}@h.invalid/b?sslmode=require&sslmode=disable`, /Paramètre répété dans DATABASE_URL : sslmode/],
    [`postgres://u:${MDP}@h.invalid/b?sslmode=prefered`, /Valeur non prise en charge pour sslmode/],
    [`postgres://u:${MDP}@h.invalid/b?sslrootcert=/chemin/ca.pem`, /DATABASE_SSL_CA_FILE/],
    [`postgres://u:${MDP}@h.invalid/b?channel_binding=always`, /channel_binding/],
    // Un « nom de paramètre » qui serait un morceau de mot de passe n'est pas cité.
    [`postgres://u:${MDP}@h.invalid/b?SecretFictif77=x`, /\(paramètre inconnu\)/],
    [`postgres://u:${MDP}@h.invalid/b#x`, /fragment/],
    [`postgres://u:%E0%A4%A@h.invalid/b`, /encodage invalide/],
    [`postgres://u:${MDP}@h.invalid:99999/b`, /adresse valide|port/],
  ];
  for (const [url, motif] of cas) {
    assert.throws(() => lireConfiguration({ DATABASE_URL: url }), (err) => {
      assert.ok(err instanceof ErreurConfigurationBase, url);
      assert.match(err.message, motif, url);
      assert.ok(!err.message.includes(MDP), "le mot de passe n'apparaît jamais");
      assert.ok(!err.message.includes(url), "l'adresse n'est jamais recopiée");
      assert.ok(!err.message.includes("SecretFictif77"), "aucun paramètre inconnu cité");
      return true;
    });
  }
  const reglages = [
    [{ DATABASE_POOL_MAX: "0" }, /DATABASE_POOL_MAX doit être compris entre 1 et 100/],
    [{ DATABASE_POOL_MAX: "101" }, /DATABASE_POOL_MAX/],
    [{ DATABASE_POOL_MAX: "2.5" }, /DATABASE_POOL_MAX doit être un nombre entier/],
    [{ DATABASE_POOL_MAX: "-1" }, /DATABASE_POOL_MAX doit être un nombre entier/],
    [{ DATABASE_CONNECT_TIMEOUT_MS: "50" }, /DATABASE_CONNECT_TIMEOUT_MS/],
    [{ DATABASE_CONNECT_TIMEOUT_MS: "60001" }, /DATABASE_CONNECT_TIMEOUT_MS/],
    [{ DATABASE_STATEMENT_TIMEOUT_MS: "abc" }, /DATABASE_STATEMENT_TIMEOUT_MS/],
    [{ DATABASE_SSL: "prefer" }, /DATABASE_SSL doit valoir disable, require, verify-full/],
    [{ DATABASE_SSL: "require", DATABASE_SSL_CA_FILE: "/tmp/ca.pem" }, /verify-full/],
  ];
  for (const [env, motif] of reglages) {
    assert.throws(() => lireConfiguration({ DATABASE_URL: URL_FICTIVE, ...env }), (err) => {
      assert.ok(err instanceof ErreurConfigurationBase);
      assert.match(err.message, motif, JSON.stringify(env));
      assert.ok(!err.message.includes(MDP));
      return true;
    });
  }
});

test("D4 — options du pilote : délais bornés, TLS vérifié, pas d'adresse brute transmise", () => {
  const c = lireConfiguration({ DATABASE_URL: URL_FICTIVE });
  const o = optionsPilote(c);
  assert.equal(o.connectionString, undefined, "champs séparés : l'adresse ne peut pas supplanter TLS");
  assert.deepEqual(
    [o.host, o.port, o.database, o.user, o.password, o.max, o.connectionTimeoutMillis, o.idleTimeoutMillis, o.statement_timeout, o.query_timeout, o.application_name],
    ["db.exemple.invalid", 6543, "jurgenita_dev", "agence_fictive", MDP, 10, 5000, 10000, 30000, 35000, "jurgenita"],
  );
  // A2 : pas de servername imposé (pg met le SNI pour un nom, jamais pour une IP).
  assert.deepEqual(o.ssl, { rejectUnauthorized: true });
  assert.equal(o.enableChannelBinding, false);
  const ip = optionsPilote(lireConfiguration({ DATABASE_URL: `postgres://u:${MDP}@203.0.113.7/b` }));
  assert.deepEqual(ip.ssl, { rejectUnauthorized: true }, "adresse IP : vérification active, sans SNI");

  assert.equal(optionsPilote(lireConfiguration({ DATABASE_URL: URL_FICTIVE, DATABASE_SSL: "disable" })).ssl, false);
  assert.deepEqual(optionsPilote(lireConfiguration({ DATABASE_URL: URL_FICTIVE, DATABASE_SSL: "require" })).ssl, { rejectUnauthorized: false });

  const avecCa = lireConfiguration({ DATABASE_URL: URL_FICTIVE, DATABASE_SSL_CA_FILE: "/chemin/fictif/ca.pem" });
  const lu = [];
  const oCa = optionsPilote(avecCa, { lireFichier: (p) => { lu.push(p); return "-----BEGIN CERTIFICATE-----fictif"; } });
  assert.deepEqual(lu, ["/chemin/fictif/ca.pem"]);
  assert.equal(oCa.ssl.ca, "-----BEGIN CERTIFICATE-----fictif");
  assert.equal(oCa.ssl.rejectUnauthorized, true);
  assert.throws(
    () => optionsPilote(avecCa, { lireFichier: () => { throw Object.assign(new Error("absent"), { code: "ENOENT" }); } }),
    (err) => err instanceof ErreurConfigurationBase && /DATABASE_SSL_CA_FILE.*ENOENT/.test(err.message),
  );
  assert.throws(() => optionsPilote(null), ErreurConfigurationBase);
});

test("D5 — les identifiants ne sortent jamais : description, JSON, inspection, masquage", () => {
  const c = lireConfiguration({ DATABASE_URL: URL_FICTIVE });
  const description = decrireConfiguration(c);
  assert.equal(description, "db.exemple.invalid:6543/jurgenita_dev (utilisateur agence_fictive, TLS verify-full)");
  const rendus = [
    description, JSON.stringify(c), util.inspect(c), util.format("%o", c), util.format("%j", c),
    util.inspect(c, { showHidden: true, depth: Infinity }), String(Object.getOwnPropertyNames(c)),
    String(Object.getOwnPropertySymbols(c).length),
  ];
  for (const rendu of rendus) {
    assert.ok(!rendu.includes(MDP), `mot de passe exposé : ${rendu}`);
    assert.ok(!rendu.includes(URL_FICTIVE), "adresse brute exposée");
  }
  assert.equal(c.motDePasse, undefined, "le mot de passe n'est pas une propriété de la configuration");
  assert.deepEqual(valeursSensibles(c), [URL_FICTIVE, MDP]);
  assert.deepEqual(valeursSensibles({}), []);

  assert.equal(
    masquerTexte(`échec vers ${URL_FICTIVE} et postgresql://autre:secret-fictif@h/b`),
    "échec vers postgres://agence_fictive:[masqué]@db.exemple.invalid:6543/jurgenita_dev et postgresql://autre:[masqué]@h/b",
  );
  assert.equal(masquerTexte(`mot de passe ${MDP} refusé`, valeursSensibles(c)), "mot de passe [masqué] refusé");
  assert.equal(masquerTexte("p%40ss%2Fw0rd-fictif", ["p@ss/w0rd-fictif"]), "[masqué]", "forme encodée masquée aussi");

  const brute = Object.assign(new Error(`connexion à ${URL_FICTIVE} refusée pour ${MDP}`), { code: "28P01", constraint: "x" });
  const sure = erreurSure(brute, c);
  assert.ok(sure instanceof ErreurBase);
  assert.equal(sure.code, "28P01");
  assert.equal(sure.constraint, "x");
  assert.ok(!sure.message.includes(MDP));
  assert.ok(!util.inspect(sure).includes(MDP), "ni dans le message ni dans la pile");
});

test("D6 — chargement du module sans DATABASE_URL : aucune connexion, aucun pool, erreurs claires", async () => {
  const sauvegarde = process.env.DATABASE_URL;
  process.env.DATABASE_URL = "";
  try {
    await fermer();
    assert.equal(estConfiguree(), false);
    assert.deepEqual(_etatPourTests(), { configLue: true, poolCree: false });
    await assert.rejects(obtenirPool(), ErreurConfigurationBase);
    await assert.rejects(requete("SELECT 1"), ErreurConfigurationBase);
    await assert.rejects(transaction(async () => {}), ErreurConfigurationBase);
    await assert.rejects(ouvrirClient(), ErreurConfigurationBase);
    await assert.rejects(executerMigrations(), /DATABASE_URL absente/);
    await assert.rejects(etatMigrations(), /DATABASE_URL absente/);
    assert.equal(_etatPourTests().poolCree, false);
    await fermer(); // idempotent, sans pool
  } finally {
    if (sauvegarde === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = sauvegarde;
    await fermer();
  }
});

test("D7 — import de src/db.js dans un processus neuf : ni socket ouvert ni pilote pg chargé (avec témoin positif)", () => {
  // Toute tentative de connexion réseau fait échouer le processus.
  const sonde = `
    import net from "node:net";
    net.Socket.prototype.connect = function () { throw new Error("CONNEXION INTERDITE"); };
    const { createRequire } = await import("node:module");
    const require = createRequire(import.meta.url);
    const pgCharge = () => Object.keys(require.cache).some((k) => /[\\\\/]node_modules[\\\\/]pg[\\\\/]/.test(k));
  `;
  const code = `${sonde}
    const db = await import(${JSON.stringify(new URL("../src/db.js", import.meta.url).href)});
    const migrations = await import(${JSON.stringify(new URL("../src/migrations.js", import.meta.url).href)});
    console.log(JSON.stringify({ configuree: db.estConfiguree(), etat: db._etatPourTests(), pgCharge: pgCharge(), nb: migrations.listerMigrations().length }));
  `;
  const r = spawnSync(process.execPath, ["--input-type=module", "-e", code], { cwd: racine, env: envSansBase(), encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(JSON.parse(r.stdout.trim()), { configuree: false, etat: { configLue: true, poolCree: false }, pgCharge: false, nb: 1 });

  // Témoin positif : la même sonde DÉTECTE bien le chargement de pg et une
  // tentative de connexion (sinon le résultat ci-dessus ne prouverait rien).
  const temoin = `${sonde}
    const pg = require(${JSON.stringify(path.join(racine, "node_modules", "pg"))});
    const client = new pg.Client({ host: "127.0.0.1", port: 1, user: "u_fictif", database: "b_fictive", password: "x" });
    let erreur = "";
    try { await client.connect(); } catch (e) { erreur = String(e && e.message); }
    console.log(JSON.stringify({ pgCharge: pgCharge(), erreur }));
  `;
  const t = spawnSync(process.execPath, ["--input-type=module", "-e", temoin], { cwd: racine, env: envSansBase(), encoding: "utf8", timeout: 20000 });
  assert.equal(t.status, 0, t.stderr);
  const sortie = JSON.parse(t.stdout.trim());
  assert.equal(sortie.pgCharge, true, "la sonde détecte le chargement de pg");
  assert.match(sortie.erreur, /CONNEXION INTERDITE/, "la sonde intercepte la tentative de connexion");
});

test("D8 — l'application actuelle ne dépend pas de PostgreSQL et n'exécute aucune migration", () => {
  const productions = ["server.js", ...fs.readdirSync(path.join(racine, "src")).filter((n) => n.endsWith(".js")).map((n) => path.join("src", n))];
  for (const f of productions) {
    if (f === path.join("src", "db.js") || f === path.join("src", "migrations.js")) continue;
    const texte = fs.readFileSync(path.join(racine, f), "utf8");
    assert.doesNotMatch(texte, /["'](?:\.\/|\.\.\/|\.\/src\/)?(?:src\/)?(?:db|migrations)\.js["']/, `${f} importe le socle PostgreSQL`);
    assert.doesNotMatch(texte, /["'](?:pg|node-pg-migrate)["']/, `${f} importe le pilote`);
    assert.doesNotMatch(texte, /DATABASE_URL/, `${f} lit DATABASE_URL`);
  }
  // Aucun fichier public (navigateur) ne touche au socle.
  for (const n of fs.readdirSync(path.join(racine, "public")).filter((x) => x.endsWith(".js"))) {
    assert.doesNotMatch(fs.readFileSync(path.join(racine, "public", n), "utf8"), /DATABASE_URL|node-pg-migrate|src\/db\.js/);
  }
  // Aucun script npm de démarrage ne lance de migration.
  const pkg = JSON.parse(fs.readFileSync(path.join(racine, "package.json"), "utf8"));
  for (const nom of ["start", "dev", "test", "check", "prestart", "predev", "postinstall", "prepare"]) {
    assert.doesNotMatch(pkg.scripts[nom] ?? "", /migrations\.mjs|node-pg-migrate|db:/, nom);
  }
  assert.equal(pkg.scripts["db:migrer"], "node scripts/migrations.mjs appliquer");
});

test("D9 — dossier des migrations : nommage strict, ordre, sections up et down", () => {
  assert.deepEqual(listerMigrations(), ["0001_socle-agences"]);
  const sql = fs.readFileSync(path.join(DOSSIER_MIGRATIONS, "0001_socle-agences.sql"), "utf8");
  const up = sql.search(/^\s*--[\s-]*up\s+migration/im);
  const down = sql.search(/^\s*--[\s-]*down\s+migration/im);
  assert.ok(up > 0 && down > up, "une section Up puis une section Down");
  assert.doesNotMatch(sql, /\bpublic\./i, "aucun schéma codé en dur");
  assert.doesNotMatch(sql, /CREATE EXTENSION/i, "aucune extension requise");
  assert.doesNotMatch(sql, /ON DELETE CASCADE/i, "aucune suppression en cascade");

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "jurgenita-migrations-"));
  try {
    fs.writeFileSync(path.join(tmp, "0002_b.sql"), "-- Up Migration\n");
    fs.writeFileSync(path.join(tmp, "0001_a.sql"), "-- Up Migration\n");
    fs.writeFileSync(path.join(tmp, ".cache"), "ignoré");
    assert.deepEqual(listerMigrations(tmp), ["0001_a", "0002_b"]);
    fs.writeFileSync(path.join(tmp, "README.md"), "x");
    assert.throws(() => listerMigrations(tmp), (e) => e instanceof ErreurMigration && /README\.md/.test(e.message));
    fs.rmSync(path.join(tmp, "README.md"));
    fs.writeFileSync(path.join(tmp, "0002_c.sql"), "-- Up Migration\n");
    assert.throws(() => listerMigrations(tmp), /en double : 0002/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("D10 — échec de connexion réel (port fermé local) : erreur masquée de la bonne catégorie, rien n'est journalisé en clair", async () => {
  const env = { DATABASE_URL: `postgres://u_fictif:${MDP}@127.0.0.1:1/base_test`, DATABASE_CONNECT_TIMEOUT_MS: "10000" };
  const c = lireConfiguration(env);
  const cm = lireConfigurationMigrations(env);
  const journal = [];
  const origines = ["log", "info", "warn", "error"].map((m) => [m, console[m]]);
  for (const [m] of origines) console[m] = (...a) => journal.push(a.map(String).join(" "));
  // Catégorie attendue : erreur de base (pas de migration ni de configuration),
  // code ECONNREFUSED, message sans mot de passe.
  const attendue = (err) => {
    assert.ok(err instanceof ErreurBase, `ErreurBase attendue, reçu ${err?.constructor?.name} : ${err?.message}`);
    assert.ok(!(err instanceof ErreurMigration));
    assert.equal(err.code, "ECONNREFUSED");
    assert.ok(!util.inspect(err).includes(MDP));
    return true;
  };
  try {
    await assert.rejects(ouvrirClient(c), attendue);
    await assert.rejects(ouvrirClient(cm), attendue);
    await assert.rejects(executerMigrations({ config: cm, journal: () => {} }), attendue);
    await assert.rejects(etatMigrations({ config: cm }), attendue);
  } finally {
    for (const [m, f] of origines) console[m] = f;
  }
  assert.ok(journal.every((l) => !l.includes(MDP)), journal.join("\n"));
});

test("D11 — commandes de migration : refus sans configuration, garde-fous de l'annulation, usage", () => {
  const lancer = (args, extra) => spawnSync(process.execPath, [path.join(racine, "scripts", "migrations.mjs"), ...args], { cwd: racine, env: envSansBase(extra), encoding: "utf8", timeout: 20000 });

  for (const cmd of ["etat", "appliquer"]) {
    const r = lancer([cmd]);
    assert.equal(r.status, 1, r.stderr);
    assert.match(r.stderr, /PostgreSQL n'est pas configuré : renseignez DATABASE_URL ou DATABASE_MIGRATION_URL.*Rien n'a été fait/);
  }
  // L'annulation exige --confirmer ET --cible, vérifiés AVANT de lire la configuration.
  for (const args of [["annuler"], ["annuler", "--confirmer"], ["annuler", "--cible", "db.exemple.invalid:6543/jurgenita_dev"]]) {
    const r = lancer(args, { DATABASE_URL: URL_FICTIVE });
    assert.equal(r.status, 2, `${args.join(" ")} : ${r.stderr}`);
    assert.match(r.stderr, /Annulation refusée : --confirmer et --cible HOTE:PORT\/BASE sont obligatoires/);
    assert.doesNotMatch(r.stdout + r.stderr, /Base :/);
  }

  for (const args of [
    [], ["supprimer"], ["appliquer", "--confirmer"], ["etat", "--nombre", "2"], ["annuler", "--confirmer", "--nombre", "0"], ["annuler", "--force"],
    ["annuler", "--confirmer", "--confirmer"], ["annuler", "--confirmer", "--cible"], ["annuler", "--confirmer", "--cible", "--nombre", "1"],
    ["etat", "--supprimer-donnees"], ["appliquer", "--cible=x:1/y"], ["annuler", "--confirmer=oui"], ["etat", "--schema"],
  ]) {
    const r = lancer(args);
    assert.equal(r.status, 2, `${args.join(" ")} : ${r.stderr}`);
    assert.match(r.stderr, /Usage :/);
  }

  const invalide = lancer(["etat"], { DATABASE_URL: `postgres://u:${MDP}@h.invalid/b?sslmode=disable` });
  assert.equal(invalide.status, 1);
  assert.match(invalide.stderr, /Configuration PostgreSQL invalide/);
  assert.ok(!(invalide.stdout + invalide.stderr).includes(MDP));

  // DATABASE_MIGRATION_URL seule (port fermé local) : c'est elle qui est visée et annoncée.
  const dediee = lancer(["etat"], { DATABASE_MIGRATION_URL: `postgres://u_mig:${MDP}@127.0.0.1:1/base_mig`, DATABASE_CONNECT_TIMEOUT_MS: "10000" });
  assert.equal(dediee.status, 1, dediee.stderr);
  assert.match(dediee.stdout, /Base : .*via DATABASE_MIGRATION_URL/);
  assert.match(dediee.stdout, /Cible : 127\.0\.0\.1:1\/base_mig/);
  assert.match(dediee.stderr, /ECONNREFUSED/);
  assert.ok(!(dediee.stdout + dediee.stderr).includes(MDP));
});

test("D12 — .env.example : section PostgreSQL commentée, sans valeur secrète", () => {
  const texte = fs.readFileSync(path.join(racine, ".env.example"), "utf8");
  for (const v of ["DATABASE_URL", "DATABASE_SSL", "DATABASE_SSL_CA_FILE", "DATABASE_POOL_MAX", "DATABASE_CONNECT_TIMEOUT_MS", "DATABASE_STATEMENT_TIMEOUT_MS", "DATABASE_MIGRATION_URL", "DATABASE_MIGRATION_STATEMENT_TIMEOUT_MS", "DATABASE_MIGRATION_LOCK_TIMEOUT_MS"]) {
    const lignes = texte.split("\n").filter((l) => new RegExp(`^\\s*#?\\s*${v}=`).test(l));
    assert.ok(lignes.length >= 1, `${v} documentée`);
    assert.ok(lignes.every((l) => l.trim().startsWith("#")), `${v} reste commentée (désactivée par défaut)`);
  }
  assert.match(texte, /^# DATABASE_URL=$/m, "aucune adresse ni mot de passe pré-rempli");
  assert.match(texte, /^# DATABASE_MIGRATION_URL=$/m, "aucune adresse de migration pré-remplie");
  assert.doesNotMatch(texte, /postgres(?:ql)?:\/\/[^\s:@]+:(?!MOT_DE_PASSE@)[^\s@]+@/, "aucun mot de passe réel dans un exemple");
});

test("D13 — A3 : paramètres d'adresse des fournisseurs cloud, correspondance avec le mode TLS, sans affaiblissement", () => {
  const lire = (requete, env = {}, hote = "db.exemple.invalid") => lireConfiguration({ DATABASE_URL: `postgres://u:${MDP}@${hote}:5432/b${requete}`, ...env });
  // sslmode : tout mode qui chiffre devient une vérification complète.
  for (const mode of ["require", "verify-ca", "verify-full"]) {
    assert.equal(lire(`?sslmode=${mode}`).tls, "verify-full", `distant, sslmode=${mode}`);
    assert.equal(lire(`?sslmode=${mode}`, {}, "127.0.0.1").tls, "verify-full", `local, sslmode=${mode}`);
  }
  // prefer et allow ne réduisent rien : distant vérifié, local sans TLS (comme sans paramètre).
  for (const mode of ["prefer", "allow"]) {
    assert.equal(lire(`?sslmode=${mode}`).tls, "verify-full");
    assert.equal(lire(`?sslmode=${mode}`, {}, "localhost").tls, "disable");
  }
  // disable : seulement en local, ou sur décision explicite DATABASE_SSL=disable.
  assert.equal(lire("?sslmode=disable", {}, "localhost").tls, "disable");
  assert.throws(() => lire("?sslmode=disable"), (e) => e instanceof ErreurConfigurationBase && /hôte distant/.test(e.message));
  assert.equal(lire("?sslmode=disable", { DATABASE_SSL: "disable" }).tls, "disable");
  // DATABASE_SSL ne peut pas contredire une exigence de l'adresse.
  for (const [requete, ssl] of [["?sslmode=verify-full", "require"], ["?sslmode=verify-ca", "disable"], ["?sslrootcert=system", "require"], ["?sslmode=require", "disable"]]) {
    assert.throws(() => lire(requete, { DATABASE_SSL: ssl }), (e) => e instanceof ErreurConfigurationBase && /contredit l'adresse/.test(e.message) && !e.message.includes(MDP), `${requete} + DATABASE_SSL=${ssl}`);
  }
  // Choix explicite cohérent : accepté tel quel (chiffrement sans vérification, décidé par l'exploitant).
  assert.equal(lire("?sslmode=require", { DATABASE_SSL: "require" }).tls, "require");
  assert.deepEqual(optionsPilote(lire("?sslmode=require", { DATABASE_SSL: "require" })).ssl, { rejectUnauthorized: false });
  assert.equal(lire("?sslmode=verify-full", { DATABASE_SSL: "verify-full" }).tls, "verify-full");
  // sslrootcert=system : autorités du système, vérification complète, pas de fichier CA en plus.
  const systeme = lire("?sslmode=verify-full&sslrootcert=system");
  assert.equal(systeme.tls, "verify-full");
  assert.deepEqual(optionsPilote(systeme).ssl, { rejectUnauthorized: true });
  assert.throws(() => lire("?sslrootcert=system", { DATABASE_SSL_CA_FILE: "/chemin/fictif/ca.pem" }), /ne peuvent pas être utilisés ensemble/);
  // channel_binding : transmis au pilote seulement avec TLS.
  assert.equal(optionsPilote(lire("?sslmode=require&channel_binding=require")).enableChannelBinding, true);
  assert.equal(optionsPilote(lire("?channel_binding=prefer")).enableChannelBinding, true);
  assert.equal(optionsPilote(lire("?channel_binding=disable")).enableChannelBinding, false);
  assert.equal(optionsPilote(lire("?channel_binding=prefer", {}, "localhost")).enableChannelBinding, false);
  assert.throws(() => lire("?channel_binding=require", {}, "localhost"), /channel_binding=require exige une connexion chiffrée/);
  // En aucun cas un paramètre de l'adresse n'atteint le pilote tel quel (pas de connectionString).
  const options = optionsPilote(lire("?sslmode=require&channel_binding=require"));
  assert.equal(options.connectionString, undefined);
  for (const v of Object.values(options)) assert.ok(!(typeof v === "string" && /sslmode|channel_binding/.test(v)));
});

test("D14 — A5 : configuration des migrations (adresse dédiée, délais longs, attente de verrou bornée)", () => {
  const appli = `postgres://u_appli:${MDP}@db.exemple.invalid/b_appli`;
  const directe = `postgres://u_mig:${MDP}@direct.exemple.invalid:5433/b_mig`;
  assert.equal(lireConfigurationMigrations({}), null);
  assert.equal(lireConfigurationMigrations({ DATABASE_URL: " ", DATABASE_MIGRATION_URL: " " }), null);

  const parDefaut = lireConfigurationMigrations({ DATABASE_URL: appli });
  assert.equal(parDefaut.source, "DATABASE_URL");
  assert.equal(parDefaut.hote, "db.exemple.invalid");
  assert.deepEqual({ ...parDefaut.migration }, { statementTimeoutMs: 0, lockTimeoutMs: 10000 });
  assert.ok(Object.isFrozen(parDefaut.migration));

  const dediee = lireConfigurationMigrations({ DATABASE_URL: appli, DATABASE_MIGRATION_URL: directe });
  assert.equal(dediee.source, "DATABASE_MIGRATION_URL");
  assert.equal(dediee.hote, "direct.exemple.invalid");
  assert.equal(dediee.port, 5433);
  assert.equal(dediee.utilisateur, "u_mig");
  assert.match(decrireConfiguration(dediee), /via DATABASE_MIGRATION_URL/);
  assert.ok(!decrireConfiguration(dediee).includes(MDP));
  // L'application, elle, ne lit jamais DATABASE_MIGRATION_URL.
  assert.equal(lireConfiguration({ DATABASE_MIGRATION_URL: directe }), null);
  assert.equal(lireConfiguration({ DATABASE_URL: appli, DATABASE_MIGRATION_URL: directe }).hote, "db.exemple.invalid");

  // Options du pilote : pas de délai de requête côté client ni au démarrage pour les migrations.
  const om = optionsPilote(dediee);
  assert.equal(om.statement_timeout, undefined);
  assert.equal(om.query_timeout, undefined);
  assert.equal(om.application_name, "jurgenita-migrations");
  const oa = optionsPilote(lireConfiguration({ DATABASE_URL: appli }));
  assert.equal(oa.statement_timeout, 30000);
  assert.equal(oa.query_timeout, 35000);
  assert.equal(oa.application_name, "jurgenita");

  const regle = lireConfigurationMigrations({ DATABASE_URL: appli, DATABASE_MIGRATION_STATEMENT_TIMEOUT_MS: "3600000", DATABASE_MIGRATION_LOCK_TIMEOUT_MS: "2500" });
  assert.deepEqual({ ...regle.migration }, { statementTimeoutMs: 3600000, lockTimeoutMs: 2500 });
  for (const [k, v] of [["DATABASE_MIGRATION_STATEMENT_TIMEOUT_MS", "-1"], ["DATABASE_MIGRATION_STATEMENT_TIMEOUT_MS", "86400001"], ["DATABASE_MIGRATION_LOCK_TIMEOUT_MS", "0"], ["DATABASE_MIGRATION_LOCK_TIMEOUT_MS", "99"], ["DATABASE_MIGRATION_LOCK_TIMEOUT_MS", "600001"], ["DATABASE_MIGRATION_LOCK_TIMEOUT_MS", "dix"]]) {
    assert.throws(() => lireConfigurationMigrations({ DATABASE_URL: appli, [k]: v }), (e) => e instanceof ErreurConfigurationBase && e.message.includes(k), `${k}=${v}`);
  }
  // Les erreurs d'adresse citent la variable réellement utilisée, sans le mot de passe.
  assert.throws(() => lireConfigurationMigrations({ DATABASE_MIGRATION_URL: `postgres://u:${MDP}@h.invalid/b?sslmode=disable` }),
    (e) => e instanceof ErreurConfigurationBase && !e.message.includes(MDP) && (/DATABASE_MIGRATION_URL/.test(e.message) || /sslmode=disable/.test(e.message)));
});

const EMPREINTE_0001 = "19fe5ee50d2bb1246be0373169a3dac962b396c4f17423dc6c04d9bf8db28470";

test("D15 — A6 : empreinte des migrations (valeur figée de 0001, fins de ligne normalisées)", () => {
  // Contenu tel qu'extrait sur CE système (LF attendu partout, voir D17).
  const contenu = fs.readFileSync(path.join(DOSSIER_MIGRATIONS, "0001_socle-agences.sql"), "utf8");
  // Toute modification de 0001 après son application doit être volontaire :
  // ce test échoue si le fichier change (et l'outil refuserait la base existante).
  assert.equal(empreinteMigration(contenu), EMPREINTE_0001);
  // Variantes construites à partir d'une base LF explicite : convertir un
  // texte déjà en CRLF produirait « \r\r\n », qui n'est pas une fin de ligne
  // Windows (cause de l'échec du run CI n° 65 sous Windows).
  const lf = contenu.replace(/\r\n/g, "\n");
  const crlf = lf.replace(/\n/g, "\r\n");
  assert.ok(!lf.includes("\r") && crlf.split("\r\n").length === lf.split("\n").length, "variantes LF et CRLF bien formées");
  assert.equal(empreinteMigration(lf), EMPREINTE_0001, "LF");
  assert.equal(empreinteMigration(crlf), EMPREINTE_0001, "CRLF (Windows) = LF");
  assert.equal(empreinteMigration(lf), crypto.createHash("sha256").update(lf).digest("hex"), "SHA-256 du texte LF en UTF-8");
  // Un retour chariot isolé n'est pas une fin de ligne : il change l'empreinte.
  assert.notEqual(empreinteMigration(lf.replace("\n", "\r\r\n")), EMPREINTE_0001);
  assert.notEqual(empreinteMigration(`${contenu} `), empreinteMigration(contenu), "un seul caractère change l'empreinte");
  assert.notEqual(empreinteMigration(contenu.replace("RESTRICT", "CASCADE")), empreinteMigration(contenu));
  assert.match(empreinteMigration(""), /^[0-9a-f]{64}$/);
});

test("D16 — A7 : retour arrière refusé sans identification exacte de la base, avant toute connexion", async () => {
  // Port fermé : si une connexion était tentée, l'erreur serait ECONNREFUSED et non CIBLE.
  const c = lireConfigurationMigrations({ DATABASE_URL: `postgres://u_fictif:${MDP}@127.0.0.1:1/base_test`, DATABASE_CONNECT_TIMEOUT_MS: "10000" });
  assert.equal(identifiantCible(c), "127.0.0.1:1/base_test");
  assert.equal(identifiantCible(lireConfiguration({ DATABASE_URL: `postgres://u:${MDP}@[::1]:5433/b` })), "[::1]:5433/b");
  for (const cible of [undefined, "", "127.0.0.1:1", "127.0.0.1:1/autre_base", "localhost:1/base_test", "127.0.0.1:5432/base_test", " 127.0.0.1:1/base_test"]) {
    await assert.rejects(executerMigrations({ config: c, direction: "down", cible, supprimerDonnees: true, journal: () => {} }), (err) => {
      assert.ok(err instanceof ErreurMigration, err.message);
      assert.equal(err.code, "CIBLE", `cible ${JSON.stringify(cible)}`);
      assert.match(err.message, /attendu : 127\.0\.0\.1:1\/base_test.*Rien n'a été exécuté/);
      assert.ok(!util.inspect(err).includes(MDP));
      return true;
    });
  }
  // Témoin : la bonne cible franchit ce garde-fou et va jusqu'à la connexion (qui échoue ici).
  await assert.rejects(executerMigrations({ config: c, direction: "down", cible: "127.0.0.1:1/base_test", journal: () => {} }), (err) => err.code === "ECONNREFUSED");
  // La montée n'exige pas de cible.
  await assert.rejects(executerMigrations({ config: c, direction: "up", journal: () => {} }), (err) => err.code === "ECONNREFUSED");
});

test("D17 — migrations SQL extraites en LF sur tous les systèmes (.gitattributes), sans BOM", () => {
  // .gitattributes impose eol=lf aux migrations : Windows (core.autocrlf)
  // ne les convertit plus en CRLF. Le SQL envoyé à PostgreSQL (corps des
  // fonctions compris) et l'empreinte sont ainsi identiques octet pour octet
  // sous Linux, macOS et Windows.
  const attributs = fs.readFileSync(path.join(racine, ".gitattributes"), "utf8").split(/\r?\n/).map((l) => l.trim());
  assert.ok(attributs.includes("migrations/*.sql text eol=lf"), ".gitattributes : migrations/*.sql text eol=lf");
  for (const nom of fs.readdirSync(DOSSIER_MIGRATIONS).filter((n) => n.endsWith(".sql"))) {
    const octets = fs.readFileSync(path.join(DOSSIER_MIGRATIONS, nom));
    assert.ok(!(octets[0] === 0xef && octets[1] === 0xbb && octets[2] === 0xbf), `${nom} : pas de BOM UTF-8`);
    assert.equal(octets.indexOf(0x0d), -1, `${nom} : aucun retour chariot (fichier extrait en LF)`);
    assert.equal(Buffer.from(octets.toString("utf8"), "utf8").compare(octets), 0, `${nom} : UTF-8 valide`);
  }
});
