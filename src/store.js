// Petit magasin de données JSON. Les fichiers de data/ servent de graines ;
// tout ce que Jurgenita modifie (calendrier, notes, brouillons, marques) est
// écrit dans data/runtime/ pour garder les graines intactes.
//
// Données globales (votre boîte mail, votre agenda) : data/<nom>.json
// Données d'une marque : data/brands/<marque>/<nom>.json
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { randomBytes } from "node:crypto";
import { runtimeDir, verifierDossierRuntime, poserMarqueur, MARQUEUR } from "./runtime-dir.js";
import { TEMP_SUFFIX } from "./atomic-file.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const DATA_DIR = path.join(here, "..", "data");
// Surchargeable pour les tests, qui ne doivent pas toucher aux vraies données.
const RUNTIME_DIR = runtimeDir();
export const dossierRuntime = () => RUNTIME_DIR;
export const dossierDonnees = () => DATA_DIR;

// ---------------------------------------------------------------------------
// Maintenance (V-12) : pendant une sauvegarde, une réinitialisation ou une
// restauration, aucune écriture n'est acceptée (409), pour qu'aucune donnée
// ne soit écrite dans un dossier en cours de déplacement.
// ---------------------------------------------------------------------------
let maintenance = null;
export const enMaintenance = () => Boolean(maintenance);
export function debutMaintenance(nom) {
  if (maintenance) throw Object.assign(new Error("Une opération de maintenance est déjà en cours : réessayez dans un instant."), { status: 409 });
  maintenance = { nom, debut: Date.now() };
}
export function finMaintenance() { maintenance = null; }

// Indisponibilité (V-12) : une reprise impossible ou un état incohérent au
// démarrage. Aucune lecture ni écriture : jamais de données d'origine servies
// à la place d'un dossier des données absent ou partiel.
let indisponible = null;
export const indisponibilite = () => indisponible;
export function rendreIndisponible(motif) { indisponible = String(motif); }
const refusIndisponible = () => Object.assign(new Error(`Données indisponibles : ${indisponible}`), { status: 503, retryAfter: 60, indisponible: true });
const refusLecture = () => Object.assign(new Error("Maintenance des données en cours : réessayez dans un instant."), { status: 503, retryAfter: 2, maintenance: true });
const refusMaintenance = () => Object.assign(new Error("Maintenance des données en cours (sauvegarde, réinitialisation ou restauration) : rien n'a été modifié. Réessayez dans un instant."), { status: 409, maintenance: true });

// Ce que contient une marque créée depuis l'interface, avant toute donnée.
const BRAND_DEFAULTS = {
  community: [],
  stats: { periode: "7 derniers jours", plateformes: {}, heures_fortes: {} },
  calendar: [],
  notes: [],
  ads: { periode: "7 derniers jours", devise: "EUR", annonces: [] },
  veille: { mentions: [], concurrents: [], tendances: [] },
};

export function checkBrandId(brand) {
  if (!/^[a-z0-9-]{1,40}$/.test(brand)) throw Object.assign(new Error("Marque inconnue"), { status: 404 });
  return brand;
}

function paths(name, brand) {
  if (!brand) return [path.join(RUNTIME_DIR, `${name}.json`), path.join(DATA_DIR, `${name}.json`)];
  checkBrandId(brand);
  return [path.join(RUNTIME_DIR, "brands", brand, `${name}.json`), path.join(DATA_DIR, "brands", brand, `${name}.json`)];
}

export function read(name, brand) {
  if (indisponible) throw refusIndisponible();
  // Pendant un déplacement, le dossier des données peut être absent : jamais
  // de lecture des données d'origine à sa place.
  if (maintenance && !fs.existsSync(RUNTIME_DIR)) throw refusLecture();
  const [runtime, seed] = paths(name, brand);
  // Un fichier présent mais illisible n'est JAMAIS remplacé par les données
  // d'origine ni par une valeur vide (V-11) : 409 avec un diagnostic.
  const ABSENT = Symbol("absent");
  for (const f of [runtime, seed]) {
    const v = lireJsonStrict(f, ABSENT);
    if (v !== ABSENT) return v;
  }
  if (brand && name in BRAND_DEFAULTS) return structuredClone(BRAND_DEFAULTS[name]);
  throw Object.assign(new Error(`Données introuvables : ${name}`), { status: 404 });
}

export function write(name, value, brand) {
  if (indisponible) throw refusIndisponible();
  if (maintenance) throw refusMaintenance();
  const [runtime] = paths(name, brand);
  // Dossier des données créé ici : il reçoit son marqueur de dossier dédié (V-12).
  if (!fs.existsSync(RUNTIME_DIR)) {
    fs.mkdirSync(RUNTIME_DIR, { recursive: true });
    poserMarqueur(RUNTIME_DIR);
  }
  fs.mkdirSync(path.dirname(runtime), { recursive: true });
  ecrireAtomique(runtime, JSON.stringify(value, null, 2) + "\n");
  return value;
}

// ---------------------------------------------------------------------------
// Fiabilité du stockage (V-11)
// ---------------------------------------------------------------------------

// Chemin lisible pour les messages (relatif au dossier des données ou aux
// données d'origine), sans aucun contenu.
function libelle(file) {
  for (const base of [RUNTIME_DIR, DATA_DIR]) {
    const r = path.relative(base, file);
    if (r && !r.startsWith("..") && !path.isAbsolute(r)) return r.split(path.sep).join("/");
  }
  return path.basename(file);
}

// Lecture stricte d'un fichier JSON : `siAbsent` s'il n'existe pas ; erreur
// 409 s'il existe mais ne peut pas être lu ou analysé. Le message ne contient
// que le chemin, la catégorie, la position et la taille (jamais d'extrait :
// le message brut de JSON.parse en recopie un).
export function lireJsonStrict(file, siAbsent, nom = libelle(file)) {
  let texte;
  try {
    texte = fs.readFileSync(file, "utf8");
  } catch (err) {
    if (err.code === "ENOENT") return siAbsent;
    throw Object.assign(new Error(`Fichier de données illisible : ${nom} (lecture impossible, ${err.code || "erreur inconnue"}). Rien n'a été modifié.`), { status: 409, illisible: true });
  }
  try {
    return JSON.parse(texte);
  } catch (err) {
    const position = /position (\d+)/.exec(String(err.message))?.[1];
    const quoi = texte.trim() === "" ? "fichier vide" : `JSON invalide${position !== undefined ? `, position ${position}` : ""}`;
    // SyntaxError (erreur d'analyse) : un journal d'erreur fatale la résume
    // sans extrait (safe-error.js) ; le statut 409 en fait une erreur prévue.
    throw Object.assign(new SyntaxError(`Fichier de données corrompu : ${nom} (${quoi}, ${Buffer.byteLength(texte)} octets). Rien n'a été modifié : réparez ce fichier ou restaurez une sauvegarde.`), { status: 409, illisible: true });
  }
}

// Fichier temporaire d'une écriture (même dossier, donc même disque : le
// renommage final est atomique). Un temporaire orphelin (arrêt brutal) ne
// fait jamais foi : ignoré à la lecture, exclu des sauvegardes, jamais
// supprimé automatiquement.
export const estTemporaire = (nom) => nom.endsWith(TEMP_SUFFIX);

function fsyncDossier(dossier) {
  if (process.platform === "win32") return; // impossible sous Windows (NTFS journalise le renommage)
  let fd;
  try { fd = fs.openSync(dossier, "r"); fs.fsyncSync(fd); } catch { /* système de fichiers sans fsync de dossier */ } finally { if (fd !== undefined) fs.closeSync(fd); }
}

const attendre = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const VERROU_PASSAGER = new Set(["EPERM", "EACCES", "EBUSY"]);

// Écriture atomique : le fichier contient toujours l'ancienne version complète
// ou la nouvelle. 1. temporaire créé de façon exclusive ; 2. écriture complète
// et fsync ; 3. relecture et comparaison ; 4. renommage (réessayé brièvement
// sous Windows si un antivirus tient le fichier) ; 5. fsync du dossier. En cas
// d'échec avant 4, le fichier cible est intact et seul ce temporaire est retiré.
function ecrireAtomique(cible, texte) {
  const dossier = path.dirname(cible);
  const temp = path.join(dossier, `.${path.basename(cible)}.${randomBytes(6).toString("hex")}${TEMP_SUFFIX}`);
  const octets = Buffer.from(texte, "utf8");
  try {
    const fd = fs.openSync(temp, "wx"); // droits par défaut, comme avant V-11
    try {
      let fait = 0;
      while (fait < octets.length) {
        const n = fs.writeSync(fd, octets, fait, octets.length - fait, fait);
        if (n <= 0) throw new Error("Écriture incomplète");
        fait += n;
      }
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    if (!fs.readFileSync(temp).equals(octets)) throw new Error(`Vérification de l'écriture échouée : ${libelle(cible)} n'a pas été modifié.`);
    for (let essai = 0; ; essai++) {
      try { fs.renameSync(temp, cible); break; } catch (err) {
        if (process.platform !== "win32" || !VERROU_PASSAGER.has(err.code) || essai >= 5) throw err;
        attendre(50 * (essai + 1));
      }
    }
  } catch (err) {
    try { fs.rmSync(temp, { force: true }); } catch { /* temporaire laissé : ignoré et signalé */ }
    throw err;
  }
  fsyncDossier(dossier);
}

// L'identifiant est toujours généré ici, unique dans la liste : un identifiant
// fourni avec l'élément est ignoré (sinon deux éléments pourraient partager le
// même identifiant, et une opération sur l'un toucherait l'autre).
export function append(name, item, brand) {
  const list = read(name, brand);
  let id;
  do id = `${name[0]}${Date.now().toString(36)}${randomBytes(4).toString("hex")}`; while (list.some((x) => x.id === id));
  const withId = { ...item, id };
  list.push(withId);
  write(name, list, brand);
  return withId;
}

// Modifie un élément d'une liste par son identifiant.
export function update(name, id, changes, brand) {
  const list = read(name, brand);
  const item = list.find((x) => x.id === id);
  if (!item) throw Object.assign(new Error("Élément introuvable"), { status: 404 });
  Object.assign(item, changes);
  write(name, list, brand);
  return item;
}

export function remove(name, id, brand) {
  write(name, read(name, brand).filter((x) => x.id !== id), brand);
}

// Effacement complet du dossier des données, réservé aux tests (dossiers
// temporaires). Il n'est exposé par aucune route : l'interface passe par la
// réinitialisation sécurisée (maintenance.js), avec sauvegarde. Refusé sur un
// chemin dangereux, ambigu ou sans marqueur de dossier dédié (V-12).
export function reset() {
  if (maintenance) throw refusMaintenance();
  if (!fs.existsSync(RUNTIME_DIR)) return;
  const v = verifierDossierRuntime(RUNTIME_DIR);
  if (!v.ok || v.marqueur !== "present") throw Object.assign(new Error(v.message || `Effacement refusé : ${MARQUEUR} absent.`), { status: 409 });
  fs.rmSync(RUNTIME_DIR, { recursive: true, force: true });
}
