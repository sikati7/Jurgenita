// Dossier des données de travail de Jurgenita (data/runtime) : emplacement,
// marqueur de dossier dédié et garde-fous de chemin (V-12).
//
// Aucune opération de maintenance (sauvegarde, réinitialisation, restauration)
// n'agit sur un chemin dangereux ou ambigu :
// - jamais data/ lui-même, le dossier des secrets, le dossier des sauvegardes
//   de droits, le dépôt, le dossier personnel, le dossier temporaire du
//   système ou la racine du disque, ni un dossier qui les contient ;
// - jamais un lien symbolique ; les chemins sont aussi comparés après
//   résolution des liens (un lien intermédiaire ne permet pas d'en sortir) ;
// - un dossier personnalisé (JURGENITA_RUNTIME_DIR) doit porter le marqueur
//   .jurgenita-runtime, créé automatiquement quand Jurgenita crée le dossier.
//   Seul le chemin par défaut existant (data/runtime) est accepté sans
//   marqueur, après les mêmes contrôles ; le marqueur y est alors posé.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { secretsRoot, backupsDir } from "./secret-dir.js";

const here = path.dirname(fileURLToPath(import.meta.url));
export const DEPOT = path.resolve(here, "..");
export const DATA_DIR = path.join(DEPOT, "data");
export const MARQUEUR = ".jurgenita-runtime";
const TEXTE_MARQUEUR = "Dossier des données de travail de Jurgenita. Ne pas supprimer ce fichier : il autorise la sauvegarde et la restauration de ce dossier.\n";

export const runtimeParDefaut = () => path.join(DATA_DIR, "runtime");
export const runtimeDir = () => path.resolve(process.env.JURGENITA_RUNTIME_DIR || runtimeParDefaut());
// Sauvegardes du dossier des données : à côté de lui, jamais dedans.
export const sauvegardesRuntimeDir = () => path.join(path.dirname(runtimeDir()), `${path.basename(runtimeDir())}-sauvegardes`);

const reel = (p) => { try { return fs.realpathSync.native(p); } catch { return null; } };
const egal = (a, b) => (process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b);
// `enfant` est `parent` ou se trouve dedans.
export function dedans(parent, enfant) {
  const r = path.relative(parent, enfant);
  return r === "" || (!r.startsWith("..") && !path.isAbsolute(r));
}

// Chemins jamais touchés par la maintenance (ni eux, ni un dossier qui les contient).
function cheminsProteges() {
  const liste = [
    ["le dépôt de Jurgenita", DEPOT],
    ["le dossier data/", DATA_DIR],
    ["le dossier des secrets", secretsRoot()],
    ["le dossier des sauvegardes de droits", backupsDir()],
    ["le dossier personnel", os.homedir()],
    ["le dossier temporaire du système", os.tmpdir()],
  ];
  return liste.map(([nom, p]) => ({ nom, p: path.resolve(p), r: reel(p) }));
}
// Dossiers dont l'intérieur est interdit au dossier des données.
const interieursInterdits = () => [["le dossier des secrets", secretsRoot()], ["le dossier des sauvegardes de droits", backupsDir()]]
  .map(([nom, p]) => ({ nom, p: path.resolve(p), r: reel(p) }));

const refus = (code, message, extra = {}) => ({ ok: false, code, message, ...extra });

// Vérifie le dossier des données avant toute maintenance.
// { ok, chemin, reel, existe, marqueur: "present" | "absent_defaut" } ou { ok: false, code, message }
export function verifierDossierRuntime(chemin = runtimeDir()) {
  chemin = path.resolve(chemin);
  if (path.parse(chemin).root === chemin) return refus("racine", "Le dossier des données ne peut pas être la racine du disque.");
  const vrai = reel(chemin);
  for (const { nom, p, r } of cheminsProteges()) {
    for (const [a, b] of [[chemin, p], [vrai, r]]) {
      if (a && b && dedans(a, b)) return refus("chemin_protege", `Le dossier des données (${chemin}) est ${egal(a, b) ? "" : "un dossier qui contient "}${nom} : opération refusée.`);
    }
  }
  for (const { nom, p, r } of interieursInterdits()) {
    for (const [a, b] of [[chemin, p], [vrai, r]]) {
      if (a && b && dedans(b, a)) return refus("chemin_protege", `Le dossier des données (${chemin}) se trouve dans ${nom} : opération refusée.`);
    }
  }
  let st;
  try { st = fs.lstatSync(chemin); } catch (err) {
    if (err.code === "ENOENT") return { ok: true, chemin, reel: null, existe: false, marqueur: "absent" };
    return refus("illisible", `Dossier des données illisible (${err.code}).`);
  }
  if (st.isSymbolicLink()) return refus("lien_symbolique", `Le dossier des données (${chemin}) est un lien symbolique : opération refusée.`);
  if (!st.isDirectory()) return refus("pas_un_dossier", `${chemin} n'est pas un dossier.`);
  // Le dossier sur lequel on agirait réellement (liens intermédiaires résolus) ne doit pas changer de place.
  const parentReel = reel(path.dirname(chemin));
  if (!vrai || !parentReel || !egal(vrai, path.join(parentReel, path.basename(chemin)))) {
    return refus("chemin_ambigu", `Le chemin du dossier des données (${chemin}) ne se résout pas de façon univoque : opération refusée.`);
  }
  const m = path.join(chemin, MARQUEUR);
  let sm = null;
  try { sm = fs.lstatSync(m); } catch { /* absent */ }
  if (sm) {
    if (!sm.isFile() || sm.isSymbolicLink()) return refus("marqueur_invalide", `Le marqueur ${MARQUEUR} n'est pas un fichier ordinaire : opération refusée.`);
    return { ok: true, chemin, reel: vrai, existe: true, marqueur: "present" };
  }
  // Sans marqueur : seul le chemin par défaut existant est accepté, et seulement
  // s'il est bien data/runtime une fois les liens résolus.
  const defaut = path.resolve(runtimeParDefaut());
  const dataReel = reel(DATA_DIR);
  if (egal(chemin, defaut) && dataReel && egal(vrai, path.join(dataReel, "runtime"))) {
    return { ok: true, chemin, reel: vrai, existe: true, marqueur: "absent_defaut" };
  }
  return refus("marqueur_absent", `Le dossier des données (${chemin}) ne porte pas le marqueur ${MARQUEUR} : ce n'est pas un dossier dédié à Jurgenita, opération refusée.`);
}

// Pose le marqueur dans un dossier (jamais d'écrasement).
export function poserMarqueur(dossier) {
  try {
    fs.writeFileSync(path.join(dossier, MARQUEUR), TEXTE_MARQUEUR, { flag: "wx", mode: 0o600 });
  } catch (err) {
    if (err.code !== "EEXIST") throw err;
  }
}

// Crée le dossier des données s'il n'existe pas, avec son marqueur.
export function assurerDossierRuntime() {
  const dossier = runtimeDir();
  if (fs.existsSync(dossier)) return dossier;
  fs.mkdirSync(dossier, { recursive: true });
  poserMarqueur(dossier);
  return dossier;
}
