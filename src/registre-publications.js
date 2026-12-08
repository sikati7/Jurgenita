// Registre durable des publications (V-12, C-1).
//
// Chaque tentative de publication est inscrite AVANT l'appel au réseau social,
// puis son résultat. Le registre n'est jamais réinitialisé ni remplacé par une
// sauvegarde (il est fusionné) : une ancienne sauvegarde ne peut donc pas faire
// réapparaître comme inédit un contenu déjà publié, ou peut-être publié.
//
// Format : une ligne JSON par événement (ajout seulement), fichier caché dans
// le dossier des données. Un fragment laissé par un arrêt pendant l'écriture
// est isolé (l'ajout suivant commence toujours sur une nouvelle ligne) et
// compté. Aucun jeton ni contenu publié : marque, identifiant, type, date,
// numéro de tentative, destination, identifiant externe.
//
// Raisonnement par tentative : un contenu « a été publié au moins une fois »
// s'il existe une publication (réelle ou historique), ou une tentative dont le
// résultat n'est pas un « non publié » explicite. Un refus ultérieur n'efface
// jamais une publication antérieure.
//
// Époque : l'événement « initialisation » date la mise en service du registre.
// Avant cette date, l'absence d'un contenu dans le registre ne prouve RIEN
// (historique inconnu) ; après, toute tentative y est inscrite.
import fs from "node:fs";
import path from "node:path";
import * as store from "./store.js";
import { poserMarqueur } from "./runtime-dir.js";

export const NOM_REGISTRE = ".registre-publications.jsonl";
const TYPES = new Set(["tentative", "publie", "non_publie", "historique", "initialisation"]);
const erreur = (status, message) => Object.assign(new Error(message), { status });

export const cheminRegistre = (dossierRuntime) => path.join(dossierRuntime, NOM_REGISTRE);

function fsyncDossier(dossier) {
  if (process.platform === "win32") return; // impossible sous Windows : limite documentée
  let fd;
  try { fd = fs.openSync(dossier, "r"); fs.fsyncSync(fd); } catch { /* système de fichiers sans fsync de dossier */ } finally { if (fd !== undefined) fs.closeSync(fd); }
}

function ecrireTout(fd, buf, position) {
  let fait = 0;
  while (fait < buf.length) {
    const n = fs.writeSync(fd, buf, fait, buf.length - fait, position === undefined ? null : position + fait);
    if (n <= 0) throw new Error("Écriture du registre incomplète");
    fait += n;
  }
}

// Ligne prête à ajouter (sans retour à la ligne final) : contrôle des champs.
export function ligne(evenement) {
  const { marque, id, type, post_id, tentative, destination, publications, incertain, source } = evenement;
  if (!TYPES.has(type)) throw new Error("Type d'événement inconnu");
  if (type !== "initialisation" && (typeof marque !== "string" || typeof id !== "string")) throw new Error("Événement sans marque ni identifiant");
  return JSON.stringify({
    v: 1, ...(type === "initialisation" ? {} : { marque, id }), type, le: evenement.le || new Date().toISOString(),
    ...(tentative ? { tentative: String(tentative).slice(0, 80) } : {}),
    ...(destination ? { destination: String(destination).slice(0, 200) } : {}),
    ...(post_id ? { post_id: String(post_id).slice(0, 200) } : {}),
    ...(Number.isInteger(publications) && publications > 0 ? { publications } : {}),
    ...(incertain ? { incertain: true } : {}),
    ...(source ? { source: String(source).slice(0, 40) } : {}),
  });
}

// Ajoute un événement et le rend durable (fsync du fichier, et du dossier à la
// création) avant de rendre la main. Refusé pendant une maintenance.
export function inscrire(dossierRuntime, evenement) {
  if (store.enMaintenance()) throw erreur(409, "Maintenance des données en cours : registre des publications en lecture seule.");
  ajouterLignes(dossierRuntime, [ligne(evenement)]);
}

// Ajout brut (aussi utilisé par l'amorçage). Si le fichier ne se termine pas
// par un retour à la ligne (fragment d'un arrêt), l'ajout commence par un.
export function ajouterLignes(dossierRuntime, lignes) {
  if (!lignes.length) return;
  if (!fs.existsSync(dossierRuntime)) {
    fs.mkdirSync(dossierRuntime, { recursive: true });
    poserMarqueur(dossierRuntime);
  }
  const f = cheminRegistre(dossierRuntime);
  const nouveau = !fs.existsSync(f);
  const fd = fs.openSync(f, "a+", 0o600);
  try {
    const { size } = fs.fstatSync(fd);
    let prefixe = "";
    if (size > 0) {
      const b = Buffer.alloc(1);
      fs.readSync(fd, b, 0, 1, size - 1);
      if (b[0] !== 0x0a) prefixe = "\n";
    }
    ecrireTout(fd, Buffer.from(`${prefixe}${lignes.join("\n")}\n`));
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  if (nouveau) fsyncDossier(dossierRuntime);
}

// Analyse d'un texte de registre. Retourne une Map « marque\0id » → état, avec
// les propriétés `epoque` (date d'initialisation ou null) et `illisibles`.
export function analyser(texte) {
  const etat = new Map();
  etat.epoque = null;
  etat.illisibles = 0;
  for (const l of texte.split("\n")) {
    if (!l.trim()) continue;
    let e;
    try { e = JSON.parse(l); } catch { etat.illisibles++; continue; }
    if (!e || !TYPES.has(e.type)) { etat.illisibles++; continue; }
    if (e.type === "initialisation") { if (!etat.epoque || e.le < etat.epoque) etat.epoque = e.le; continue; }
    if (typeof e.marque !== "string" || typeof e.id !== "string") { etat.illisibles++; continue; }
    const cle = `${e.marque}\0${e.id}`;
    const r = etat.get(cle) || { evenements: 0, publications: 0, ouvertes: [], postIds: [] };
    r.evenements++;
    if (e.type === "tentative") r.ouvertes.push(e.tentative || `#${r.evenements}`);
    else if (e.type === "publie") {
      r.publications++;
      fermer(r, e.tentative);
      // F1 (F-1) : origine de la DERNIÈRE publication inscrite (« manuel »,
      // « verification »… ; null pour une publication automatique).
      r.derniereSource = typeof e.source === "string" ? e.source : null;
      r.dernierPostId = typeof e.post_id === "string" ? e.post_id : "";
    } else if (e.type === "non_publie") fermer(r, e.tentative);
    else if (e.type === "historique") {
      const n = Number.isInteger(e.publications) ? e.publications : 0;
      r.publications += n;
      if (n > 0) { r.derniereSource = "historique"; r.dernierPostId = ""; }
      if (e.incertain) r.ouvertes.push(`historique#${r.evenements}`);
    }
    if (e.post_id) r.postIds.push(e.post_id);
    r.publie = r.publications > 0 || r.ouvertes.length > 0;
    etat.set(cle, r);
  }
  return etat;
}
// Un résultat ferme sa tentative (ou, sans numéro, la plus récente encore ouverte).
function fermer(r, tentative) {
  const i = tentative ? r.ouvertes.lastIndexOf(tentative) : r.ouvertes.length - 1;
  if (i >= 0) r.ouvertes.splice(i, 1);
}

export function lireTexte(dossierRuntime) {
  try { return fs.readFileSync(cheminRegistre(dossierRuntime), "utf8"); } catch (err) {
    if (err.code === "ENOENT") return "";
    throw erreur(409, `Registre des publications illisible (${err.code}) : par prudence, aucune publication ni maintenance n'est possible.`);
  }
}

export const lire = (dossierRuntime) => analyser(lireTexte(dossierRuntime));

export const dejaPublie = (registre, marque, id) => Boolean(registre.get(`${marque}\0${id}`)?.publie);
export const connu = (registre, marque, id) => registre.has(`${marque}\0${id}`);

// Fusion de deux registres (restauration) : aucune ligne n'est perdue. Les
// lignes de la sauvegarde absentes de l'actuel passent devant (plus anciennes).
export function fusionner(texteActuel, texteSauvegarde) {
  const lignes = (t) => t.split("\n").filter((l) => l.trim());
  const actuel = lignes(texteActuel);
  const deja = new Set(actuel);
  const anciennes = lignes(texteSauvegarde).filter((l) => !deja.has(l));
  const toutes = [...anciennes, ...actuel];
  return toutes.length ? `${toutes.join("\n")}\n` : "";
}

// Date de création d'un contenu, lisible dans les identifiants produits par
// store.append (`c` + Date.now() en base 36 + 8 caractères hexadécimaux).
export function dateCreation(id) {
  const m = typeof id === "string" && id.match(/^[a-z]([0-9a-z]{6,10})[0-9a-f]{8}$/);
  if (!m) return null;
  const t = parseInt(m[1], 36);
  return t > Date.UTC(2020, 0, 1) && t < Date.UTC(2100, 0, 1) ? t : null;
}

// Historique de publication d'un contenu :
//   "publie"  : publié ou peut-être publié (registre) ;
//   "inedit"  : jamais tenté, de façon démontrée (au registre sans publication,
//               contenu de démonstration, ou créé après la mise en service) ;
//   "inconnu" : absent du registre et antérieur à sa mise en service : rien ne
//               prouve qu'il n'a pas été publié.
export function historique(registre, marque, item) {
  if (dejaPublie(registre, marque, item.id)) return "publie";
  if (connu(registre, marque, item.id) || item.demo === true) return "inedit";
  const cree = dateCreation(item.id);
  if (registre.epoque && cree && cree > Date.parse(registre.epoque)) return "inedit";
  return "inconnu";
}

// Traces de publication portées par un contenu (calendrier ou sauvegarde).
const STATUTS_PUBLIES = ["publié"];
const STATUTS_INCERTAINS = ["publication en cours", "à vérifier"];
export function evenementHistorique(marque, item, source) {
  const precedentes = Array.isArray(item.publications_precedentes) ? item.publications_precedentes.length : 0;
  const publications = precedentes + (STATUTS_PUBLIES.includes(item.statut) || (item.post_id && !STATUTS_INCERTAINS.includes(item.statut)) ? 1 : 0);
  const incertain = STATUTS_INCERTAINS.includes(item.statut);
  if (!publications && !incertain) return null;
  return { marque, id: item.id, type: "historique", publications, incertain, post_id: item.post_id || "", source };
}

// Amorçage (migration des publications antérieures à V-12) : une seule fois,
// tant que le registre n'a pas d'époque. Les traces des calendriers actuels et
// des sauvegardes sont inscrites, puis l'époque. Lecture seule ailleurs.
export function amorcer(dossierRuntime, contenus) {
  const reg = lire(dossierRuntime);
  if (reg.epoque) return { fait: false, inscrits: 0 };
  const vus = new Set();
  const lignes = [];
  for (const { marque, item, source } of contenus) {
    if (!item || typeof item.id !== "string" || item.demo === true) continue;
    const e = evenementHistorique(marque, item, source);
    if (!e) continue;
    const l = ligne(e);
    const cle = `${marque}\0${item.id}\0${l.replace(/"le":"[^"]*",?/, "")}`;
    if (vus.has(cle)) continue;
    vus.add(cle);
    lignes.push(l);
  }
  lignes.push(ligne({ type: "initialisation", source: "v12" }));
  ajouterLignes(dossierRuntime, lignes);
  return { fait: true, inscrits: lignes.length - 1 };
}
