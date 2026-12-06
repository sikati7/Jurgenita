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
  if (fs.existsSync(runtime)) return JSON.parse(fs.readFileSync(runtime, "utf8"));
  if (fs.existsSync(seed)) return JSON.parse(fs.readFileSync(seed, "utf8"));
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
  fs.writeFileSync(runtime, JSON.stringify(value, null, 2) + "\n");
  return value;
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
