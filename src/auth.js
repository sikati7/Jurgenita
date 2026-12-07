// Authentification de l'administrateur (Lot 2b-1, V-01/V-16).
//
// - Un seul administrateur, identifié par un secret aléatoire de 32 octets.
//   Seule son empreinte scrypt (sel aléatoire de 16 octets, N=32768, r=8, p=1)
//   est enregistrée, dans `admin.json` (dossier des secrets). Le secret en
//   clair n'est jamais écrit dans ce fichier, ni affiché, ni journalisé.
// - Première installation : commande locale explicite
//   `node scripts/admin.mjs initialiser`. Le secret est remis dans
//   `admin-premier-acces.txt` (dossier des secrets, lisible par vous seul),
//   supprimé après la première connexion réussie ; seul son chemin est affiché.
// - Le serveur ne crée, ne régénère et ne remplace JAMAIS le secret : la
//   rotation et la récupération passent par la commande locale
//   `node scripts/admin.mjs nouveau-secret` (accès au disque requis). Un
//   marqueur d'installation hors de data/ (voir plus bas) rend toute
//   disparition de admin.json, du dossier des secrets ou de data/ détectable.
// - Sessions : identifiant aléatoire de 32 octets remis dans un cookie ; seule
//   son empreinte SHA-256 est gardée, en mémoire uniquement (perdue au
//   redémarrage). Expiration après 12 h d'inactivité et au plus tard 7 jours.
//   Une rotation du secret invalide toutes les sessions (« génération »).
// - Tentatives : temporisation progressive par client après 5 échecs
//   (1 s, puis le double à chaque échec, jusqu'à 15 min) ; au plus 4
//   vérifications simultanées (scrypt coûte 32 Mo de mémoire par calcul) et une
//   réserve commune rechargée en continu contre les attaques distribuées, sans
//   blocage global prolongé ; les clients déjà connectés gardent la priorité.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomBytes, scrypt as scryptCb, createHash, timingSafeEqual } from "node:crypto";
import { secretsRoot, backupsDir } from "./secret-dir.js";
import { DATA_DIR, runtimeDir, dedans } from "./runtime-dir.js";
import { writeJsonAtomic, TEMP_SUFFIX } from "./atomic-file.js";

export const SCRYPT = { N: 32768, r: 8, p: 1, longueur: 32 };
const MAXMEM = 128 * 1024 * 1024;
export const INACTIVITE_MS = 12 * 3600_000;
export const DUREE_MAX_MS = 7 * 24 * 3600_000;
export const NOM_COOKIE = "jurgenita_session";
export const NOM_COOKIE_HTTPS = "__Host-jurgenita_session";
const MAX_SESSIONS = 100;

export const fichierAdmin = () => path.join(secretsRoot(), "admin.json");
export const fichierPremierAcces = () => path.join(secretsRoot(), "admin-premier-acces.txt");
// ---------------------------------------------------------------------------
// Marqueur d'installation (externe, TOUJOURS hors de data/)
// ---------------------------------------------------------------------------
// Le serveur ne crée JAMAIS d'administrateur : il ne peut pas distinguer une
// installation neuve d'une installation dont les fichiers ont disparu. La
// première installation se fait par une commande locale explicite
// (`node scripts/admin.mjs initialiser`), la récupération par
// `node scripts/admin.mjs nouveau-secret`.
//
// Le marqueur lie le dossier des secrets à son installation : il contient un
// identifiant d'installation aléatoire, aussi enregistré dans admin.json. Il
// est placé hors de data/ pour survivre à la suppression de admin.json, du
// dossier des secrets ou de data/ entier :
// - JURGENITA_MARQUEUR_ADMIN (chemin d'un fichier), s'il est défini ;
// - sinon le dossier d'état du compte : $XDG_STATE_HOME/jurgenita, sinon
//   ~/.local/state/jurgenita (Linux), ~/Library/Application Support/Jurgenita
//   (macOS), %LOCALAPPDATA%\Jurgenita (Windows) ; un fichier par dossier des
//   secrets (empreinte de son chemin).
// Il ne contient aucun secret. Absent, illisible, corrompu, lien, d'une autre
// installation ou situé dans data/ : refus.
//
// Anciens marqueurs (versions de développement du Lot 2b-1) : ils ne servent
// plus qu'à REFUSER une installation sans admin.json (jamais de migration
// automatique dans ce cas).
export const anciensMarqueurs = () => [path.join(secretsRoot(), "admin-installation.json"), path.join(path.dirname(secretsRoot()), `.${path.basename(secretsRoot())}.admin-initialise`)];

function dossierEtat() {
  if (process.env.XDG_STATE_HOME) return path.join(path.resolve(process.env.XDG_STATE_HOME), "jurgenita");
  let maison = "";
  try { maison = os.homedir(); } catch { /* aucun dossier personnel */ }
  if (process.platform === "win32") return process.env.LOCALAPPDATA ? path.join(path.resolve(process.env.LOCALAPPDATA), "Jurgenita") : null;
  if (!maison) return null;
  return process.platform === "darwin" ? path.join(maison, "Library", "Application Support", "Jurgenita") : path.join(maison, ".local", "state", "jurgenita");
}

// Chemin du marqueur, ou ConfigurationAdminError si aucun emplacement valable.
export function fichierMarqueur() {
  const explicite = String(process.env.JURGENITA_MARQUEUR_ADMIN || "").trim();
  let f;
  if (explicite) f = path.resolve(explicite);
  else {
    const d = dossierEtat();
    if (!d) throw new ConfigurationAdminError("aucun emplacement pour le marqueur d'installation (dossier personnel introuvable) : définissez JURGENITA_MARQUEUR_ADMIN, hors de data/ (CONNEXIONS.md, section 10).");
    f = path.join(d, `installation-${createHash("sha256").update(secretsRoot()).digest("hex").slice(0, 24)}.json`);
  }
  // Indépendant de data/ : jamais dans data/, le dossier des secrets, le dossier
  // d'exécution ni les sauvegardes de droits (qui peuvent disparaître avec eux).
  for (const [nom, zone] of [["data/", DATA_DIR], ["le dossier des secrets", secretsRoot()], ["le dossier d'exécution", runtimeDir()], ["les sauvegardes de droits", backupsDir()]]) {
    if (dedans(zone, f)) throw new ConfigurationAdminError(`le marqueur d'installation (${f}) ne doit pas être dans ${nom} : il doit survivre à sa suppression. Choisissez un autre JURGENITA_MARQUEUR_ADMIN (CONNEXIONS.md, section 10).`);
  }
  return f;
}

const FORMAT_INSTALLATION = /^[0-9a-f]{32}$/;
const nouvelleInstallation = () => randomBytes(16).toString("hex");

// État du marqueur : { etat: "absent" | "valide" | "invalide" | "inaccessible", fichier, installation?, detail? }.
export function lireMarqueur() {
  const fichier = fichierMarqueur();
  let st;
  try { st = fs.lstatSync(fichier); } catch (err) {
    return err.code === "ENOENT" ? { etat: "absent", fichier } : { etat: "inaccessible", fichier, detail: err.code || "erreur" };
  }
  if (!st.isFile()) return { etat: "invalide", fichier, detail: st.isSymbolicLink() ? "lien symbolique" : "pas un fichier" };
  let texte;
  try { texte = fs.readFileSync(fichier, "utf8"); } catch (err) { return { etat: "inaccessible", fichier, detail: err.code || "erreur" }; }
  let v;
  try { v = JSON.parse(texte); } catch { return { etat: "invalide", fichier, detail: "contenu illisible" }; }
  if (!v || v.version !== 2 || typeof v.installation !== "string" || !FORMAT_INSTALLATION.test(v.installation) || typeof v.dossier_secrets !== "string") {
    return { etat: "invalide", fichier, detail: "format inattendu" };
  }
  if (path.resolve(v.dossier_secrets) !== secretsRoot()) return { etat: "invalide", fichier, detail: `concerne un autre dossier des secrets (${v.dossier_secrets})` };
  return { etat: "valide", fichier, installation: v.installation };
}

// Écrit le marqueur (dossier 700, fichier 600). `exclusif` : échoue s'il existe.
function ecrireMarqueur(installation, { exclusif }) {
  const fichier = fichierMarqueur();
  try { fs.mkdirSync(path.dirname(fichier), { recursive: true, mode: 0o700 }); } catch (err) {
    throw new ConfigurationAdminError(`dossier du marqueur d'installation impossible à créer (${path.dirname(fichier)} : ${err.code || err.message}). Vérifiez JURGENITA_MARQUEUR_ADMIN et les droits ; rien n'a été remplacé.`);
  }
  const contenu = { version: 2, installation, dossier_secrets: secretsRoot(), cree_le: new Date().toISOString(), note: "Marqueur d'installation de Jurgenita : aucun secret. Ne pas supprimer ; récupération : node scripts/admin.mjs nouveau-secret." };
  if (exclusif) ecrireExclusif(fichier, `${JSON.stringify(contenu, null, 2)}\n`);
  else writeJsonAtomic(fichier, contenu);
  if (process.platform !== "win32") fs.chmodSync(fichier, 0o600);
  return fichier;
}

const RECUPERATION = "Récupération : node scripts/admin.mjs nouveau-secret.";

// Secret : 32 octets en base64url (43 caractères).
const nouveauSecret = () => randomBytes(32).toString("base64url");

export class ConfigurationAdminError extends Error {
  constructor(message) {
    super(message);
    this.name = "ConfigurationAdminError";
  }
}

function scrypt(secret, sel, { N, r, p, longueur }) {
  return new Promise((resolve, reject) => {
    scryptCb(String(secret).normalize("NFC"), sel, longueur, { N, r, p, maxmem: MAXMEM }, (err, cle) => (err ? reject(err) : resolve(cle)));
  });
}

async function empreinteAdmin(secret, installation) {
  const sel = randomBytes(16);
  const cle = await scrypt(secret, sel, SCRYPT);
  return {
    version: 1,
    algorithme: "scrypt",
    N: SCRYPT.N, r: SCRYPT.r, p: SCRYPT.p,
    sel: sel.toString("base64"),
    empreinte: cle.toString("base64"),
    // Change à chaque rotation : toutes les sessions antérieures deviennent invalides.
    generation: randomBytes(16).toString("hex"),
    cree_le: new Date().toISOString(),
    // Lie admin.json à son marqueur d'installation (hors de data/).
    installation,
  };
}

// Lecture stricte : tout écart est une configuration invalide (jamais réparée en silence).
export function lireAdmin(fichier = fichierAdmin()) {
  let texte;
  try { texte = fs.readFileSync(fichier, "utf8"); } catch (err) {
    if (err.code === "ENOENT") return null;
    throw new ConfigurationAdminError(`${path.basename(fichier)} illisible (${err.code || "erreur"}).`);
  }
  let v;
  try { v = JSON.parse(texte); } catch { throw new ConfigurationAdminError(`${path.basename(fichier)} n'est pas un JSON valide.`); }
  const ok = v && typeof v === "object" && v.version === 1 && v.algorithme === "scrypt"
    && Number.isInteger(v.N) && v.N >= 16384 && v.N <= 1048576 && (v.N & (v.N - 1)) === 0
    && Number.isInteger(v.r) && v.r >= 1 && v.r <= 32 && Number.isInteger(v.p) && v.p >= 1 && v.p <= 16
    && typeof v.sel === "string" && Buffer.from(v.sel, "base64").length >= 16
    && typeof v.empreinte === "string" && Buffer.from(v.empreinte, "base64").length >= 32
    && typeof v.generation === "string" && /^[0-9a-f]{32}$/.test(v.generation)
    && (v.installation === undefined || (typeof v.installation === "string" && /^[0-9a-f]{32}$/.test(v.installation)));
  if (!ok) throw new ConfigurationAdminError(`${path.basename(fichier)} a un format inattendu.`);
  return v;
}

// Vérification à temps constant du secret proposé.
export async function verifierSecret(propose, admin) {
  if (typeof propose !== "string" || !admin) return false;
  const attendu = Buffer.from(admin.empreinte, "base64");
  const cle = await scrypt(propose.trim(), Buffer.from(admin.sel, "base64"), { N: admin.N, r: admin.r, p: admin.p, longueur: attendu.length });
  return timingSafeEqual(cle, attendu);
}

// Création exclusive : jamais d'écrasement d'un fichier existant.
function ecrireExclusif(fichier, contenu) {
  const fd = fs.openSync(fichier, "wx", 0o600);
  try {
    fs.writeFileSync(fd, contenu, "utf8");
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

// Écriture atomique ET exclusive de admin.json : fichier temporaire complet,
// puis lien vers le nom final (échoue si le fichier existe déjà).
function creerAdminExclusif(fichier, valeur) {
  const temp = path.join(path.dirname(fichier), `.${path.basename(fichier)}.${randomBytes(6).toString("hex")}${TEMP_SUFFIX}`);
  ecrireExclusif(temp, JSON.stringify(valeur, null, 2));
  try {
    fs.linkSync(temp, fichier);
  } catch (err) {
    if (err.code === "EEXIST") throw new ConfigurationAdminError(`${path.basename(fichier)} existe déjà : il n'est jamais écrasé.`);
    if (!["EPERM", "ENOTSUP", "ENOSYS", "EXDEV"].includes(err.code)) throw err;
    // Système de fichiers sans liens physiques : création exclusive directe.
    ecrireExclusif(fichier, JSON.stringify(valeur, null, 2));
  } finally {
    fs.rmSync(temp, { force: true });
  }
}

// Au démarrage du serveur, après la protection du dossier des secrets. Ne crée
// JAMAIS d'administrateur. Renvoie { premierAcces, avertissements } ou lève
// ConfigurationAdminError (démarrage refusé, rien n'est créé ni remplacé).
// - admin.json valide + marqueur valide de la même installation : démarrage ;
// - admin.json valide sans identifiant d'installation (créé avant le marqueur
//   externe) et marqueur absent : MIGRATION — marqueur établi d'abord, puis
//   identifiant ajouté à admin.json ; échec → refus ;
// - admin.json valide avec identifiant, marqueur absent : refus (marqueur perdu) ;
// - marqueur illisible, corrompu, d'une autre installation : refus ;
// - admin.json absent : refus dans tous les cas (disparition, ou installation
//   jamais initialisée : initialisation explicite).
export async function initialiserAdmin() {
  const fichier = fichierAdmin();
  const initial = fichierPremierAcces();
  let admin;
  try { admin = lireAdmin(fichier); } catch (err) {
    if (err instanceof ConfigurationAdminError) throw new ConfigurationAdminError(`${err.message} Fichier conservé tel quel ; aucun nouveau secret n'est créé automatiquement. ${RECUPERATION}`);
    throw err;
  }
  const marqueur = lireMarqueur();
  const avertissements = [];
  if (!admin) {
    const anciens = anciensMarqueurs().filter((f) => { try { fs.lstatSync(f); return true; } catch { return false; } });
    if (marqueur.etat !== "absent" || anciens.length) {
      throw new ConfigurationAdminError(`${path.basename(fichier)} a disparu alors que Jurgenita a déjà été initialisée (marqueur : ${marqueur.etat !== "absent" ? marqueur.fichier : anciens[0]}) : aucun nouveau secret n'est créé automatiquement. ${RECUPERATION}`);
    }
    throw new ConfigurationAdminError(`aucun secret administrateur (${fichier}). Jurgenita ne crée jamais d'administrateur automatiquement, car elle ne peut pas distinguer une installation neuve d'une installation dont les fichiers ont disparu. Première installation : node scripts/admin.mjs initialiser. Installation existante dont les fichiers ont disparu : ${RECUPERATION}`);
  }
  if (marqueur.etat === "inaccessible") throw new ConfigurationAdminError(`marqueur d'installation illisible (${marqueur.fichier} : ${marqueur.detail}) : état incertain, démarrage refusé.`);
  if (marqueur.etat === "invalide") throw new ConfigurationAdminError(`marqueur d'installation invalide (${marqueur.fichier} : ${marqueur.detail}) : état incertain, démarrage refusé. ${RECUPERATION}`);
  if (marqueur.etat === "valide") {
    if (admin.installation === marqueur.installation) return { premierAcces: fs.existsSync(initial) ? initial : null, generation: admin.generation, avertissements };
    if (admin.installation) throw new ConfigurationAdminError(`le marqueur d'installation (${marqueur.fichier}) appartient à une autre installation que ${path.basename(fichier)} : état incertain, démarrage refusé. ${RECUPERATION}`);
    // Migration interrompue après l'écriture du marqueur : identifiant reporté dans admin.json.
    writeJsonAtomic(fichier, { ...admin, installation: marqueur.installation });
    avertissements.push(`Migration terminée : ${path.basename(fichier)} est lié au marqueur d'installation ${marqueur.fichier}.`);
    return { premierAcces: fs.existsSync(initial) ? initial : null, generation: admin.generation, avertissements };
  }
  // Marqueur absent.
  if (admin.installation) {
    throw new ConfigurationAdminError(`marqueur d'installation absent (${marqueur.fichier}) alors que ${path.basename(fichier)} y est lié : état incertain, démarrage refusé. ${RECUPERATION}`);
  }
  // Migration d'une installation antérieure au marqueur externe : marqueur d'abord.
  const installation = nouvelleInstallation();
  try { ecrireMarqueur(installation, { exclusif: true }); } catch (err) {
    throw new ConfigurationAdminError(`migration impossible : marqueur d'installation non créé (${marqueur.fichier} : ${err.code || "erreur"}). Rendez cet emplacement inscriptible ou choisissez-en un avec JURGENITA_MARQUEUR_ADMIN, hors de data/ (CONNEXIONS.md, section 10).`);
  }
  writeJsonAtomic(fichier, { ...admin, installation });
  avertissements.push(`Migration : marqueur d'installation établi dans ${marqueur.fichier} (hors de data/). Ne le supprimez pas.`);
  return { premierAcces: fs.existsSync(initial) ? initial : null, generation: admin.generation, avertissements };
}

// Première installation (commande locale explicite `initialiser`). Refusée dès
// qu'il existe la moindre trace d'une installation (admin.json, fichier du
// premier accès, marqueur actuel ou ancien) : dans ce cas, c'est
// `nouveau-secret` qui s'applique. Ordre : marqueur (exclusif), fichier du
// premier accès, puis admin.json (exclusif). Renvoie { premierAcces, marqueur }.
export class DejaInitialiseeError extends ConfigurationAdminError {}
export async function initialiserInstallation() {
  const fichier = fichierAdmin();
  const initial = fichierPremierAcces();
  const marqueur = lireMarqueur();
  let admin = null;
  try { admin = lireAdmin(fichier); } catch { admin = "invalide"; }
  if (admin && admin !== "invalide" && marqueur.etat === "valide" && admin.installation === marqueur.installation) {
    throw new DejaInitialiseeError("Jurgenita est déjà initialisée : rien n'est modifié.");
  }
  const traces = [
    admin ? fichier : null,
    fs.existsSync(initial) ? initial : null,
    marqueur.etat !== "absent" ? marqueur.fichier : null,
    ...anciensMarqueurs().filter((f) => { try { fs.lstatSync(f); return true; } catch { return false; } }),
  ].filter(Boolean);
  if (traces.length) {
    throw new ConfigurationAdminError(`une installation existe déjà ou a laissé des traces (${traces.join(", ")}) : initialisation refusée, rien n'est modifié. ${RECUPERATION}`);
  }
  fs.mkdirSync(path.dirname(fichier), { recursive: true, mode: 0o700 });
  const installation = nouvelleInstallation();
  const fichierM = ecrireMarqueur(installation, { exclusif: true });
  const secret = nouveauSecret();
  ecrireExclusif(initial, `${secret}\n`);
  creerAdminExclusif(fichier, await empreinteAdmin(secret, installation));
  return { premierAcces: initial, marqueur: fichierM };
}

// Rotation et récupération (commande locale uniquement) : nouveau secret,
// nouvelle génération (toutes les sessions invalidées), nouvel identifiant
// d'installation et marqueur réécrit, secret remis dans le fichier initial.
// Remplacement explicite, jamais déclenché par le serveur. Le marqueur est
// écrit AVANT admin.json : un échec ne remplace rien ; un arrêt entre les deux
// laisse un état refusé au démarrage, que la commande relancée répare.
export async function changerSecret() {
  const fichier = fichierAdmin();
  const initial = fichierPremierAcces();
  fs.mkdirSync(path.dirname(fichier), { recursive: true, mode: 0o700 });
  const installation = nouvelleInstallation();
  const secret = nouveauSecret();
  const valeur = await empreinteAdmin(secret, installation);
  // Un marqueur illisible n'est jamais écrasé à l'aveugle : refus, rien remplacé.
  const m = lireMarqueur();
  if (m.etat === "inaccessible") throw new ConfigurationAdminError(`marqueur d'installation illisible (${m.fichier} : ${m.detail}). Vérifiez ses droits ou JURGENITA_MARQUEUR_ADMIN ; rien n'a été remplacé.`);
  const fichierM = ecrireMarqueur(installation, { exclusif: false });
  supprimerPremierAcces();
  ecrireExclusif(initial, `${secret}\n`);
  writeJsonAtomic(fichier, valeur);
  return { premierAcces: initial, marqueur: fichierM, generation: valeur.generation };
}

// Suppression du fichier initial : contenu écrasé puis fichier retiré.
// (Sur SSD ou système journalisé, l'écrasement n'est pas garanti physiquement ;
// le fichier n'a de toute façon été lisible que par vous.)
export function supprimerPremierAcces(fichier = fichierPremierAcces()) {
  try {
    const fd = fs.openSync(fichier, "r+");
    try {
      const taille = fs.fstatSync(fd).size;
      if (taille) fs.writeSync(fd, Buffer.alloc(taille), 0, taille, 0);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
  } catch (err) {
    if (err.code === "ENOENT") return false;
  }
  try { fs.rmSync(fichier, { force: true }); } catch { return false; }
  return !fs.existsSync(fichier);
}

// ---------------------------------------------------------------------------
// Génération courante (relue si admin.json change sur le disque : rotation)
// ---------------------------------------------------------------------------
// - fichier modifié (rotation) : relu ; nouvelle génération → sessions invalidées ;
// - fichier disparu, illisible, incohérent ou corrompu : aucune génération →
//   toute session est refusée (et oubliée), aucune connexion possible, rien
//   n'est régénéré. Récupération : node scripts/admin.mjs nouveau-secret.
export function creerSuiviGeneration(fichier = fichierAdmin()) {
  let signature = null;
  let generation = null;
  return () => {
    let st;
    try { st = fs.statSync(fichier); } catch {
      signature = null; generation = null; return null;
    }
    const sig = `${st.ino}:${st.size}:${st.mtimeMs}`;
    if (sig !== signature) {
      try { generation = lireAdmin(fichier)?.generation ?? null; } catch { generation = null; }
      signature = generation ? sig : null;
    }
    return generation;
  };
}

// ---------------------------------------------------------------------------
// Sessions (mémoire uniquement)
// ---------------------------------------------------------------------------
// Empreinte d'un identifiant de session (clé de la table des sessions). Elle
// peut être conservée ailleurs (connexions Google en cours, V-20) sans exposer
// l'identifiant : elle ne permet pas de se présenter comme la session.
export const empreinteSession = (id) => createHash("sha256").update(id).digest("hex");
const FORMAT_SESSION = /^[A-Za-z0-9_-]{43}$/;

export function creerSessions({ maintenant = () => Date.now(), generationCourante, inactiviteMs = INACTIVITE_MS, dureeMaxMs = DUREE_MAX_MS, max = MAX_SESSIONS } = {}) {
  const sessions = new Map();
  return {
    // Toujours un identifiant neuf, généré ici (jamais celui d'un client).
    creer() {
      const generation = generationCourante();
      if (!generation) return null;
      while (sessions.size >= max) sessions.delete(sessions.keys().next().value);
      const id = randomBytes(32).toString("base64url");
      const t = maintenant();
      sessions.set(empreinteSession(id), { cree: t, vu: t, generation });
      return id;
    },
    // Vrai si la session existe et est encore valable (son activité est alors prolongée).
    valider(id) {
      if (typeof id !== "string" || !FORMAT_SESSION.test(id)) return false;
      const cle = empreinteSession(id);
      const s = sessions.get(cle);
      if (!s) return false;
      const t = maintenant();
      const generation = generationCourante();
      if (!generation) { sessions.clear(); return false; }
      if (s.generation !== generation || t - s.vu >= inactiviteMs || t - s.cree >= dureeMaxMs) {
        sessions.delete(cle);
        return false;
      }
      s.vu = t;
      return true;
    },
    // Vrai si la session d'empreinte `cle` existe et est encore valable, SANS
    // prolonger son activité (retour de Google, V-20 : ce n'est pas une
    // action de l'administrateur). Mêmes règles que valider().
    valideParEmpreinte(cle) {
      if (typeof cle !== "string" || !/^[0-9a-f]{64}$/.test(cle)) return false;
      const s = sessions.get(cle);
      if (!s) return false;
      const t = maintenant();
      const generation = generationCourante();
      if (!generation) { sessions.clear(); return false; }
      if (s.generation !== generation || t - s.vu >= inactiviteMs || t - s.cree >= dureeMaxMs) {
        sessions.delete(cle);
        return false;
      }
      return true;
    },
    supprimer(id) {
      if (typeof id === "string") sessions.delete(empreinteSession(id));
    },
    vider() { sessions.clear(); },
    get taille() { return sessions.size; },
  };
}

// ---------------------------------------------------------------------------
// Limitation des tentatives de connexion
//
// Équilibre entre protection de scrypt (32 Mo et ~0,1 s par calcul) et
// disponibilité de la connexion administrateur :
// - par client : temporisation progressive après 5 échecs (1 s, puis le
//   double à chaque échec, jusqu'à 15 min) ; refus immédiat, avant même la
//   lecture de la requête ;
// - calculs simultanés : au plus 4, plus 1 place réservée aux clients connus ;
// - ressources globales : réserve de calculs scrypt (30, rechargée de 60 par
//   minute). Un client ayant des échecs récents ne peut puiser que dans la
//   part au-delà des 10 dernières unités : ces 10 unités restent aux clients
//   sans échec ; l'attente est de quelques secondes, JAMAIS un blocage global
//   prolongé (aucun plafond d'échecs qui fermerait la porte à tous) ;
// - attaques distribuées : chaque adresse est temporisée séparément et la
//   réserve globale borne le coût total (au plus ~60 calculs/min hors clients
//   connus) ;
// - clients connus : une adresse qui s'est connectée avec succès dans les
//   30 derniers jours (mémoire seulement) n'est jamais freinée par la réserve
//   globale ; elle reste soumise à sa propre temporisation.
export function creerLimiteur({
  maintenant = () => Date.now(),
  seuil = 5, baseMs = 1000, maxMs = 15 * 60_000,
  oubliMs = 24 * 3600_000,
  simultanesMax = 4, simultanesReserves = 1,
  jetonsMax = 30, jetonsParMinute = 60, reserve = 10,
  connusMs = 30 * 24 * 3600_000, maxConnus = 100,
  maxClients = 10_000,
} = {}) {
  const clients = new Map(); // clé → { echecs, bloqueJusqua, dernier }
  const connus = new Map(); // clé → date du dernier succès
  let jetons = jetonsMax;
  let majJetons = maintenant();
  let enCours = 0;

  const attente = (ms) => Math.max(1, Math.ceil(ms / 1000));
  const purger = (t) => {
    for (const [cle, c] of clients) if (t - c.dernier >= oubliMs && c.bloqueJusqua <= t) clients.delete(cle);
    for (const [cle, d] of connus) if (t - d >= connusMs) connus.delete(cle);
  };
  const recharger = (t) => {
    jetons = Math.min(jetonsMax, jetons + ((t - majJetons) * jetonsParMinute) / 60_000);
    majJetons = t;
  };
  const bloque = (cle, t) => {
    const c = clients.get(cle);
    return c && c.bloqueJusqua > t ? attente(c.bloqueJusqua - t) : 0;
  };

  return {
    // Contrôle immédiat, avant même de lire la requête : { ok } ou { ok: false, retryAfter }.
    verifier(cle) {
      const t = maintenant();
      purger(t);
      const r = bloque(cle, t);
      return r ? { ok: false, retryAfter: r } : { ok: true };
    },
    // Place pour une vérification du secret (scrypt) : { ok: true, liberer }
    // ou { ok: false, retryAfter } (secondes).
    entrer(cle) {
      const t = maintenant();
      purger(t);
      const r = bloque(cle, t);
      if (r) return { ok: false, retryAfter: r };
      const connu = connus.has(cle);
      if (enCours >= simultanesMax + (connu ? simultanesReserves : 0)) return { ok: false, retryAfter: 1 };
      if (!connu) {
        recharger(t);
        const plancher = clients.get(cle)?.echecs > 0 ? reserve : 0;
        if (jetons - 1 < plancher) return { ok: false, retryAfter: attente(((plancher + 1 - jetons) * 60_000) / jetonsParMinute) };
        jetons -= 1;
      }
      enCours++;
      let libere = false;
      return { ok: true, liberer: () => { if (!libere) { libere = true; enCours--; } } };
    },
    echec(cle) {
      const t = maintenant();
      let c = clients.get(cle);
      if (!c) {
        // Table bornée : les entrées non temporisées partent d'abord.
        if (clients.size >= maxClients) {
          const libre = [...clients].find(([, x]) => x.bloqueJusqua <= t);
          clients.delete(libre ? libre[0] : clients.keys().next().value);
        }
        c = { echecs: 0, bloqueJusqua: 0, dernier: t };
        clients.set(cle, c);
      }
      c.echecs++;
      c.dernier = t;
      if (c.echecs >= seuil) c.bloqueJusqua = t + Math.min(baseMs * 2 ** (c.echecs - seuil), maxMs);
    },
    succes(cle) {
      clients.delete(cle);
      connus.delete(cle);
      while (connus.size >= maxConnus) connus.delete(connus.keys().next().value);
      connus.set(cle, maintenant());
    },
    etat(cle) { return clients.get(cle) ? { ...clients.get(cle) } : null; },
    get jetons() { recharger(maintenant()); return jetons; },
  };
}

// ---------------------------------------------------------------------------
// Cookies
// ---------------------------------------------------------------------------
export function lireCookie(entete, nom) {
  for (const morceau of String(entete || "").split(";")) {
    const i = morceau.indexOf("=");
    if (i < 0) continue;
    if (morceau.slice(0, i).trim() === nom) return morceau.slice(i + 1).trim();
  }
  return null;
}

// `https` : uniquement quand l'adresse publique HTTPS est déclarée par
// configuration ET que la requête vise ce nom (jamais d'après X-Forwarded-Proto).
export function cookieSession(valeur, { https }) {
  const attributs = ["HttpOnly", "SameSite=Strict", "Path=/"];
  if (https) attributs.push("Secure");
  return `${https ? NOM_COOKIE_HTTPS : NOM_COOKIE}=${valeur}; ${attributs.join("; ")}`;
}

export function cookieEffacement({ https }) {
  return cookieSession("", { https }) + "; Max-Age=0";
}
