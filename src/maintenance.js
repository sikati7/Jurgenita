// Maintenance des données de travail (V-12) : réinitialisation par périmètre,
// sauvegarde et restauration, sans jamais rien supprimer.
//
// Principes :
// - Rien n'est effacé : chaque opération déplace l'état actuel complet du
//   dossier des données (data/runtime) dans une sauvegarde, avec un manifeste
//   (empreintes SHA-256), puis met en place le nouvel état préparé à côté. Les
//   deux déplacements sont des renommages atomiques, guidés par un journal :
//   une interruption est reprise au démarrage, sans état incohérent.
// - Périmètres :
//   DEMO : remet les contenus de démonstration (`demo: true` des données
//          d'origine) dans leur état initial ; tout le reste est conservé.
//   TOUT : remet à zéro les données métier non publiées et temporaires
//          (contenus non publiés et non approuvés, brouillons, mémoire,
//          veille) ; conserve marques, profils, publications, approbations,
//          historiques et le registre des publications. Les secrets ne sont
//          jamais dans ce dossier.
// - Restauration : la publication actuelle prime (C-1). Un contenu publié,
//   peut-être publié (registre durable) ou en cours de vérification n'est
//   jamais remplacé ni ramené ; un contenu restauré « approuvé » repasse en
//   validation, sauf s'il est actuellement approuvé avec la même empreinte.
// - Confirmation côté serveur en deux temps : aperçu + jeton à usage unique
//   (2 minutes, lié à l'opération et à l'empreinte de l'aperçu), puis phrase
//   de confirmation exacte.
// - Refus (409) tant qu'une publication est en cours, qu'un verrou de
//   publication est actif ou qu'un contenu est « à vérifier » ; pendant
//   l'opération, aucune écriture ni publication (programmateur en pause).
// - Sauvegardes protégées comme le dossier des secrets (2b.4 : 700/600 sous
//   Linux et macOS, ACL par poignée sous Windows), vérifiées AVANT et APRÈS
//   chaque déplacement : si la nouvelle sauvegarde ne peut pas être protégée,
//   le déplacement est annulé (fail-closed) et rien n'est perdu. L'état
//   préparé naît dans le dossier protégé des sauvegardes.
// - Reprise décidée d'après l'état réel du disque (le journal ne sert qu'à
//   identifier l'opération, et ses chemins sont contrôlés) ; dossiers
//   synchronisés (fsync) après chaque renommage sous Linux et macOS.
// - Manifestes signés (HMAC, clé dans le dossier protégé des secrets) : une
//   modification d'une sauvegarde est détectée, même avec un manifeste refait.
// - Une seule instance de Jurgenita par dossier de données (instance.js).
import fs from "node:fs";
import path from "node:path";
import { createHash, createHmac, randomBytes } from "node:crypto";
import * as store from "./store.js";
import * as brands from "./brands.js";
import * as publisher from "./publisher.js";
import * as sd from "./secret-dir.js";
import * as win from "./secret-dir-windows.js";
import * as registre from "./registre-publications.js";
import { verifierDossierRuntime, dedans, MARQUEUR, DATA_DIR } from "./runtime-dir.js";
import { approbationValide, statutApresRetrait } from "./approbation.js";

export const PERIMETRES = ["DEMO", "TOUT"];
export const PHRASES = { DEMO: "REINITIALISER DEMO", TOUT: "TOUT REINITIALISER" };
export const phraseRestauration = (id) => `RESTAURER ${id}`;
const DUREE_JETON_MS = 2 * 60_000;
const MARGE_DISQUE = 10 * 1024 * 1024;
const ID_SAUVEGARDE = /^\d{8}T\d{6}Z-[0-9a-f]{8}$/;
const NOM_BRAND = /^[a-z0-9-]{1,40}$/;
// Contenus jamais réinitialisés (traces de publication ou approbation).
const STATUTS_PROTEGES = ["approuvé", "publication en cours", "publié", "à vérifier", "échec", "à publier manuellement"];
// Contenus qui bloquent toute maintenance (V-04).
const STATUTS_BLOQUANTS = ["publication en cours", "à vérifier"];
// Noms qui ne doivent jamais se trouver dans le dossier des données : s'il y en a, rien n'est fait.
const NOMS_SENSIBLES = /(^\.env)|secret|token|jeton|credential|password|mot-de-passe|\.pem$|\.key$/i;

const erreur = (status, message, extra = {}) => Object.assign(new Error(message), { status, ...extra });

// Points d'injection réservés aux tests (horloge, panne simulée).
let horloge = () => Date.now();
let panne = null;
const espaceReel = (dossier) => { const s = fs.statfsSync(dossier); return Number(s.bavail) * Number(s.bsize); };
let espaceLibre = espaceReel;
let protectionForcee = null;
export const __tests = {
  horloge(fn) { horloge = fn || (() => Date.now()); },
  panne(etape) { panne = etape || null; },
  espace(fn) { espaceLibre = fn || espaceReel; },
  // Simule un échec de protection à l'appel n° `rang` (1 = avant déplacement, 2 = après).
  echecProtection(rang) { protectionForcee = rang ? { rang, n: 0 } : null; },
  signer: (m) => signer(m),
  assurerCle: () => assurerCle(),
};
// Une panne simulée imite un arrêt brutal du processus : la maintenance reste
// bloquée jusqu'à la reprise (comme au redémarrage).
function point(etape) {
  if (panne === etape) { panne = null; throw erreur(500, `Panne simulée (${etape})`, { simulee: true, bloquant: true }); }
}

const runtime = () => store.dossierRuntime();
export const dossierSauvegardes = () => path.join(path.dirname(runtime()), `${path.basename(runtime())}-sauvegardes`);
const sha256 = (buf) => createHash("sha256").update(buf).digest("hex");
const posix = (rel) => rel.split(path.sep).join("/");
const egal = (a, b) => (process.platform === "win32" ? path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase() : path.resolve(a) === path.resolve(b));

function fsyncDossier(dossier) {
  if (process.platform === "win32") return; // impossible sous Windows : limite documentée
  let fd;
  try { fd = fs.openSync(dossier, "r"); fs.fsyncSync(fd); } catch { /* système de fichiers sans fsync de dossier */ } finally { if (fd !== undefined) fs.closeSync(fd); }
}
function renommer(de, vers) {
  fs.renameSync(de, vers);
  fsyncDossier(path.dirname(de));
  if (!egal(path.dirname(de), path.dirname(vers))) fsyncDossier(path.dirname(vers));
}

// Clé de signature des manifestes : dans le dossier des secrets (2b.4).
const cheminCle = () => path.join(sd.secretsRoot(), "cle-sauvegardes-donnees");
function lireCle() {
  try { const k = fs.readFileSync(cheminCle(), "utf8").trim(); return /^[A-Za-z0-9_-]{43}$/.test(k) ? k : null; } catch { return null; }
}
async function assurerCle() {
  if (lireCle()) return;
  await sd.avantEcriture();
  try { fs.writeFileSync(cheminCle(), `${randomBytes(32).toString("base64url")}\n`, { flag: "wx", mode: 0o600 }); } catch (err) { if (err.code !== "EEXIST") throw err; }
  if (!lireCle()) throw erreur(409, "Clé de signature des sauvegardes illisible : opération refusée, rien n'a été modifié.");
}
const contenuSigne = ({ signature: _s, ...reste }) => JSON.stringify(reste);
function signer(m) {
  const k = lireCle();
  if (!k) throw erreur(409, "Clé de signature des sauvegardes absente : opération refusée.");
  return createHmac("sha256", k).update(contenuSigne(m)).digest("hex");
}

// ---------------------------------------------------------------------------
// Inventaire d'un dossier : fichiers ordinaires seulement (jamais de lien
// suivi), aucun nom sensible.
// ---------------------------------------------------------------------------
function inventaire(dossier, { exigerSur = true } = {}) {
  const fichiers = [];
  if (!fs.existsSync(dossier)) return fichiers;
  const pile = [""];
  while (pile.length) {
    const rel = pile.pop();
    for (const e of fs.readdirSync(path.join(dossier, rel), { withFileTypes: true })) {
      const r = rel ? path.join(rel, e.name) : e.name;
      const abs = path.join(dossier, r);
      const st = fs.lstatSync(abs);
      if (st.isSymbolicLink()) { if (exigerSur) throw erreur(409, `Lien symbolique dans le dossier des données (${posix(r)}) : opération refusée, rien n'a été modifié.`); continue; }
      if (st.isDirectory()) { pile.push(r); continue; }
      if (!st.isFile()) { if (exigerSur) throw erreur(409, `Élément inattendu dans le dossier des données (${posix(r)}) : opération refusée.`); continue; }
      // Temporaire orphelin d'une écriture interrompue (V-11) : ne fait jamais
      // foi, ni sauvegardé ni restauré ; laissé en place, jamais supprimé.
      if (store.estTemporaire(e.name)) continue;
      if (exigerSur && NOMS_SENSIBLES.test(e.name)) throw erreur(409, `Fichier sensible inattendu dans le dossier des données (${posix(r)}) : il n'est jamais sauvegardé. Déplacez-le, puis recommencez.`);
      const contenu = fs.readFileSync(abs);
      fichiers.push({ chemin: posix(r), taille: contenu.length, sha256: sha256(contenu) });
    }
  }
  return fichiers.sort((a, b) => a.chemin.localeCompare(b.chemin));
}
const taille = (fichiers) => fichiers.reduce((n, f) => n + f.taille, 0);
const lireJson = (abs, defaut) => { try { return JSON.parse(fs.readFileSync(abs, "utf8")); } catch { return defaut; } };
// Lecture stricte des données (V-11) : `siAbsent` si le fichier n'existe pas ;
// s'il existe mais est corrompu ou illisible, 409 « rien n'a été modifié » :
// jamais de valeur vide à sa place (elle ferait disparaître des contenus).
// `lireJson` reste réservé aux manifestes et journaux, validés à part.
function libelleDonnee(abs) {
  for (const [base, prefixe] of [[runtime(), ""], [dossierSauvegardes(), "sauvegardes/"], [DATA_DIR, "données d'origine/"]]) {
    const r = path.relative(base, abs);
    if (r && !r.startsWith("..") && !path.isAbsolute(r)) return prefixe + posix(r);
  }
  return path.basename(abs);
}
const lireDonnee = (abs, siAbsent) => {
  try { return store.lireJsonStrict(abs, siAbsent, libelleDonnee(abs)); } catch (err) {
    throw Object.assign(erreur(409, `${err.message.replace(/ Rien n'a été modifié.*$/, "")} Opération refusée : rien n'a été modifié.`), { donneesCorrompues: true });
  }
};
// Liste attendue (calendrier, liste des marques) : un autre type est une corruption.
function lireListe(abs, siAbsent) {
  const v = lireDonnee(abs, siAbsent);
  if (v !== siAbsent && !Array.isArray(v)) throw Object.assign(erreur(409, `Fichier de données corrompu : ${libelleDonnee(abs)} (liste attendue). Opération refusée : rien n'a été modifié.`), { donneesCorrompues: true });
  return v;
}

// ---------------------------------------------------------------------------
// Protection du dossier des sauvegardes (réutilise la 2b.4).
// ---------------------------------------------------------------------------
function protegerPosix(dossier, corriger = true) {
  const plateforme = process.platform;
  const vue = sd.vuePosix();
  const moi = sd.moiPosix();
  const groupe = plateforme === "darwin" ? sd.groupesMac() : sd.groupesLinux();
  const acl = plateforme === "darwin" ? sd.aclMac() : sd.aclLinux();
  const chaine = sd.analyserChainePosix({ sensible: dossier, vue, moi, groupe, acl, plateforme });
  if (chaine.length) return { ok: false, motif: chaine[0].message };
  if (!vue.lstat(dossier)) {
    if (!corriger) return { ok: true, absent: true };
    fs.mkdirSync(dossier, { recursive: true, mode: 0o700 });
  }
  let a = sd.analyserArbrePosix({ racine: dossier, vue, moi, plateforme, acl });
  if (a.problemes.length) return { ok: false, motif: a.problemes[0].message };
  if (!corriger) return a.aCorriger.length ? { ok: false, motif: `${a.aCorriger.length} élément(s) accessibles à d'autres comptes` } : { ok: true };
  for (const c of a.aCorriger) sd.resserrer(c);
  a = sd.analyserArbrePosix({ racine: dossier, vue, moi, plateforme, acl });
  if (a.problemes.length || a.aCorriger.length) return { ok: false, motif: "droits des sauvegardes non resserrés" };
  return { ok: true };
}

async function protegerWindows(dossier, corriger = true) {
  if (!fs.existsSync(dossier)) {
    if (!corriger) return { ok: true, absent: true };
    fs.mkdirSync(dossier, { recursive: true });
  }
  const ps = win.executerPowerShell;
  const [lu, wu, wg] = await Promise.all([
    win.inspecter(ps, { arbres: [dossier], chemins: win.ancetres(dossier) }),
    win.executerWhoami(["/user", "/fo", "csv", "/nh"]),
    win.executerWhoami(["/groups", "/fo", "csv", "/nh"]),
  ]);
  if (!lu.ok) return { ok: false, motif: `PowerShell indisponible (${lu.code})` };
  const jeton = win.construireJeton(lu.jeton, wu, wg);
  if (!jeton.certain) return { ok: false, motif: "jeton de sécurité incertain" };
  const arbre = lu.arbres[0];
  const v = arbre.volume || {};
  if (v.erreur || !["NTFS", "ReFS"].includes(v.format) || !["Fixed", "Removable"].includes(v.type)) return { ok: false, motif: "disque sans autorisations NTFS vérifiables" };
  const chaine = win.analyserChaine({ sensible: dossier, elements: [...lu.chemins, ...arbre.elements], jeton, noms: lu.noms });
  if (chaine.length) return { ok: false, motif: chaine[0].message };
  const a = win.analyserArbre({ racine: dossier, elements: arbre.elements, jeton, noms: lu.noms });
  if (a.bloquant) return { ok: false, motif: a.problemes.find((p) => p.bloquant)?.message || "analyse bloquante" };
  if (a.conforme) return { ok: true };
  if (!corriger) return { ok: false, motif: "autorisations Windows non conformes" };
  const p = await win.protegerArbre({ racine: dossier, elements: arbre.elements, jeton, ps, fsImpl: fs });
  return p.ok ? { ok: true } : { ok: false, motif: `${p.etape} : ${p.detail}` };
}

export async function protegerDossierSauvegardes(dossier = dossierSauvegardes(), { corriger = true } = {}) {
  if (protectionForcee && corriger && ++protectionForcee.n === protectionForcee.rang) return { ok: false, motif: "échec simulé" };
  try {
    return process.platform === "win32" ? await protegerWindows(dossier, corriger) : protegerPosix(dossier, corriger);
  } catch (err) {
    return { ok: false, motif: `${err.code || err.name || "erreur"}` };
  }
}
export const etatProtection = (dossier = dossierSauvegardes()) => protegerDossierSauvegardes(dossier, { corriger: false });

// Reprotection explicite (action « Reprotéger les sauvegardes »).
export async function reproteger() {
  store.debutMaintenance("protection");
  try {
    const r = await protegerDossierSauvegardes();
    if (!r.ok) throw erreur(409, `Les sauvegardes ne peuvent pas être protégées : ${r.motif}. Rien n'a été modifié.`);
    return { ok: true };
  } finally { store.finMaintenance(); }
}

// ---------------------------------------------------------------------------
// Conditions préalables (V-04) : aucune publication en cours, aucun verrou,
// aucun contenu « à vérifier ».
// ---------------------------------------------------------------------------
function calendriersActuels() {
  const resultat = new Map(); // marque → liste
  const dir = path.join(runtime(), "brands");
  const ids = new Set(brands.list().map((b) => b.id));
  try { for (const e of fs.readdirSync(dir)) if (NOM_BRAND.test(e)) ids.add(e); } catch { /* aucun */ }
  for (const id of ids) {
    const f = path.join(dir, id, "calendar.json");
    const graine = path.join(DATA_DIR, "brands", id, "calendar.json");
    resultat.set(id, lireListe(fs.existsSync(f) ? f : graine, []));
  }
  return resultat;
}

export function verifierPublications() {
  if (publisher.verrousActifs() > 0) throw erreur(409, "Une publication est en cours (verrou actif) : opération refusée. Réessayez quand elle sera terminée.");
  const bloquants = [];
  for (const [marque, liste] of calendriersActuels()) {
    for (const x of liste) if (STATUTS_BLOQUANTS.includes(x.statut)) bloquants.push(`« ${x.sujet || x.id} » (${marque}, ${x.statut})`);
  }
  if (bloquants.length) {
    throw erreur(409, `Opération refusée : ${bloquants.length} contenu(s) en cours de publication ou à vérifier — ${bloquants.slice(0, 5).join(", ")}. Traitez-les d'abord (Calendrier).`);
  }
}

// ---------------------------------------------------------------------------
// Plans : état final complet du dossier des données, et aperçu.
// Un plan = Map chemin relatif → { source: chemin absolu } | { json } | { texte }.
// ---------------------------------------------------------------------------
// Trace de publication : publié, peut-être publié (registre), en cours, à
// vérifier, en échec, à publier manuellement, ou historique de publication.
const STATUTS_TRACE = STATUTS_PROTEGES.filter((x) => x !== "approuvé");
const tracePublication = (x, reg, marque) => STATUTS_TRACE.includes(x.statut) || Boolean(x.post_id)
  || (Array.isArray(x.publications_precedentes) && x.publications_precedentes.length > 0) || registre.dejaPublie(reg, marque, x.id);
// Protégé par TOUT : trace de publication ou approbation (un contenu de
// démonstration n'est jamais publié — publishNow le refuse — : son statut
// « approuvé » d'origine ne le protège pas).
const protege = (x, reg, marque) => (x.statut === "approuvé" && x.demo !== true) || tracePublication(x, reg, marque);
const indexer = (liste) => new Map(liste.map((x) => [x.id, x]));
function demoOrigine(marque) {
  return lireListe(path.join(DATA_DIR, "brands", marque, "calendar.json"), []).filter((x) => x && x.demo === true);
}
function sansDoublon(liste, ou) {
  const ids = liste.map((x) => x?.id);
  if (new Set(ids).size !== ids.length) throw erreur(409, `Identifiants en double dans ${ou} : opération refusée (corrigez le calendrier).`);
}

function planDepuisActuel() {
  const plan = new Map();
  for (const f of inventaire(runtime())) plan.set(f.chemin, { source: path.join(runtime(), f.chemin) });
  return plan;
}

function planDemo() {
  const plan = planDepuisActuel();
  const reg = registre.lire(runtime());
  const details = { contenus_demo_remis_a_l_origine: 0, contenus_demo_publies_conserves: 0 };
  for (const [rel] of [...plan]) {
    const m = rel.match(/^brands\/([a-z0-9-]{1,40})\/calendar\.json$/);
    if (!m) continue;
    const origine = demoOrigine(m[1]);
    if (!origine.length) continue;
    const actuel = lireListe(path.join(runtime(), rel), null);
    if (!Array.isArray(actuel)) throw erreur(409, `Calendrier illisible (${rel}) : opération refusée.`);
    sansDoublon(actuel, rel);
    const parId = indexer(origine);
    let n = 0;
    const nouveau = actuel.map((x) => {
      if (!parId.has(x.id) || x.demo !== true) return x;
      // Un contenu de démonstration publié (ou peut-être publié) garde sa trace (C-1).
      if (tracePublication(x, reg, m[1])) { details.contenus_demo_publies_conserves++; return x; }
      if (JSON.stringify(x) !== JSON.stringify(parId.get(x.id))) n++;
      return parId.get(x.id);
    });
    for (const x of origine) if (!nouveau.some((y) => y.id === x.id) && !registre.dejaPublie(reg, m[1], x.id)) { nouveau.push(x); n++; }
    if (n) { plan.set(rel, { json: nouveau }); details.contenus_demo_remis_a_l_origine += n; }
  }
  return { plan, details, conserve: ["marques", "profils", "contenus réels (publiés, approuvés ou non)", "approbations", "historiques de publication", "brouillons", "mémoire", "veille", "registre des publications"] };
}


function planTout() {
  const plan = planDepuisActuel();
  const reg = registre.lire(runtime());
  const details = { contenus_reinitialises: 0, contenus_conserves: 0, fichiers_remis_a_l_origine: [], contenus_en_validation_retires: [] };
  for (const [rel] of [...plan]) {
    let m = rel.match(/^brands\/([a-z0-9-]{1,40})\/calendar\.json$/);
    if (m) {
      const actuel = lireListe(path.join(runtime(), rel), null);
      if (!Array.isArray(actuel)) throw erreur(409, `Calendrier illisible (${rel}) : opération refusée.`);
      sansDoublon(actuel, rel);
      const garde = actuel.filter((x) => protege(x, reg, m[1]));
      // Contenus soumis au client (lien de validation) : nommés dans l'aperçu.
      for (const x of actuel) if (!protege(x, reg, m[1]) && ["en validation", "modifs demandées"].includes(x.statut)) details.contenus_en_validation_retires.push(`« ${x.sujet || x.id} » (${m[1]}, ${x.statut})`);
      const origineTout = demoOrigine(m[1]);
      details.contenus_conserves += garde.length;
      details.contenus_reinitialises += actuel.filter((x) => !protege(x, reg, m[1]) && !origineTout.some((o) => o.id === x.id && JSON.stringify(o) === JSON.stringify(x))).length;
      const origine = origineTout.filter((x) => !garde.some((g) => g.id === x.id) && !registre.dejaPublie(reg, m[1], x.id));
      plan.set(rel, { json: [...garde, ...origine] });
      continue;
    }
    m = rel.match(/^brands\/[a-z0-9-]{1,40}\/(notes|veille)\.json$/);
    if (m || rel === "drafts.json") { plan.delete(rel); details.fichiers_remis_a_l_origine.push(rel); }
  }
  return { plan, details, conserve: ["marques", "profils", "contenus publiés, approuvés, en échec ou à publier manuellement", "approbations", "historiques de publication", "registre des publications", "secrets (hors de ce dossier)"] };
}

// Fusion d'un calendrier sauvegardé avec l'actuel, selon C-1.
function fusionnerCalendrier(marque, sauvegarde, actuel, reg, details, historiques) {
  const actuelParId = indexer(actuel);
  const resultat = [];
  for (const b of sauvegarde) {
    const cur = actuelParId.get(b.id);
    const pub = registre.dejaPublie(reg, marque, b.id);
    if (cur && (pub || tracePublication(cur, reg, marque))) { resultat.push(cur); details.contenus_publies_conserves++; continue; }
    if (!cur && pub) {
      // Publication incertaine (tentative sans résultat) : ramené « à vérifier »,
      // visible mais non publiable ; publié : jamais ramené (C-1).
      const r = reg.get(`${marque}\0${b.id}`);
      if (r && r.publications === 0 && r.ouvertes.length) {
        resultat.push({ ...b, statut: "à vérifier", approbation: null, publication: null, erreur: "Restauré depuis une sauvegarde : une publication de ce contenu a peut-être eu lieu. Vérifiez sur le réseau social, puis indiquez s'il est publié." });
        details.contenus_historique_inconnu++;
      } else details.contenus_deja_publies_non_ramenes++;
      continue;
    }
    // Ramené alors qu'il n'est plus au calendrier : sans preuve qu'il n'a
    // jamais été publié (antérieur au registre), il revient « à vérifier »
    // (V-04 : aucune publication tant qu'un humain n'a pas vérifié).
    if (!cur && registre.historique(reg, marque, b) === "inconnu") {
      if (b.statut === "publié" || b.post_id) {
        const e = registre.evenementHistorique(marque, b, "restauration");
        if (e) historiques.push(e);
        resultat.push(b);
        continue;
      }
      resultat.push({ ...b, statut: "à vérifier", approbation: null, publication: null, erreur: "Restauré depuis une sauvegarde : ce contenu est antérieur au registre des publications et a peut-être déjà été publié. Vérifiez sur le réseau social, puis indiquez s'il est publié." });
      details.contenus_historique_inconnu++;
      continue;
    }
    // Contenu identique à l'actuel : rien ne change.
    if (cur && JSON.stringify(cur) === JSON.stringify(b)) { resultat.push(cur); continue; }
    let x = b;
    if (x.statut === "publication en cours") {
      x = { ...x, statut: "à vérifier", erreur: "Restauré depuis une sauvegarde pendant une publication : vérifiez sur le réseau social avant toute nouvelle tentative." };
    }
    if (x.statut === "approuvé" && x.demo !== true) {
      // Même empreinte ET même planification : sinon la restauration pourrait
      // avancer une publication approuvée (date et heure hors empreinte V-08).
      const meme = cur && cur.statut === "approuvé" && approbationValide(cur) && approbationValide(x) && cur.approbation.empreinte === x.approbation.empreinte
        && cur.date === x.date && cur.heure === x.heure;
      if (!meme) {
        x = { ...x, statut: statutApresRetrait(x.approbation), approbation: null, erreur: "Restauré depuis une sauvegarde : une nouvelle approbation est nécessaire avant publication." };
        details.contenus_a_reapprouver++;
      }
    }
    resultat.push(x);
  }
  // Contenus actuels absents de la sauvegarde : les traces de publication restent.
  for (const cur of actuel) {
    if (sauvegarde.some((b) => b.id === cur.id)) continue;
    // Contenus actuels approuvés ou publiés, absents de la sauvegarde : conservés.
    if (protege(cur, reg, marque)) { resultat.push(cur); details.contenus_actuels_conserves++; }
    else details.contenus_actuels_retires++;
  }
  return resultat;
}

function planRestauration(id) {
  const verif = verifierSauvegarde(id);
  if (!verif.ok) throw erreur(409, `Sauvegarde ${id} refusée : ${verif.motif}.`);
  const donnees = path.join(dossierSauvegardes(), id, "donnees");
  // Registre : union de l'actuel et de celui de la sauvegarde (jamais remplacé).
  const texteSv = verif.manifeste.fichiers.some((f) => f.chemin === registre.NOM_REGISTRE) ? fs.readFileSync(path.join(donnees, registre.NOM_REGISTRE), "utf8") : "";
  let texteReg = registre.fusionner(registre.lireTexte(runtime()), texteSv);
  const reg = registre.analyser(texteReg);
  if (!reg.epoque) throw erreur(409, "Registre des publications non initialisé : redémarrez Jurgenita, puis recommencez.");
  const historiques = [];
  const details = { contenus_a_reapprouver: 0, contenus_historique_inconnu: 0, contenus_publies_conserves: 0, contenus_deja_publies_non_ramenes: 0, contenus_actuels_conserves: 0, contenus_actuels_retires: 0, marques_actuelles_conservees: 0, marques_ramenees: [] };
  const plan = new Map();
  for (const f of verif.manifeste.fichiers) plan.set(f.chemin, { source: path.join(donnees, f.chemin), sha256: f.sha256 });
  const actuels = inventaire(runtime());
  const brandsSauvegarde = new Set([...plan.keys()].map((r) => r.match(/^brands\/([a-z0-9-]{1,40})\//)?.[1]).filter(Boolean));
  // Marques actuelles absentes de la sauvegarde : conservées telles quelles.
  for (const f of actuels) {
    const m = f.chemin.match(/^brands\/([a-z0-9-]{1,40})\//);
    if (m && !brandsSauvegarde.has(m[1])) plan.set(f.chemin, { source: path.join(runtime(), f.chemin) });
  }
  // Calendriers : fusion C-1 pour chaque marque.
  const marques = new Set([...brandsSauvegarde, ...actuels.map((f) => f.chemin.match(/^brands\/([a-z0-9-]{1,40})\//)?.[1]).filter(Boolean)]);
  for (const m of marques) {
    const rel = `brands/${m}/calendar.json`;
    const s = plan.has(rel) && brandsSauvegarde.has(m) ? lireListe(path.join(donnees, rel), []) : null;
    const relActuel = path.join(runtime(), rel);
    const a = fs.existsSync(relActuel) ? lireListe(relActuel, []) : lireListe(path.join(DATA_DIR, "brands", m, "calendar.json"), []);
    if (s === null) continue; // marque seulement actuelle : déjà conservée
    sansDoublon(s, `la sauvegarde (${rel})`);
    sansDoublon(a, rel);
    plan.set(rel, { json: fusionnerCalendrier(m, s, a, reg, details, historiques) });
  }
  // Liste des marques : celles de la sauvegarde, plus les marques actuelles (jamais retirées).
  const actuelleExiste = fs.existsSync(path.join(runtime(), "brands.json"));
  const listeSv = plan.has("brands.json") ? lireListe(path.join(donnees, "brands.json"), []) : lireListe(path.join(DATA_DIR, "brands.json"), []);
  const listeAct = actuelleExiste ? lireListe(path.join(runtime(), "brands.json"), []) : lireListe(path.join(DATA_DIR, "brands.json"), []);
  const union = [...listeSv];
  for (const b of listeSv) if (!listeAct.some((x) => x.id === b.id)) details.marques_ramenees.push(b.nom ? `${b.nom} (${b.id})` : b.id);
  for (const b of listeAct) if (!union.some((x) => x.id === b.id)) { union.push(b); details.marques_actuelles_conservees++; }
  if (plan.has("brands.json") || details.marques_actuelles_conservees) plan.set("brands.json", { json: union });
  // Registre des publications : fusionné, plus les publications historiques ramenées.
  if (historiques.length) texteReg += `${historiques.map((e) => registre.ligne({ ...e, le: verif.manifeste.cree })).join("\n")}\n`;
  if (texteReg) plan.set(registre.NOM_REGISTRE, { texte: texteReg });
  return { plan, details, conserve: ["publications et contenus peut-être publiés (registre)", "contenus à vérifier ou publiés actuels", "marques actuelles", "registre des publications", "secrets (hors de ce dossier)"] };
}

// Contenu final d'une entrée du plan.
function contenuPlan(entree) {
  if (entree.source) return fs.readFileSync(entree.source);
  if ("json" in entree) return Buffer.from(`${JSON.stringify(entree.json, null, 2)}\n`);
  return Buffer.from(entree.texte);
}

function construirePlan(operation, perimetre, sauvegarde) {
  const r = operation === "restauration" ? planRestauration(sauvegarde) : perimetre === "DEMO" ? planDemo() : planTout();
  r.plan.set(MARQUEUR, { texte: "Dossier des données de travail de Jurgenita. Ne pas supprimer ce fichier : il autorise la sauvegarde et la restauration de ce dossier.\n" });
  const actuels = inventaire(runtime());
  const finals = [...r.plan].map(([chemin, e]) => {
    const c = contenuPlan(e);
    return { chemin, taille: c.length, sha256: sha256(c) };
  }).sort((a, b) => a.chemin.localeCompare(b.chemin));
  const parChemin = new Map(actuels.map((f) => [f.chemin, f]));
  const finalParChemin = new Map(finals.map((f) => [f.chemin, f]));
  const apercu = {
    operation, perimetre: perimetre || null, sauvegarde: sauvegarde || null,
    dossier: runtime(),
    fichiers_actuels: actuels.length,
    taille_actuelle: taille(actuels),
    sauvegarde_prealable: `instantané complet des ${actuels.length} fichier(s) actuels (${taille(actuels)} octets), avec manifeste SHA-256`,
    modifies: finals.filter((f) => parChemin.has(f.chemin) && parChemin.get(f.chemin).sha256 !== f.sha256).map((f) => f.chemin),
    retires: actuels.filter((f) => !finalParChemin.has(f.chemin)).map((f) => f.chemin),
    ajoutes: finals.filter((f) => !parChemin.has(f.chemin)).map((f) => f.chemin),
    inchanges: finals.filter((f) => parChemin.get(f.chemin)?.sha256 === f.sha256).length,
    details: r.details,
    conserve: r.conserve,
  };
  // L'empreinte couvre l'aperçu ET l'état exact des fichiers actuels : la
  // moindre modification entre la préparation et l'exécution l'invalide.
  const empreinte = sha256(JSON.stringify({ apercu, actuels, finals }));
  return { plan: r.plan, apercu, empreinte, actuels, finals };
}

// ---------------------------------------------------------------------------
// Sauvegardes : manifeste et vérification d'intégrité.
// ---------------------------------------------------------------------------

function ecrireFichierDurable(abs, contenu, mode = 0o600) {
  fs.mkdirSync(path.dirname(abs), { recursive: true, mode: 0o700 });
  const fd = fs.openSync(abs, "wx", mode);
  try { fs.writeSync(fd, contenu); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}

export function verifierSauvegarde(id) {
  if (typeof id !== "string" || !ID_SAUVEGARDE.test(id)) return { ok: false, motif: "identifiant de sauvegarde invalide" };
  const dir = path.join(dossierSauvegardes(), id);
  let st;
  try { st = fs.lstatSync(dir); } catch { return { ok: false, motif: "sauvegarde introuvable" }; }
  if (st.isSymbolicLink() || !st.isDirectory()) return { ok: false, motif: "sauvegarde invalide (lien ou pas un dossier)" };
  const manifeste = lireJson(path.join(dir, "manifest.json"), null);
  if (!manifeste) {
    const enCours = fs.existsSync(journalDe(id));
    return { ok: false, motif: enCours ? "opération en cours ou interrompue (reprise au prochain démarrage)" : "sauvegarde incomplète (manifeste absent)", incomplete: true };
  }
  if (manifeste.v !== 2 || manifeste.id !== id || !Array.isArray(manifeste.fichiers)) return { ok: false, motif: "manifeste illisible" };
  const cle = lireCle();
  if (!cle) return { ok: false, motif: "clé de signature absente (dossier des secrets) : intégrité invérifiable", manifeste };
  if (typeof manifeste.signature !== "string" || manifeste.signature !== signer(manifeste)) return { ok: false, motif: "manifeste altéré (signature invalide)", manifeste };
  let presents;
  try { presents = inventaire(path.join(dir, "donnees"), { exigerSur: false }); } catch { return { ok: false, motif: "fichiers illisibles", manifeste }; }
  const attendus = new Map(manifeste.fichiers.map((f) => [f.chemin, f]));
  if (presents.length !== attendus.size) return { ok: false, motif: "fichiers manquants ou ajoutés", manifeste };
  for (const f of presents) {
    const a = attendus.get(f.chemin);
    if (!a || a.sha256 !== f.sha256 || a.taille !== f.taille) return { ok: false, motif: `fichier altéré (${f.chemin})`, manifeste };
  }
  return { ok: true, manifeste };
}

export async function listerSauvegardes() {
  const sv = dossierSauvegardes();
  let noms = [];
  try { noms = fs.readdirSync(sv).filter((n) => ID_SAUVEGARDE.test(n)); } catch { /* aucune */ }
  const liste = noms.sort().reverse().map((id) => {
    const v = verifierSauvegarde(id);
    const m = v.manifeste || {};
    return {
      id, cree: m.cree || null, operation: m.operation || null, perimetre: m.perimetre || null,
      fichiers: Array.isArray(m.fichiers) ? m.fichiers.length : null,
      taille: Array.isArray(m.fichiers) ? taille(m.fichiers) : null,
      integrite: v.ok ? "intacte" : v.incomplete ? "incomplete" : "alteree", motif: v.ok ? null : v.motif,
      phrase: phraseRestauration(id),
    };
  });
  const protection = await etatProtection(sv);
  return { dossier: sv, sauvegardes: liste, taille_totale: liste.reduce((n, s) => n + (s.taille || 0), 0), protection: { ok: protection.ok, motif: protection.ok ? null : protection.motif } };
}

// ---------------------------------------------------------------------------
// Exécution : instantané, état préparé, double renommage, journal.
// ---------------------------------------------------------------------------
const journalDe = (id) => path.join(dossierSauvegardes(), `.operation-${id}.json`);
const stagingDe = (id) => path.join(dossierSauvegardes(), `.preparation-${id}`);
const ETAPES = ["preparation", "deplacement", "protection", "finalisation"];
function ecrireJournal(j) {
  const tmp = `${journalDe(j.id)}.tmp`;
  try { fs.rmSync(tmp, { force: true }); } catch { /* */ }
  ecrireFichierDurable(tmp, JSON.stringify(j, null, 2));
  renommer(tmp, journalDe(j.id));
}
const nouvelId = () => `${new Date(horloge()).toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z")}-${randomBytes(4).toString("hex")}`;

function ecrireManifeste(j) {
  const m = { v: 2, id: j.id, cree: j.cree, operation: j.operation, perimetre: j.perimetre, source: j.source || null, dossier: j.runtime, fichiers: j.fichiers };
  m.signature = signer(m);
  const f = path.join(j.destination, "manifest.json");
  if (!fs.existsSync(f)) { ecrireFichierDurable(f, JSON.stringify(m, null, 2)); fsyncDossier(path.dirname(f)); }
}

async function appliquer(operation, perimetre, sauvegarde, prepare) {
  const sv = dossierSauvegardes();
  const rt = runtime();
  if (dedans(rt, sv) || dedans(sv, rt)) throw erreur(409, "Le dossier des sauvegardes et le dossier des données ne doivent pas être l'un dans l'autre : opération refusée.");
  await assurerCle();
  const protection = await protegerDossierSauvegardes(sv);
  if (!protection.ok) throw erreur(409, `Sauvegarde impossible : le dossier des sauvegardes ne peut pas être protégé (${protection.motif}). Rien n'a été modifié.`);
  if (fs.statSync(sv).dev !== fs.statSync(path.dirname(rt)).dev) throw erreur(409, "Le dossier des sauvegardes n'est pas sur le même disque que les données : opération refusée (déplacement atomique impossible).");
  const besoin = taille(prepare.actuels) + taille(prepare.finals) + MARGE_DISQUE;
  // D-7 : jamais de suppression automatique ; si l'espace manque (ou ne peut pas
  // être mesuré), l'opération est refusée.
  let libre;
  try { libre = espaceLibre(sv); } catch (err) { throw erreur(409, `Espace disque disponible non mesurable (${err.code || err.name}) : rien n'a été modifié.`); }
  if (!(libre >= besoin)) throw erreur(409, `Espace disque insuffisant (${besoin} octets nécessaires, ${libre} disponibles) : rien n'a été modifié. Les sauvegardes ne sont jamais supprimées automatiquement ; libérez de la place vous-même.`);
  const id = nouvelId();
  const runtimeExiste = fs.existsSync(rt);
  const j = { v: 2, id, cree: new Date(horloge()).toISOString(), operation, perimetre: perimetre || null, source: sauvegarde || null, runtime: rt, staging: stagingDe(id), destination: path.join(sv, id), runtime_existait: runtimeExiste, fichiers: prepare.actuels, etape: "preparation" };
  ecrireJournal(j);
  try {
    // 1. Nouvel état, préparé DANS le dossier protégé des sauvegardes (même
    //    disque), puis vérifié.
    fs.mkdirSync(j.staging, { mode: 0o700 });
    for (const [rel, entree] of prepare.plan) {
      const c = contenuPlan(entree);
      if (entree.sha256 && sha256(c) !== entree.sha256) throw erreur(409, `Fichier altéré pendant la restauration (${rel}) : rien n'a été modifié.`);
      ecrireFichierDurable(path.join(j.staging, ...rel.split("/")), c);
      point("preparation");
    }
    const verif = inventaire(j.staging, { exigerSur: false });
    if (JSON.stringify(verif.map((f) => [f.chemin, f.sha256])) !== JSON.stringify(prepare.finals.map((f) => [f.chemin, f.sha256]))) throw erreur(500, "Vérification du nouvel état échouée : rien n'a été modifié.");
    // L'état actuel n'a pas changé depuis l'aperçu (maintenance active : aucune écriture possible).
    if (JSON.stringify(inventaire(rt)) !== JSON.stringify(prepare.actuels)) throw erreur(409, "Les données ont changé pendant la préparation : rien n'a été modifié.");
  } catch (err) {
    if (err.simulee) throw err;
    abandonner(j);
    throw err;
  }
  try {
    // 2. L'état actuel rejoint la sauvegarde…
    j.etape = "deplacement";
    ecrireJournal(j);
    if (runtimeExiste) {
      fs.mkdirSync(j.destination, { mode: 0o700 });
      renommer(rt, path.join(j.destination, "donnees"));
    }
    point("apres-deplacement");
    // 3. …et doit y être protégé AVANT la mise en place du nouvel état : sinon
    //    retour en arrière complet (fail-closed, rien n'est perdu).
    j.etape = "protection";
    ecrireJournal(j);
    const p2 = await protegerDossierSauvegardes(sv);
    if (!p2.ok) {
      annuler(j);
      throw erreur(409, `La sauvegarde n'a pas pu être protégée (${p2.motif}) : opération annulée, vos données sont restées en place.`, { annulee: true });
    }
    // 4. Mise en place du nouvel état.
    renommer(j.staging, rt);
    point("apres-mise-en-place");
    j.etape = "finalisation";
    ecrireJournal(j);
    finaliser(j);
  } catch (err) {
    if (err.simulee || err.annulee) throw err;
    const reprise = await reprendreOperationsInterrompues();
    if (reprise.erreurs.length) throw erreur(500, `Opération interrompue (${reprise.erreurs[0]}) : aucune donnée supprimée ; reprise au prochain démarrage de Jurgenita.`, { bloquant: true });
    throw err;
  }
  const p3 = await protegerDossierSauvegardes(sv);
  if (!p3.ok) throw erreur(500, `Opération faite, mais la protection finale des sauvegardes a échoué (${p3.motif}) : la restauration reste refusée tant qu'elles ne sont pas reprotégées (Profil → Données et sauvegardes).`);
  return { ok: true, operation, perimetre: perimetre || null, sauvegarde_creee: runtimeExiste ? id : null, restauree: sauvegarde || null, details: prepare.apercu.details, avertissements: [] };
}

// Retour en arrière après le premier renommage (protection impossible) :
// l'état actuel retourne à sa place, l'état préparé est mis de côté.
function annuler(j) {
  const donnees = path.join(j.destination, "donnees");
  if (fs.existsSync(donnees) && !fs.existsSync(j.runtime)) renommer(donnees, j.runtime);
  supprimerDossierVide(j.destination);
  abandonner(j);
  if (fs.existsSync(journalDe(j.id))) throw Object.assign(erreur(500, "Annulation incomplète : reprise au prochain démarrage."), { bloquant: true });
}

// Seul cas où quelque chose est retiré : un dossier VIDE créé par l'opération.
function supprimerDossierVide(d) {
  try { if (fs.existsSync(d) && !fs.readdirSync(d).length) { fs.rmdirSync(d); fsyncDossier(path.dirname(d)); } } catch { /* laissé : signalé « incomplète » */ }
}

// Abandon : l'état préparé est mis de côté dans les sauvegardes (jamais supprimé).
function abandonner(j) {
  try { if (fs.existsSync(j.staging)) renommer(j.staging, path.join(dossierSauvegardes(), `${j.id}-abandonne`)); } catch { return; /* journal conservé : reprise */ }
  supprimerDossierVide(j.destination);
  try { fs.rmSync(journalDe(j.id), { force: true }); fsyncDossier(dossierSauvegardes()); } catch { /* */ }
}

function finaliser(j) {
  if (j.runtime_existait && fs.existsSync(path.join(j.destination, "donnees"))) ecrireManifeste(j);
  supprimerDossierVide(j.destination);
  fs.rmSync(journalDe(j.id), { force: true });
  fsyncDossier(dossierSauvegardes());
}

// Journal : seuls des chemins attendus sont acceptés (jamais de renommage
// guidé par un journal altéré).
function journalValide(nom, j) {
  return j && j.v === 2 && typeof j.id === "string" && ID_SAUVEGARDE.test(j.id) && nom === `.operation-${j.id}.json`
    && ETAPES.includes(j.etape) && typeof j.runtime === "string" && egal(j.runtime, runtime())
    && typeof j.staging === "string" && egal(j.staging, stagingDe(j.id))
    && typeof j.destination === "string" && egal(j.destination, path.join(dossierSauvegardes(), j.id))
    && typeof j.runtime_existait === "boolean" && Array.isArray(j.fichiers);
}

// Reprise d'une opération, d'après l'ÉTAT RÉEL DU DISQUE (un journal peut être
// en retard sur les renommages après une coupure de courant).
function reprendreUne(j) {
  const rtE = fs.existsSync(j.runtime);
  const stE = fs.existsSync(j.staging);
  const donE = fs.existsSync(path.join(j.destination, "donnees"));
  if (rtE && !donE) {
    // Rien n'a quitté le dossier des données (ou aucun dossier n'existait et
    // l'état préparé est déjà en place) : l'opération est abandonnée / close.
    if (stE) { abandonner(j); return `${j.id} : opération abandonnée avant tout déplacement, données inchangées`; }
    if (!j.runtime_existait && j.etape !== "preparation") { finaliser(j); return `${j.id} : opération ${j.operation} terminée après interruption`; }
    abandonner(j);
    return `${j.id} : opération abandonnée, données inchangées`;
  }
  if (!rtE && donE) {
    if (stE) {
      renommer(j.staging, j.runtime);
      finaliser(j);
      return `${j.id} : opération ${j.operation} terminée après interruption`;
    }
    // État préparé introuvable : l'état précédent retourne à sa place.
    renommer(path.join(j.destination, "donnees"), j.runtime);
    abandonner(j);
    return `${j.id} : état préparé introuvable, données précédentes remises en place`;
  }
  if (rtE && donE) {
    if (stE) abandonner({ ...j, destination: path.join(dossierSauvegardes(), `${j.id}-sans-objet`) });
    finaliser(j);
    return `${j.id} : opération ${j.operation} terminée après interruption`;
  }
  // Ni dossier des données ni sauvegarde.
  if (stE && !j.runtime_existait) { renommer(j.staging, j.runtime); finaliser(j); return `${j.id} : opération ${j.operation} terminée après interruption`; }
  throw erreur(500, `${j.id} : dossier des données et sauvegarde introuvables`);
}

// Reprise des opérations interrompues (au démarrage, et avant chaque opération).
// Les sauvegardes sont ensuite reprotégées ; un échec reste bloquant.
export async function reprendreOperationsInterrompues() {
  const sv = dossierSauvegardes();
  const resultat = { reprises: [], erreurs: [] };
  let journaux = [];
  try { journaux = fs.readdirSync(sv).filter((n) => /^\.operation-.+\.json$/.test(n)); } catch { return resultat; }
  for (const nom of journaux) {
    const j = lireJson(path.join(sv, nom), null);
    if (!journalValide(nom, j)) { resultat.erreurs.push(`journal invalide ou altéré : ${nom}`); continue; }
    try { resultat.reprises.push(reprendreUne(j)); } catch (err) { resultat.erreurs.push(`${j.id} : ${err.code || err.message}`); }
  }
  if (journaux.length && !resultat.erreurs.length) {
    const p = await protegerDossierSauvegardes(sv);
    if (!p.ok) resultat.erreurs.push(`protection des sauvegardes après reprise : ${p.motif}`);
  }
  return resultat;
}

// États incohérents sans journal (coupure, manipulation) : l'application ne
// doit pas démarrer normalement.
export function detecterIncoherences() {
  const sv = dossierSauvegardes();
  const problemes = [];
  let noms = [];
  try { noms = fs.readdirSync(sv); } catch { return problemes; }
  const journaux = new Set(noms.filter((n) => /^\.operation-.+\.json$/.test(n)).map((n) => n.slice(11, -5)));
  for (const n of noms) {
    const m = n.match(/^\.preparation-(.+)$/);
    if (m && !journaux.has(m[1])) problemes.push(`état préparé orphelin : ${path.join(sv, n)}`);
    if (ID_SAUVEGARDE.test(n) && !journaux.has(n) && !fs.existsSync(path.join(sv, n, "manifest.json")) && fs.existsSync(path.join(sv, n, "donnees"))) {
      problemes.push(`sauvegarde sans manifeste : ${path.join(sv, n)}`);
    }
  }
  if (!fs.existsSync(runtime()) && noms.some((n) => ID_SAUVEGARDE.test(n))) problemes.push(`dossier des données absent (${runtime()}) alors que des sauvegardes existent`);
  return problemes;
}

// Contenus servant à l'amorçage du registre : calendriers actuels et sauvegardes (lecture seule).
function contenusPourAmorcage() {
  const contenus = [];
  for (const [marque, liste] of calendriersActuels()) for (const item of liste) contenus.push({ marque, item, source: "migration" });
  let noms = [];
  try { noms = fs.readdirSync(dossierSauvegardes()).filter((n) => ID_SAUVEGARDE.test(n) || /-abandonne$/.test(n)); } catch { /* aucune */ }
  for (const n of noms) {
    const base = path.join(dossierSauvegardes(), n, ...(n.endsWith("-abandonne") ? [] : ["donnees"]), "brands");
    let marques = [];
    try { marques = fs.readdirSync(base).filter((x) => NOM_BRAND.test(x)); } catch { continue; }
    for (const marque of marques) {
      // Calendrier corrompu dans une sauvegarde : ignoré ici, car cette
      // sauvegarde ne peut de toute façon pas être restaurée (lecture stricte
      // de planRestauration, V-11).
      const l = lireJson(path.join(base, marque, "calendar.json"), []);
      if (Array.isArray(l)) for (const item of l) contenus.push({ marque, item, source: "migration-sauvegarde" });
    }
  }
  return contenus;
}

// Au démarrage : reprise, contrôle de cohérence, amorçage du registre.
// Retourne { ok, messages, problemes } ; si !ok, l'application reste indisponible.
export async function demarrer() {
  const messages = [];
  const reprise = await reprendreOperationsInterrompues();
  messages.push(...reprise.reprises);
  const problemes = [...reprise.erreurs, ...detecterIncoherences()];
  if (problemes.length) return { ok: false, messages, problemes };
  let epoque;
  try { epoque = registre.lire(runtime()).epoque; } catch (err) {
    if (err.status !== 409) throw err;
    return { ok: false, messages, problemes: [`registre des publications : ${err.message}`] };
  }
  if (epoque) return { ok: true, messages, problemes };
  let contenus;
  try { contenus = contenusPourAmorcage(); } catch (err) {
    // Calendrier actuel corrompu (V-11) : amorçage reporté au prochain
    // démarrage, sans rien inscrire (un amorçage incomplet fixerait l'époque
    // sans l'historique de ce calendrier). Les maintenances restent refusées
    // tant que le registre n'est pas initialisé.
    if (!err.donneesCorrompues) throw err;
    messages.push(`initialisation du registre des publications reportée : ${err.message}`);
    return { ok: true, messages, problemes };
  }
  try {
    const a = registre.amorcer(runtime(), contenus);
    if (a.fait) messages.push(`registre des publications initialisé (${a.inscrits} publication(s) historique(s) inscrite(s))`);
  } catch (err) {
    // Registre illisible : indisponible. Toute autre erreur (ex. liste des
    // marques abîmée) reste une erreur fatale, comme avant V-12.
    if (err.status !== 409) throw err;
    return { ok: false, messages, problemes: [`registre des publications : ${err.message}`] };
  }
  return { ok: true, messages, problemes };
}

// ---------------------------------------------------------------------------
// Confirmation en deux temps (jeton à usage unique).
// ---------------------------------------------------------------------------
const jetons = new Map();
function purger() {
  const t = horloge();
  for (const [k, v] of jetons) if (v.expire <= t) jetons.delete(k);
  while (jetons.size > 20) jetons.delete(jetons.keys().next().value);
}

function lireDemande(body) {
  const operation = body?.operation;
  if (operation === "reinitialisation") {
    if (!PERIMETRES.includes(body.perimetre)) throw erreur(400, "Périmètre inconnu (DEMO ou TOUT)");
    return { operation, perimetre: body.perimetre, sauvegarde: null, phrase: PHRASES[body.perimetre] };
  }
  if (operation === "restauration") {
    if (typeof body.sauvegarde !== "string" || !ID_SAUVEGARDE.test(body.sauvegarde)) throw erreur(400, "Sauvegarde inconnue");
    return { operation, perimetre: null, sauvegarde: body.sauvegarde, phrase: phraseRestauration(body.sauvegarde) };
  }
  throw erreur(400, "Opération inconnue (reinitialisation ou restauration)");
}

async function controlesCommuns() {
  const v = verifierDossierRuntime(runtime());
  if (!v.ok) throw erreur(409, v.message);
  const reprise = await reprendreOperationsInterrompues();
  if (reprise.erreurs.length) throw erreur(409, `Une opération précédente n'a pas pu être reprise (${reprise.erreurs[0]}) : rien n'a été modifié.`);
  const incoherences = detecterIncoherences();
  if (incoherences.length) throw erreur(409, `État des sauvegardes incohérent (${incoherences[0]}) : opération refusée, rien n'a été modifié.`);
  verifierPublications();
  return v;
}

export async function preparer(body) {
  const d = lireDemande(body);
  if (store.enMaintenance()) throw erreur(409, "Une opération de maintenance est déjà en cours : réessayez dans un instant.");
  const v = await controlesCommuns();
  if (store.enMaintenance()) throw erreur(409, "Une opération de maintenance est déjà en cours : réessayez dans un instant.");
  // Migration des publications antérieures (une seule fois, avant tout aperçu).
  registre.amorcer(runtime(), contenusPourAmorcage());
  if (!v.existe && d.operation === "reinitialisation") throw erreur(409, "Rien à réinitialiser : les données d'origine sont déjà en place.");
  const p = construirePlan(d.operation, d.perimetre, d.sauvegarde);
  const changements = [...p.apercu.modifies, ...p.apercu.retires, ...p.apercu.ajoutes].filter((c) => c !== MARQUEUR);
  if (d.operation === "reinitialisation" && !changements.length) throw erreur(409, "Rien à réinitialiser dans ce périmètre : aucune donnée ne serait modifiée.");
  purger();
  const jeton = randomBytes(32).toString("base64url");
  const expire = horloge() + DUREE_JETON_MS;
  jetons.set(jeton, { ...d, empreinte: p.empreinte, expire });
  return { jeton, expire_le: new Date(expire).toISOString(), phrase: d.phrase, apercu: p.apercu };
}

export async function executer(body) {
  const jeton = typeof body?.jeton === "string" ? body.jeton : "";
  const t = jetons.get(jeton);
  jetons.delete(jeton); // usage unique, quoi qu'il arrive ensuite
  if (!t) throw erreur(409, "Jeton de confirmation invalide ou déjà utilisé : préparez de nouveau l'opération.");
  if (t.expire <= horloge()) throw erreur(409, "Jeton de confirmation expiré (2 minutes) : préparez de nouveau l'opération.");
  if (body.operation !== t.operation || (body.perimetre ?? null) !== t.perimetre || (body.sauvegarde ?? null) !== t.sauvegarde) {
    throw erreur(409, "Ce jeton a été préparé pour une autre opération : rien n'a été modifié.");
  }
  if (body.phrase !== t.phrase) throw erreur(400, `Phrase de confirmation incorrecte : tapez exactement « ${t.phrase} ».`);
  store.debutMaintenance(t.operation);
  let bloque = false;
  try {
    await controlesCommuns();
    if (!registre.lire(runtime()).epoque) throw erreur(409, "Registre des publications non initialisé : préparez de nouveau l'opération.");
    const p = construirePlan(t.operation, t.perimetre, t.sauvegarde);
    if (p.empreinte !== t.empreinte) throw erreur(409, "Les données ont changé depuis l'aperçu : rien n'a été modifié. Préparez de nouveau l'opération.");
    if (!fs.existsSync(runtime()) && t.operation === "reinitialisation") throw erreur(409, "Rien à réinitialiser.");
    return await appliquer(t.operation, t.perimetre, t.sauvegarde, p);
  } catch (err) {
    if (err.bloquant) bloque = true;
    throw err;
  } finally {
    if (!bloque) store.finMaintenance();
  }
}
