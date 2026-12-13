// Connexion PostgreSQL de JURGENITA 2.0 (J2.0-01A).
//
// Ce module n'est utilisé par AUCUNE route de l'application actuelle : les
// données opérationnelles restent dans le stockage JSON (src/store.js).
// Il sert de socle aux lots suivants et aux commandes de migration.
//
// Principes :
// - configuration par DATABASE_URL (+ quelques réglages DATABASE_*) ;
// - sans DATABASE_URL, rien ne se passe : aucune connexion, aucune erreur au
//   chargement, et le pilote `pg` n'est même pas chargé ;
// - connexion paresseuse : le pool n'est créé qu'au premier besoin ;
// - délais bornés (connexion, requête, inactivité) ;
// - TLS vérifié par défaut hors de la machine locale, jamais affaibli par un
//   paramètre de l'adresse (sslmode=require est traité comme verify-full) ;
// - l'adresse de connexion et le mot de passe ne sont jamais écrits dans un
//   journal ni dans un message d'erreur produit par ce module.
import fs from "node:fs";
import { z } from "zod";

const MASQUE = "[masqué]";

// Bornes et valeurs par défaut des réglages.
const DEFAUTS = Object.freeze({
  poolMax: 10,
  connectTimeoutMs: 5000,
  statementTimeoutMs: 30000,
  idleTimeoutMs: 10000,
  // Migrations : pas de limite de durée par défaut (opérations longues),
  // mais attente de verrou bornée pour ne pas bloquer l'application.
  migrationStatementTimeoutMs: 0,
  migrationLockTimeoutMs: 10000,
});

const MODES_TLS = ["disable", "require", "verify-full"];
// Secrets des configurations lues, hors des objets eux-mêmes.
const SECRETS = new WeakMap();
const HOTES_LOCAUX = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);

export class ErreurConfigurationBase extends Error {
  constructor(message) {
    super(message);
    this.name = "ErreurConfigurationBase";
  }
}

export class ErreurBase extends Error {
  constructor(message, { code } = {}) {
    super(message);
    this.name = "ErreurBase";
    if (code) this.code = code;
  }
}

// --- Masquage -------------------------------------------------------------

// Masque le mot de passe d'une adresse postgres://utilisateur:motdepasse@hôte,
// et toute valeur sensible connue (mot de passe, adresse complète).
export function masquerTexte(texte, sensibles = []) {
  let sortie = String(texte);
  const valeurs = [...new Set(sensibles.filter((v) => typeof v === "string" && v.length > 0))]
    .sort((a, b) => b.length - a.length);
  for (const v of valeurs) {
    sortie = sortie.split(v).join(MASQUE);
    // Le mot de passe peut aussi apparaître encodé dans une adresse.
    const encode = encodeURIComponent(v);
    if (encode !== v) sortie = sortie.split(encode).join(MASQUE);
  }
  return sortie.replace(/\b(postgres(?:ql)?:\/\/)([^:@\s/]*):([^@\s]*)@/gi, `$1$2:${MASQUE}@`);
}

// --- Lecture et validation de la configuration -------------------------------

const entier = (nom, min, max, defaut) => z
  .string()
  .trim()
  .optional()
  .transform((v, ctx) => {
    if (v === undefined || v === "") return defaut;
    if (!/^\d+$/.test(v)) {
      ctx.addIssue({ code: "custom", message: `${nom} doit être un nombre entier.` });
      return z.NEVER;
    }
    const n = Number(v);
    if (n < min || n > max) {
      ctx.addIssue({ code: "custom", message: `${nom} doit être compris entre ${min} et ${max}.` });
      return z.NEVER;
    }
    return n;
  });

const schemaReglages = z.object({
  DATABASE_POOL_MAX: entier("DATABASE_POOL_MAX", 1, 100, DEFAUTS.poolMax),
  DATABASE_CONNECT_TIMEOUT_MS: entier("DATABASE_CONNECT_TIMEOUT_MS", 100, 60000, DEFAUTS.connectTimeoutMs),
  DATABASE_STATEMENT_TIMEOUT_MS: entier("DATABASE_STATEMENT_TIMEOUT_MS", 100, 600000, DEFAUTS.statementTimeoutMs),
  DATABASE_SSL: z.string().trim().toLowerCase().optional()
    .refine((v) => v === undefined || v === "" || MODES_TLS.includes(v), {
      message: `DATABASE_SSL doit valoir ${MODES_TLS.join(", ")}.`,
    }),
  DATABASE_SSL_CA_FILE: z.string().trim().optional(),
});

const schemaMigration = z.object({
  DATABASE_MIGRATION_STATEMENT_TIMEOUT_MS: entier("DATABASE_MIGRATION_STATEMENT_TIMEOUT_MS", 0, 86400000, DEFAUTS.migrationStatementTimeoutMs),
  DATABASE_MIGRATION_LOCK_TIMEOUT_MS: entier("DATABASE_MIGRATION_LOCK_TIMEOUT_MS", 100, 600000, DEFAUTS.migrationLockTimeoutMs),
});

function analyserAdresse(brute) {
  let url;
  try {
    url = new URL(brute);
  } catch {
    // Ne jamais recopier la valeur : elle peut contenir le mot de passe.
    throw new ErreurConfigurationBase("DATABASE_URL n'est pas une adresse valide (forme attendue : postgres://utilisateur:motdepasse@hôte:5432/base).");
  }
  if (url.protocol !== "postgres:" && url.protocol !== "postgresql:") {
    throw new ErreurConfigurationBase("DATABASE_URL doit commencer par postgres:// ou postgresql://.");
  }
  if (!url.hostname) throw new ErreurConfigurationBase("DATABASE_URL doit indiquer un hôte.");
  if (url.hash) throw new ErreurConfigurationBase("DATABASE_URL ne doit pas contenir de fragment (#…).");
  const parametres = analyserParametres(url);
  let base;
  let utilisateur;
  let motDePasse;
  try {
    base = decodeURIComponent(url.pathname.replace(/^\//, ""));
    utilisateur = decodeURIComponent(url.username);
    motDePasse = decodeURIComponent(url.password);
  } catch {
    throw new ErreurConfigurationBase("DATABASE_URL contient un encodage invalide (%…).");
  }
  if (!base || base.includes("/")) throw new ErreurConfigurationBase("DATABASE_URL doit indiquer un nom de base (…/nom_de_la_base).");
  if (!utilisateur) throw new ErreurConfigurationBase("DATABASE_URL doit indiquer un utilisateur.");
  const port = url.port ? Number(url.port) : 5432;
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new ErreurConfigurationBase("Le port de DATABASE_URL est invalide.");
  const hote = url.hostname.replace(/^\[(.*)\]$/, "$1");
  return { hote, port, base, utilisateur, motDePasse: motDePasse || undefined, parametres };
}

// Paramètres d'adresse acceptés (ceux que fournissent les hébergeurs cloud).
// Tout autre paramètre est refusé : il pourrait modifier la connexion
// (hôte, socket, options de session…) à l'insu des réglages DATABASE_*.
// Seuls les NOMS des paramètres apparaissent dans les messages d'erreur.
const PARAMETRES_ADRESSE = {
  sslmode: ["disable", "allow", "prefer", "require", "verify-ca", "verify-full"],
  channel_binding: ["disable", "prefer", "require"],
  sslrootcert: ["system"],
};

// Paramètres libpq connus mais refusés ici (cités dans les messages).
const PARAMETRES_CONNUS = new Set([
  "host", "hostaddr", "port", "dbname", "user", "password", "passfile", "options",
  "application_name", "fallback_application_name", "connect_timeout", "client_encoding",
  "keepalives", "keepalives_idle", "keepalives_interval", "keepalives_count", "tcp_user_timeout",
  "sslcert", "sslkey", "sslpassword", "sslcrl", "sslcrldir", "sslsni", "sslcompression",
  "ssl_min_protocol_version", "ssl_max_protocol_version", "sslnegotiation", "requiressl",
  "gssencmode", "gsslib", "krbsrvname", "service", "target_session_attrs", "load_balance_hosts",
  "replication", "require_auth", "ssl", "uselibpqcompat", "statement_timeout", "search_path",
]);

function analyserParametres(url) {
  const vus = new Map();
  for (const [nom, valeur] of url.searchParams) {
    if (!Object.hasOwn(PARAMETRES_ADRESSE, nom)) {
      // Le nom n'est cité que s'il s'agit d'un paramètre PostgreSQL connu :
      // une adresse mal encodée pourrait sinon faire apparaître un morceau
      // du mot de passe comme « nom de paramètre ».
      const cite = PARAMETRES_CONNUS.has(nom) ? nom : "paramètre inconnu";
      throw new ErreurConfigurationBase(`Paramètre non pris en charge dans DATABASE_URL (${cite}). Paramètres acceptés : ${Object.keys(PARAMETRES_ADRESSE).join(", ")} (voir docs/postgresql.md).`);
    }
    if (vus.has(nom)) throw new ErreurConfigurationBase(`Paramètre répété dans DATABASE_URL : ${nom}.`);
    if (!PARAMETRES_ADRESSE[nom].includes(valeur)) {
      const aide = nom === "sslrootcert" ? " Pour un certificat d'autorité, utilisez DATABASE_SSL_CA_FILE." : "";
      throw new ErreurConfigurationBase(`Valeur non prise en charge pour ${nom} dans DATABASE_URL (accepté : ${PARAMETRES_ADRESSE[nom].join(", ")}).${aide}`);
    }
    vus.set(nom, valeur);
  }
  return { sslmode: vus.get("sslmode"), channelBinding: vus.get("channel_binding"), sslrootcert: vus.get("sslrootcert") };
}

// Mode TLS effectif. Règles (docs/postgresql.md, section 3) :
// - DATABASE_SSL, s'il est renseigné, décide ; il ne peut pas contredire un
//   sslmode de l'adresse qui exige plus (verify-ca/verify-full, sslrootcert,
//   ou require face à disable) ;
// - sinon, sslmode=require, verify-ca et verify-full donnent verify-full :
//   le certificat est TOUJOURS vérifié (libpq, avec require, ne le vérifie
//   pas ; JURGENITA ne reprend pas cette faiblesse) ;
// - sslmode=disable n'est accepté que pour la machine locale ;
// - allow, prefer ou absent : disable en local, verify-full ailleurs.
function modeTls({ explicite, parametres, local }) {
  const { sslmode, sslrootcert } = parametres;
  const exigeVerification = sslmode === "verify-ca" || sslmode === "verify-full" || sslrootcert === "system";
  if (explicite) {
    if (exigeVerification && explicite !== "verify-full") {
      throw new ErreurConfigurationBase(`DATABASE_SSL=${explicite} contredit l'adresse, qui exige un certificat vérifié (sslmode=${sslmode ?? "—"}, sslrootcert=${sslrootcert ?? "—"}).`);
    }
    if (sslmode === "require" && explicite === "disable") {
      throw new ErreurConfigurationBase("DATABASE_SSL=disable contredit l'adresse, qui exige le chiffrement (sslmode=require).");
    }
    return explicite;
  }
  if (sslmode === "disable") {
    if (!local) throw new ErreurConfigurationBase("sslmode=disable est refusé pour un hôte distant. Si c'est voulu (réseau privé), indiquez-le explicitement avec DATABASE_SSL=disable.");
    return "disable";
  }
  if (sslmode === "require" || exigeVerification) return "verify-full";
  return local ? "disable" : "verify-full";
}

// Lit la configuration depuis un objet d'environnement (process.env par
// défaut). Renvoie null si DATABASE_URL est absente ou vide : PostgreSQL est
// alors simplement désactivé. Lève ErreurConfigurationBase si la
// configuration est présente mais invalide. Le résultat ne contient pas le
// mot de passe : utiliser decrireConfiguration pour l'afficher.
export function lireConfiguration(env = process.env) {
  const brute = typeof env.DATABASE_URL === "string" ? env.DATABASE_URL.trim() : "";
  if (!brute) return null;
  return construireConfiguration(brute, env, { source: "DATABASE_URL" });
}

// Configuration des MIGRATIONS : DATABASE_MIGRATION_URL si elle est
// renseignée (connexion directe recommandée, voir docs/postgresql.md
// section 4), sinon DATABASE_URL. Délais propres aux migrations :
// DATABASE_MIGRATION_STATEMENT_TIMEOUT_MS (0 = sans limite, par défaut) et
// DATABASE_MIGRATION_LOCK_TIMEOUT_MS (attente de verrou, 10 s par défaut).
export function lireConfigurationMigrations(env = process.env) {
  const dediee = typeof env.DATABASE_MIGRATION_URL === "string" ? env.DATABASE_MIGRATION_URL.trim() : "";
  const brute = dediee || (typeof env.DATABASE_URL === "string" ? env.DATABASE_URL.trim() : "");
  if (!brute) return null;
  const lu = schemaMigration.safeParse({
    DATABASE_MIGRATION_STATEMENT_TIMEOUT_MS: env.DATABASE_MIGRATION_STATEMENT_TIMEOUT_MS,
    DATABASE_MIGRATION_LOCK_TIMEOUT_MS: env.DATABASE_MIGRATION_LOCK_TIMEOUT_MS,
  });
  if (!lu.success) throw new ErreurConfigurationBase(lu.error.issues.map((i) => i.message).join(" "));
  return construireConfiguration(brute, env, {
    source: dediee ? "DATABASE_MIGRATION_URL" : "DATABASE_URL",
    migration: Object.freeze({
      statementTimeoutMs: lu.data.DATABASE_MIGRATION_STATEMENT_TIMEOUT_MS,
      lockTimeoutMs: lu.data.DATABASE_MIGRATION_LOCK_TIMEOUT_MS,
    }),
  });
}

function construireConfiguration(brute, env, { source, migration }) {
  const nomVariable = source;
  let adresse;
  try {
    adresse = analyserAdresse(brute);
  } catch (err) {
    // Les messages parlent de DATABASE_URL ; préciser la variable réelle.
    if (err instanceof ErreurConfigurationBase && nomVariable !== "DATABASE_URL") {
      throw new ErreurConfigurationBase(err.message.replaceAll("DATABASE_URL", nomVariable));
    }
    throw err;
  }
  const lu = schemaReglages.safeParse({
    DATABASE_POOL_MAX: env.DATABASE_POOL_MAX,
    DATABASE_CONNECT_TIMEOUT_MS: env.DATABASE_CONNECT_TIMEOUT_MS,
    DATABASE_STATEMENT_TIMEOUT_MS: env.DATABASE_STATEMENT_TIMEOUT_MS,
    DATABASE_SSL: env.DATABASE_SSL,
    DATABASE_SSL_CA_FILE: env.DATABASE_SSL_CA_FILE,
  });
  if (!lu.success) {
    throw new ErreurConfigurationBase(lu.error.issues.map((i) => i.message).join(" "));
  }
  const r = lu.data;
  const local = HOTES_LOCAUX.has(adresse.hote);
  const tls = modeTls({ explicite: r.DATABASE_SSL || undefined, parametres: adresse.parametres, local });
  const fichierCa = r.DATABASE_SSL_CA_FILE || undefined;
  if (fichierCa && tls !== "verify-full") {
    throw new ErreurConfigurationBase("DATABASE_SSL_CA_FILE n'est utilisable qu'avec DATABASE_SSL=verify-full.");
  }
  if (fichierCa && adresse.parametres.sslrootcert === "system") {
    throw new ErreurConfigurationBase("sslrootcert=system (adresse) et DATABASE_SSL_CA_FILE ne peuvent pas être utilisés ensemble.");
  }
  // Liaison de canal (SCRAM-SHA-256-PLUS) : utilisée si le serveur la
  // propose. Le pilote pg ne permet pas de l'EXIGER : la protection contre
  // l'usurpation du serveur repose sur la vérification du certificat.
  const { channelBinding } = adresse.parametres;
  if (channelBinding === "require" && tls === "disable") {
    throw new ErreurConfigurationBase("channel_binding=require exige une connexion chiffrée (incompatible avec DATABASE_SSL=disable).");
  }
  const liaisonCanal = (channelBinding === "require" || channelBinding === "prefer") && tls !== "disable";

  const { motDePasse, parametres, ...publique } = adresse;
  const config = {
    ...publique,
    source,
    tls,
    fichierCa,
    liaisonCanal,
    poolMax: r.DATABASE_POOL_MAX,
    connectTimeoutMs: r.DATABASE_CONNECT_TIMEOUT_MS,
    statementTimeoutMs: r.DATABASE_STATEMENT_TIMEOUT_MS,
    idleTimeoutMs: DEFAUTS.idleTimeoutMs,
    migration: migration ?? null,
  };
  // Le mot de passe et l'adresse brute ne sont PAS stockés dans l'objet :
  // ni JSON.stringify, ni util.inspect (même avec showHidden, ou %o) ne
  // peuvent les afficher. Ils restent dans une table privée à ce module.
  Object.freeze(config);
  SECRETS.set(config, { motDePasse, sensibles: Object.freeze([brute, motDePasse].filter(Boolean)) });
  return config;
}

// Valeurs sensibles d'une configuration, pour le masquage.
export function valeursSensibles(config) {
  return SECRETS.get(config)?.sensibles ?? [];
}

// Description sûre pour les journaux : jamais de mot de passe ni d'adresse brute.
export function decrireConfiguration(config) {
  if (!config) return "PostgreSQL non configuré (DATABASE_URL absente)";
  const hote = config.hote.includes(":") ? `[${config.hote}]` : config.hote;
  const via = config.source && config.source !== "DATABASE_URL" ? `, via ${config.source}` : "";
  return `${hote}:${config.port}/${config.base} (utilisateur ${config.utilisateur}, TLS ${config.tls}${via})`;
}

function optionsTls(config, lireFichier = fs.readFileSync) {
  if (config.tls === "disable") return false;
  if (config.tls === "require") return { rejectUnauthorized: false };
  // Pas de servername ici : pg l'ajoute lui-même pour un NOM d'hôte (SNI) et
  // ne le met pas pour une adresse IP (RFC 6066). Le certificat est vérifié
  // dans les deux cas (nom ou adresse IP présents dans le certificat).
  const options = { rejectUnauthorized: true };
  if (config.fichierCa) {
    try {
      options.ca = lireFichier(config.fichierCa, "utf8");
    } catch (err) {
      throw new ErreurConfigurationBase(`Certificat d'autorité illisible (DATABASE_SSL_CA_FILE) : ${err.code || "erreur de lecture"}.`);
    }
  }
  return options;
}

// Options passées au pilote pg (Pool ou Client). Pas de connectionString :
// les champs sont fournis séparément, ce qui évite que des paramètres de
// l'adresse supplantent les réglages TLS.
export function optionsPilote(config, { lireFichier } = {}) {
  if (!config) throw new ErreurConfigurationBase("PostgreSQL n'est pas configuré (DATABASE_URL absente).");
  return {
    host: config.hote,
    port: config.port,
    database: config.base,
    user: config.utilisateur,
    password: SECRETS.get(config)?.motDePasse,
    ssl: optionsTls(config, lireFichier),
    enableChannelBinding: config.liaisonCanal,
    max: config.poolMax,
    connectionTimeoutMillis: config.connectTimeoutMs,
    idleTimeoutMillis: config.idleTimeoutMs,
    // Migrations : délais appliqués par SET après la connexion (ouvrirClient),
    // sans délai côté client qui couperait une opération longue.
    ...(config.migration ? {} : {
      statement_timeout: config.statementTimeoutMs,
      query_timeout: config.statementTimeoutMs + 5000,
    }),
    application_name: config.migration ? "jurgenita-migrations" : "jurgenita",
  };
}

// Convertit toute erreur du pilote en ErreurBase au message masqué. Seul le
// code SQLSTATE (ex. 23505 pour un doublon) est conservé tel quel.
export function erreurSure(err, config) {
  const sensibles = config ? valeursSensibles(config) : [];
  const message = masquerTexte(err?.message ?? String(err), sensibles);
  const sortie = new ErreurBase(message, { code: typeof err?.code === "string" ? err.code : undefined });
  if (typeof err?.constraint === "string") sortie.constraint = err.constraint;
  return sortie;
}

// Erreur venant de PostgreSQL (champ severity) ou du réseau (champ syscall).
function estErreurPilote(err) {
  return Boolean(err) && typeof err === "object" && !(err instanceof ErreurBase)
    && (typeof err.severity === "string" || typeof err.syscall === "string");
}

// --- Pool paresseux ----------------------------------------------------------

let etat = { config: undefined, pool: null, creation: null };
let journal = (message) => console.warn(message);

// Pour les tests : remplacer la fonction de journalisation.
export function _definirJournalPourTests(fn) {
  journal = typeof fn === "function" ? fn : (message) => console.warn(message);
}

function configurationCourante() {
  if (etat.config === undefined) etat.config = lireConfiguration();
  return etat.config;
}

export function estConfiguree() {
  return configurationCourante() !== null;
}

async function chargerPilote() {
  const module = await import("pg");
  return module.default ?? module;
}

// Renvoie le pool, en le créant au premier appel. Aucune connexion n'est
// ouverte ici : le pilote ne se connecte qu'à la première requête.
export async function obtenirPool() {
  const config = configurationCourante();
  if (!config) throw new ErreurConfigurationBase("PostgreSQL n'est pas configuré (DATABASE_URL absente).");
  if (etat.pool) return etat.pool;
  if (!etat.creation) {
    etat.creation = (async () => {
      const pg = await chargerPilote();
      const pool = new pg.Pool(optionsPilote(config));
      // Sans ce gestionnaire, une connexion inactive coupée par le serveur
      // ferait planter tout le processus.
      pool.on("error", (err) => {
        journal(`PostgreSQL (${decrireConfiguration(config)}) : connexion inactive interrompue — ${masquerTexte(err?.message ?? err, valeursSensibles(config))}`);
      });
      etat.pool = pool;
      return pool;
    })().finally(() => {
      etat.creation = null;
    });
  }
  return etat.creation;
}

export async function requete(texte, valeurs) {
  const pool = await obtenirPool();
  try {
    return await pool.query(texte, valeurs);
  } catch (err) {
    throw erreurSure(err, etat.config);
  }
}

// Exécute fn(client) dans une transaction. ROLLBACK en cas d'erreur, et la
// connexion est toujours rendue au pool.
export async function transaction(fn) {
  const pool = await obtenirPool();
  let client;
  try {
    client = await pool.connect();
  } catch (err) {
    throw erreurSure(err, etat.config);
  }
  let detruire = false;
  try {
    await client.query("BEGIN");
    const resultat = await fn(client);
    const fin = await client.query("COMMIT");
    // Si une requête a échoué dans fn et que l'erreur a été absorbée,
    // PostgreSQL répond « ROLLBACK » au COMMIT, sans erreur : tout a été
    // annulé. Ne jamais l'annoncer comme un succès.
    if (fin.command !== "COMMIT") {
      throw new ErreurBase("Transaction annulée par PostgreSQL : une requête a échoué pendant la transaction (erreur absorbée). Rien n'a été enregistré.", { code: "25P02" });
    }
    return resultat;
  } catch (err) {
    try {
      await client.query("ROLLBACK");
    } catch {
      // Connexion inutilisable : elle sera détruite au lieu d'être réutilisée.
      detruire = true;
    }
    // Erreurs du pilote ou du réseau : message masqué. Erreurs de
    // l'application (levées par fn) : transmises telles quelles.
    throw estErreurPilote(err) ? erreurSure(err, etat.config) : err;
  } finally {
    client.release(detruire);
  }
}

// Ouvre un client isolé (hors pool), par exemple pour les migrations. Le
// demandeur doit appeler client.end().
export async function ouvrirClient(config = configurationCourante()) {
  if (!config) throw new ErreurConfigurationBase("PostgreSQL n'est pas configuré (DATABASE_URL absente).");
  const pg = await chargerPilote();
  const client = new pg.Client(optionsPilote(config));
  client.on("error", (err) => {
    journal(`PostgreSQL (${decrireConfiguration(config)}) : connexion interrompue — ${masquerTexte(err?.message ?? err, valeursSensibles(config))}`);
  });
  try {
    await client.connect();
    if (config.migration) {
      await client.query("SELECT set_config('statement_timeout', $1, false), set_config('lock_timeout', $2, false)", [
        String(config.migration.statementTimeoutMs),
        String(config.migration.lockTimeoutMs),
      ]);
    }
  } catch (err) {
    await client.end().catch(() => {});
    throw erreurSure(err, config);
  }
  return client;
}

// Ferme proprement le pool (idempotent). Après fermeture, un nouvel appel
// relit la configuration et recrée un pool si nécessaire.
export async function fermer() {
  const enCours = etat.creation;
  const pool = etat.pool ?? (enCours ? await enCours.catch(() => null) : null);
  etat = { config: undefined, pool: null, creation: null };
  if (pool) await pool.end();
}

// Pour les tests : état interne observable sans exposer le pool.
export function _etatPourTests() {
  return { configLue: etat.config !== undefined, poolCree: etat.pool !== null };
}
