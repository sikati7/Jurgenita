// Publication des contenus du calendrier. Un contenu part seulement s'il est
// « approuvé » (par vous ou par le client) et que son heure est passée.
//
// Prévention des doubles publications (V-04). Le programmateur et le bouton
// « Publier maintenant » passent par la MÊME fonction, publishNow, qui :
// 1. prend un verrou par contenu ET par destination (marque, contenu, réseau,
//    compte), de façon synchrone : une deuxième demande concurrente est
//    refusée (409) au lieu d'attendre puis de republier ;
// 2. enregistre durablement « publication en cours » AVANT l'appel au réseau
//    social : le contenu n'est plus « approuvé », aucun autre chemin (autre
//    passage du programmateur, autre onglet, redémarrage) ne le reprend ;
// 3. enregistre le résultat : « publié » avec l'identifiant renvoyé par la
//    plateforme, « échec » si la plateforme a clairement refusé, ou « à
//    vérifier » si le résultat est incertain (réseau coupé, délai dépassé,
//    réponse illisible, erreur serveur de la plateforme, arrêt du serveur
//    pendant l'appel). Un contenu « à vérifier » n'est JAMAIS republié
//    automatiquement : Meta n'offre pas de clé d'idempotence, la publication a
//    pu être acceptée. Vous confirmez vous-même s'il est publié ou non.
// Republier un contenu déjà publié demande une procédure explicite
// (prepareRepublication), qui le renvoie dans le circuit de validation.
//
// Approbation liée au contenu (V-08) : publishNow et le programmateur refusent
// tout contenu dont l'approbation est absente ou ne correspond plus à sa
// version actuelle (empreinte SHA-256, voir approbation.js). Le contenu est
// alors renvoyé à une nouvelle validation, jamais publié.
import { randomUUID } from "node:crypto";
import * as brands from "./brands.js";
import * as sources from "./sources.js";
import * as meta from "./connectors/meta.js";
import { approbationValide, statutApresRetrait, programmation, libelleProbleme } from "./approbation.js";
import { fuseauMarque } from "./temps.js";
import * as store from "./store.js";
import * as registre from "./registre-publications.js";
import { redact } from "./redact.js";

// V-12 : pendant une maintenance des données (sauvegarde, réinitialisation,
// restauration), aucune publication ne démarre et le programmateur est en pause.
const EN_MAINTENANCE = "Maintenance des données en cours : aucune publication n'est lancée. Réessayez dans un instant.";

// Statuts d'un contenu, dans l'ordre du circuit de validation.
export const STATUTS = ["idée", "brouillon", "en validation", "modifs demandées", "approuvé", "publication en cours", "publié", "à vérifier", "à publier manuellement", "échec"];
// Statuts que seul le circuit de publication peut poser ou quitter.
export const STATUTS_PUBLICATION = ["publication en cours", "publié", "à vérifier"];

const EN_COURS = "publication en cours";
const A_VERIFIER = "à vérifier";
const erreur = (status, message) => Object.assign(new Error(message), { status });
const DEJA_EN_COURS = "Publication déjà en cours pour ce contenu : rien n'a été envoyé une deuxième fois.";

// ---------------------------------------------------------------------------
// Verrou par contenu et par destination (dans ce processus).
// ---------------------------------------------------------------------------
const verrous = new Map(); // clé → { tentative, debut }
const cle = (brand, id, dest) => JSON.stringify([brand, id, dest]);

// Destination réelle : le réseau et le compte visé.
export function destination(cfg, plateforme) {
  if (plateforme === "Instagram") return `instagram:${cfg.igUserId}`;
  if (plateforme === "Facebook") return `facebook:${cfg.pageId}`;
  return String(plateforme);
}

// Prend le verrou de façon synchrone, ou refuse tout de suite (409).
export function acquerirVerrou(brand, id, dest) {
  const k = cle(brand, id, dest);
  if (verrous.has(k)) throw erreur(409, DEJA_EN_COURS);
  const v = { tentative: randomUUID(), debut: new Date().toISOString() };
  verrous.set(k, v);
  return { ...v, liberer: () => { if (verrous.get(k) === v) verrous.delete(k); } };
}

export const verrouille = (brand, id, dest) => verrous.has(cle(brand, id, dest));
// Nombre de publications en cours dans ce processus (contrôlé avant toute maintenance, V-12).
export const verrousActifs = () => verrous.size;

// V-08 : contenu « approuvé » sans approbation valide (ancienne donnée, contenu
// modifié, empreinte altérée) → renvoyé à une nouvelle validation.
const APPROBATION_INVALIDE = "Approbation absente ou ne correspondant plus à ce contenu : il doit être de nouveau approuvé avant publication.";
function renvoyerEnValidation(brand, item) {
  const statut = statutApresRetrait(item.approbation);
  sources.updateCalendarItem(brand, item.id, { statut, approbation: null, erreur: APPROBATION_INVALIDE });
  return statut;
}
const verrouilleContenu = (brand, id) => [...verrous.keys()].some((k) => { const [b, i] = JSON.parse(k); return b === brand && i === id; });

// ---------------------------------------------------------------------------
// Publication (chemin unique : programmateur et bouton « Publier maintenant »).
// ---------------------------------------------------------------------------
export async function publishNow(brand, id) {
  if (store.enMaintenance()) throw erreur(409, EN_MAINTENANCE);
  // État actuel, relu ici ; identifiant en double → 409, rien n'est publié.
  const item = sources.calendarItem(brand, id);
  if (!item) throw erreur(404, "Contenu introuvable");
  if (item.statut === EN_COURS) throw erreur(409, DEJA_EN_COURS);
  if (item.statut === "publié") throw erreur(409, "Ce contenu est déjà publié. Pour le publier à nouveau, utilisez « Préparer une nouvelle publication ».");
  if (item.statut === A_VERIFIER) throw erreur(409, "Le résultat de la dernière publication est incertain : vérifiez sur le réseau social et indiquez s'il est publié avant toute nouvelle tentative.");
  if (item.statut !== "approuvé") throw erreur(400, "Seul un contenu approuvé peut être publié");
  if (item.demo) throw erreur(400, "Contenu de démonstration : il n'est jamais publié pour de vrai");
  if (!approbationValide(item)) {
    const statut = renvoyerEnValidation(brand, item);
    throw Object.assign(erreur(409, `${APPROBATION_INVALIDE} Statut : « ${statut} ».`), { approbationInvalide: true });
  }
  const cfg = brands.config(brand).meta;
  if (!meta.canPublish(cfg, item.plateforme)) {
    throw Object.assign(erreur(400, `${item.plateforme} n'est pas connecté pour publier automatiquement : publiez-le à la main`), { nonConnecte: true });
  }
  const dest = destination(cfg, item.plateforme);
  // V-12 (C-1) : le registre durable fait foi, même si le calendrier a été
  // restauré ou modifié. Registre illisible → 409 (lire() le signale).
  const historiqueReg = registre.lire(store.dossierRuntime()).get(`${brand}\0${id}`);
  if (historiqueReg?.ouvertes.length) {
    throw erreur(409, "Une tentative de publication précédente de ce contenu n'a pas de résultat connu : vérifiez sur le réseau social avant toute nouvelle tentative.");
  }
  const precedentes = Array.isArray(item.publications_precedentes) ? item.publications_precedentes.length : 0;
  if (historiqueReg && historiqueReg.publications > precedentes) {
    throw erreur(409, "Ce contenu a déjà été publié (registre des publications). Pour le publier à nouveau, utilisez « Préparer une nouvelle publication ».");
  }
  // Les contrôles ci-dessus, le verrou et l'état durable ci-dessous s'exécutent
  // d'un seul tenant (aucun await) : aucune autre demande ne peut s'intercaler.
  const verrou = acquerirVerrou(brand, id, dest);
  try {
    // V-12 (C-1) : tentative inscrite au registre durable AVANT l'appel au réseau
    // social ; si elle ne peut pas l'être, rien n'est publié.
    registre.inscrire(store.dossierRuntime(), { marque: brand, id, type: "tentative", tentative: verrou.tentative, destination: dest });
  } catch (err) {
    verrou.liberer();
    throw err;
  }
  try {
    sources.updateCalendarItem(brand, id, { statut: EN_COURS, publication: { destination: dest, tentative: verrou.tentative, debut: verrou.debut }, erreur: "" });
  } catch (err) {
    // Rien n'a été envoyé : la tentative est close « non publié » (sinon elle
    // reste ouverte et bloque, par prudence, toute nouvelle tentative).
    try { registre.inscrire(store.dossierRuntime(), { marque: brand, id, type: "non_publie", tentative: verrou.tentative }); } catch { /* reste ouverte : prudent */ }
    verrou.liberer();
    throw err;
  }
  try {
    let postId;
    try {
      postId = await meta.publish(cfg, item);
    } catch (err) {
      if (err.incertain) {
        sources.updateCalendarItem(brand, id, {
          statut: A_VERIFIER,
          // V-17 : message de la plateforme masqué avant d'être enregistré.
          erreur: `Résultat incertain (${redact(err.message)}) : la publication a peut-être été acceptée. Vérifiez sur ${item.plateforme} avant toute nouvelle tentative.`,
        });
        throw Object.assign(new Error(`${item.plateforme} : résultat incertain, vérifiez la publication sur le réseau social avant de réessayer.`), { incertain: true });
      }
      // Refus clair de la plateforme : rien n'a été publié (le registre le note).
      try { registre.inscrire(store.dossierRuntime(), { marque: brand, id, type: "non_publie", tentative: verrou.tentative, destination: dest }); } catch { /* reste considéré comme peut-être publié : prudent */ }
      sources.updateCalendarItem(brand, id, { statut: "échec", erreur: redact(err.message), publication: null }); // V-17
      throw err;
    }
    try { registre.inscrire(store.dossierRuntime(), { marque: brand, id, type: "publie", post_id: postId, tentative: verrou.tentative, destination: dest }); } catch { /* la tentative est déjà inscrite : le contenu reste considéré comme publié */ }
    return sources.updateCalendarItem(brand, id, { statut: "publié", post_id: postId || "", publie_le: new Date().toISOString(), erreur: "", publication: null });
  } finally {
    verrou.liberer();
  }
}

// ---------------------------------------------------------------------------
// Publications interrompues (arrêt ou redémarrage pendant l'appel au réseau
// social) : « publication en cours » sans verrou actif dans ce processus. Le
// résultat est inconnu : « à vérifier », jamais republiées automatiquement.
// ---------------------------------------------------------------------------
export function recupererPublicationsInterrompues() {
  const repris = [];
  for (const brand of brands.list()) {
    for (const item of sources.calendar(brand.id)) {
      if (item.statut !== EN_COURS || verrouilleContenu(brand.id, item.id)) continue;
      const repriseFaite = sources.updateCalendarItemIf(brand.id, item.id, (x) => x.statut === EN_COURS && !verrouilleContenu(brand.id, x.id), {
        statut: A_VERIFIER,
        erreur: `Publication interrompue (arrêt ou redémarrage de Jurgenita pendant l'envoi) : elle a peut-être été acceptée. Vérifiez sur ${item.plateforme} avant toute nouvelle tentative.`,
      });
      if (!repriseFaite) continue;
      repris.push({ marque: brand.id, nom: brand.nom, id: item.id, plateforme: item.plateforme, sujet: item.sujet });
    }
  }
  return repris;
}

// Après vérification sur le réseau social : vous indiquez le résultat réel.
export function resolveUncertain(brand, id, { publie, post_id } = {}) {
  if (store.enMaintenance()) throw erreur(409, EN_MAINTENANCE);
  const item = sources.calendarItem(brand, id);
  if (!item) throw erreur(404, "Contenu introuvable");
  if (item.statut !== A_VERIFIER) throw erreur(409, "Ce contenu n'attend pas de vérification");
  if (publie === true) {
    registre.inscrire(store.dossierRuntime(), { marque: brand, id, type: "publie", post_id: typeof post_id === "string" ? post_id.trim() : "", destination: item.publication?.destination, source: "verification" });
    return sources.updateCalendarItem(brand, id, { statut: "publié", post_id: typeof post_id === "string" ? post_id.trim().slice(0, 200) : "", publie_le: new Date().toISOString(), verifie_manuellement: true, erreur: "", publication: null });
  }
  if (publie === false) {
    registre.inscrire(store.dossierRuntime(), { marque: brand, id, type: "non_publie", source: "verification" });
    return sources.updateCalendarItem(brand, id, { statut: "échec", erreur: "Non publié (vérifié par vous). Remettez-le en brouillon pour le relancer dans le circuit de validation.", publication: null });
  }
  throw erreur(400, "Indiquez si le contenu est publié (publie : true ou false)");
}

// ---------------------------------------------------------------------------
// Publication faite à la main (Lot F1, D2).
// ---------------------------------------------------------------------------
// Un contenu « à publier manuellement » (compte non connecté, plateforme sans
// publication automatique, contenu de démonstration) est publié par vous sur le
// réseau social ; vous confirmez ensuite ici qu'il est en ligne. Ce constat est
// distinct de l'approbation : l'approbation (client ou agence) autorise la
// publication, la confirmation dit qu'elle a eu lieu. Elle n'est acceptée que :
// - hors maintenance (V-12) ;
// - pour un contenu existant, désigné sans ambiguïté (409 si doublon) ;
// - au statut exact « à publier manuellement » (jamais « approuvé » directement) ;
// - sans publication en cours pour ce contenu (V-04) ;
// - avec une approbation valide pour sa version actuelle (V-08 : jamais un
//   contenu non approuvé ou modifié depuis, démonstration comprise) ;
// - si le registre ne connaît ni tentative sans résultat, ni publication non
//   reprise dans l'historique du contenu (V-04 / V-12 C-1).
// Tous les contrôles, l'inscription au registre et l'écriture s'exécutent d'un
// seul tenant (aucune attente) : aucune autre demande ne peut s'intercaler. Un
// refus ne modifie rien et n'inscrit rien. L'approbation est conservée : un
// contenu approuvé par le client reste visible pour lui, publié.
//
// Reprise (F-1) : le registre est toujours écrit AVANT le calendrier (une
// publication n'est jamais sans trace). Si l'écriture du calendrier a échoué
// juste après, le registre compte exactement UNE publication de plus que
// l'historique du contenu, et cette dernière publication est manuelle : une
// nouvelle confirmation termine alors l'écriture du calendrier SANS rien
// inscrire de nouveau (reprise idempotente). Tout autre écart (publication
// automatique, vérification, historique, plusieurs publications en trop) est
// refusé. Les autres contrôles (statut, verrou, approbation) s'appliquent
// identiquement à la reprise.
const A_PUBLIER_MANUELLEMENT = "à publier manuellement";
const REF_MAX = 200;
export function confirmerPublicationManuelle(brand, id, { post_id } = {}) {
  if (store.enMaintenance()) throw erreur(409, EN_MAINTENANCE);
  if (post_id !== undefined && (typeof post_id !== "string" || post_id.length > REF_MAX || /[\x00-\x1f\x7f\u2028\u2029]/.test(post_id))) {
    throw erreur(400, `Référence de publication invalide (une ligne, ${REF_MAX} caractères au plus).`);
  }
  const item = sources.calendarItem(brand, id); // 409 si l'identifiant est en double
  if (!item) throw erreur(404, "Contenu introuvable");
  if (item.statut !== A_PUBLIER_MANUELLEMENT) {
    throw erreur(409, "Seul un contenu « à publier manuellement » peut être confirmé comme publié à la main.");
  }
  if (verrouilleContenu(brand, id)) throw erreur(409, DEJA_EN_COURS);
  if (!approbationValide(item)) {
    throw erreur(409, "Approbation absente ou ne correspondant plus à ce contenu : la publication ne peut pas être confirmée. Remettez-le en brouillon et faites-le approuver de nouveau.");
  }
  const historiqueReg = registre.lire(store.dossierRuntime()).get(`${brand}\0${id}`); // registre illisible → 409
  if (historiqueReg?.ouvertes.length) {
    throw erreur(409, "Une tentative de publication précédente de ce contenu n'a pas de résultat connu : vérifiez sur le réseau social avant de confirmer.");
  }
  const precedentes = Array.isArray(item.publications_precedentes) ? item.publications_precedentes.length : 0;
  const reprise = Boolean(historiqueReg) && historiqueReg.publications === precedentes + 1 && historiqueReg.derniereSource === "manuel";
  if (historiqueReg && historiqueReg.publications > precedentes && !reprise) {
    throw erreur(409, "Ce contenu a déjà été publié (registre des publications) : rien n'a été modifié.");
  }
  const demandee = typeof post_id === "string" ? post_id.trim() : "";
  // Reprise : la référence déjà inscrite au registre fait foi (trace jamais réécrite).
  const ref = reprise ? (historiqueReg.dernierPostId || demandee) : demandee;
  if (!reprise) registre.inscrire(store.dossierRuntime(), { marque: brand, id, type: "publie", post_id: ref, destination: String(item.plateforme || ""), source: "manuel" });
  return sources.updateCalendarItem(brand, id, { statut: "publié", post_id: ref, publie_le: new Date().toISOString(), publie_manuellement: true, erreur: "", publication: null });
}

// Procédure explicite de nouvelle publication d'un contenu déjà publié : il
// repart en brouillon (donc repasse par la validation) ; la publication
// précédente est conservée dans l'historique.
export function prepareRepublication(brand, id) {
  const item = sources.calendarItem(brand, id);
  if (!item) throw erreur(404, "Contenu introuvable");
  if (item.statut !== "publié") throw erreur(409, "Seul un contenu publié peut être préparé pour une nouvelle publication");
  const precedentes = [...(Array.isArray(item.publications_precedentes) ? item.publications_precedentes : []), { post_id: item.post_id || "", publie_le: item.publie_le || "" }];
  return sources.updateCalendarItem(brand, id, { statut: "brouillon", post_id: "", publie_le: "", verifie_manuellement: false, publie_manuellement: false, publications_precedentes: precedentes, approbation: null });
}

// Modification ou suppression d'un contenu depuis l'interface : interdites
// pendant une publication ; statut figé pour un contenu publié ou à vérifier
// (procédures dédiées ci-dessus) ; les statuts de publication ne se posent
// jamais à la main.
export function verifierModification(brand, id, changes = {}) {
  const item = sources.calendarItem(brand, id); // 409 si l'identifiant est en double
  if (!item) return;
  if (item.statut === EN_COURS || verrouilleContenu(brand, id)) throw erreur(409, "Publication en cours pour ce contenu : il ne peut pas être modifié ni supprimé pour l'instant.");
  if (!("statut" in changes) || changes.statut === item.statut) return;
  if (STATUTS_PUBLICATION.includes(item.statut)) {
    throw erreur(409, item.statut === "publié"
      ? "Ce contenu est déjà publié : utilisez « Préparer une nouvelle publication » pour le relancer."
      : "Le résultat de la dernière publication est incertain : indiquez d'abord s'il est publié ou non.");
  }
  if (STATUTS_PUBLICATION.includes(changes.statut)) throw erreur(400, "Ce statut est posé uniquement par la publication");
}

// F2c-2 : un contenu approuvé est dû quand l'instant de sa date et de son heure,
// lues dans le fuseau de SA marque (src/temps.js), est passé. Aucune heure de
// remplacement : sans date ou heure valides, il n'est jamais dû (D-d).
const aPublier = (item, fuseau, now) => {
  if (item?.statut !== "approuvé") return false;
  const p = programmation(item, fuseau);
  return p.ok && p.instant <= now.getTime();
};

// Ligne ajoutée aux messages quand l'heure programmée n'existait pas ce jour-là.
function noteAjustement(item, fuseau) {
  const p = programmation(item, fuseau);
  if (!p.ok || p.ajustement !== "inexistante") return "";
  return `\n\nL'heure programmée de ${item.heure} n'existe pas ce jour-là. L'horaire a été ajusté à ${p.heure}${p.date !== item.date ? ` le ${p.date}` : ""}.`;
}

// Fuseau effectif d'une marque, ou null si son profil est illisible (Q2 :
// jamais de repli sur Africa/Douala dans ce cas). Profil lisible sans fuseau
// valide : Africa/Douala (D-a).
function fuseauDeLaMarque(marque) {
  try {
    const profil = store.read("profile", marque);
    if (!profil || typeof profil !== "object" || Array.isArray(profil)) return null;
    return fuseauMarque(profil.fuseau);
  } catch {
    return null;
  }
}

// Signalements (F2c-2) : une fois par clé (marque, contenu, date, heure, fuseau
// effectif, code du problème), en mémoire pour ce processus. Console : écrite
// une fois. Telegram : réessayé au passage suivant tant que l'envoi échoue
// (notify qui lève ou renvoie false) ; jamais bloquant pour les autres marques.
const signalements = new Map(); // clé → { marque, telegram: boolean }
const cleSignalement = (...parties) => JSON.stringify(parties);

async function signaler(cle, marque, texte, notify) {
  let etat = signalements.get(cle);
  const nouveau = !etat;
  if (nouveau) {
    console.warn(`  ⚠ ${texte}`);
    etat = { marque, telegram: false };
    signalements.set(cle, etat);
  }
  if (!etat.telegram) {
    try {
      etat.telegram = (await notify(texte)) !== false;
    } catch {
      etat.telegram = false;
    }
  }
  return nouveau;
}

// Oubli des clés qui ne correspondent plus à un problème actuel : contenu
// corrigé, redevenu programmable, plus approuvé, supprimé ; marque supprimée ;
// profil redevenu lisible. Les clés d'une marque non examinée à ce passage
// (profil illisible) sont gardées.
function purgerSignalements(actives, marquesExaminees, marquesExistantes) {
  for (const [cle, etat] of signalements) {
    if (actives.has(cle)) continue;
    if (!marquesExistantes.has(etat.marque) || marquesExaminees.has(etat.marque)) signalements.delete(cle);
  }
}
export const _signalementsPourTests = () => new Map(signalements);
export const _reinitialiserSignalementsPourTests = () => signalements.clear();

// Appelé chaque minute. `notify` reçoit un texte à envoyer sur Telegram.
//
// Aucune décision n'est prise sur la liste lue au début du passage (P-1) :
// chaque contenu est relu juste avant d'être traité, car un passage attend le
// réseau social et le contenu a pu changer entre-temps (réapprobation,
// publication manuelle, modification). Le contrôle d'approbation (V-08) est
// fait uniquement par publishNow, sur cet état relu.
export async function tick(notify = async () => {}, now = new Date()) {
  const done = [];
  if (store.enMaintenance() || store.indisponibilite()) return done; // V-12 : programmateur en pause
  for (const r of recupererPublicationsInterrompues()) {
    await notify(`⚠ ${r.nom} — publication interrompue sur ${r.plateforme} : « ${r.sujet} ». Vérifiez si elle est en ligne avant toute nouvelle tentative.`);
    done.push({ marque: r.marque, id: r.id, statut: A_VERIFIER });
  }
  const marquesListe = brands.list();
  const actives = new Set();
  const examinees = new Set();
  for (const brand of marquesListe) {
    const fuseau = fuseauDeLaMarque(brand.id);
    if (fuseau === null) {
      // Q2 : profil illisible → rien n'est publié pour cette marque à ce passage.
      const cle = cleSignalement(brand.id, "PROFIL_ILLISIBLE");
      actives.add(cle);
      if (await signaler(cle, brand.id, `${brand.nom} — profil illisible : aucune publication programmée pour cette marque tant qu'il n'est pas réparé (rien n'a été modifié).`, notify)) {
        done.push({ marque: brand.id, statut: null, probleme: "PROFIL_ILLISIBLE" });
      }
      continue;
    }
    examinees.add(brand.id);
    const calendrier = sources.calendar(brand.id);
    for (const x of calendrier) {
      if (x?.statut !== "approuvé") continue;
      const p = programmation(x, fuseau);
      if (p.ok) continue;
      const cle = cleSignalement(brand.id, x.id, x.date ?? null, x.heure ?? null, fuseau, p.code);
      actives.add(cle);
      const texte = `${brand.nom} — « ${x.sujet} » (${x.plateforme}) est approuvé mais ne sera pas publié : ${libelleProbleme(p.code)} (fuseau ${fuseau}). Corrigez sa date et son heure dans le calendrier.`;
      if (await signaler(cle, brand.id, texte, notify)) done.push({ marque: brand.id, id: x.id, statut: "approuvé", probleme: p.code });
    }
    const ids = [...new Set(calendrier.filter((x) => aPublier(x, fuseau, now)).map((x) => x.id))];
    for (const id of ids) {
      let item;
      try {
        item = sources.calendarItem(brand.id, id);
      } catch {
        continue; // identifiant en double : rien n'est touché
      }
      if (!item || !aPublier(item, fuseau, now)) continue;
      const note = noteAjustement(item, fuseau);
      // Les contenus de démonstration ne partent jamais sur un vrai compte.
      if (item.demo) {
        const fait = sources.updateCalendarItemIf(brand.id, id, (x) => x.demo && aPublier(x, fuseau, now), { statut: "à publier manuellement" });
        if (fait) {
          await notify(`⏰ ${brand.nom} — c'est l'heure de publier sur ${item.plateforme} : « ${item.sujet} »\n\n${item.legende || ""}${note}`);
          done.push({ marque: brand.id, id, statut: "à publier manuellement" });
        }
        continue;
      }
      try {
        await publishNow(brand.id, id);
        await notify(`✅ ${brand.nom} — publié sur ${item.plateforme} : « ${item.sujet} »${note}`);
        done.push({ marque: brand.id, id, statut: "publié" });
      } catch (err) {
        // V-08 : approbation absente ou périmée → publishNow a renvoyé le contenu en validation.
        if (err.approbationInvalide) {
          const statut = sources.calendarItem(brand.id, id)?.statut;
          await notify(`⚠ ${brand.nom} — « ${item.sujet} » (${item.plateforme}) n'a pas été publié : son approbation ne correspond pas au contenu actuel. Il est repassé « ${statut} ».`);
          done.push({ marque: brand.id, id, statut });
          continue;
        }
        // Compte non connecté : publication à faire à la main, seulement si le
        // contenu est toujours approuvé, avec une approbation valide.
        if (err.nonConnecte) {
          const fait = sources.updateCalendarItemIf(brand.id, id, (x) => x.statut === "approuvé" && approbationValide(x), { statut: "à publier manuellement" });
          if (fait) {
            await notify(`⏰ ${brand.nom} — c'est l'heure de publier sur ${item.plateforme} : « ${item.sujet} »\n\n${item.legende || ""}${note}`);
            done.push({ marque: brand.id, id, statut: "à publier manuellement" });
          }
          continue;
        }
        // Déjà pris en charge par une autre demande (verrou, statut), ou plus approuvé : rien à faire.
        if (err.status === 409 || err.status === 400 || err.status === 404) continue;
        // publishNow a déjà enregistré « échec » ou « à vérifier » : on ne l'écrase pas.
        const statut = sources.calendarItem(brand.id, id)?.statut || "échec";
        await notify(statut === A_VERIFIER
          ? `⚠ ${brand.nom} — résultat incertain sur ${item.plateforme} : « ${item.sujet} ». Vérifiez si elle est en ligne avant toute nouvelle tentative.`
          : `⚠ ${brand.nom} — échec de publication sur ${item.plateforme} : ${redact(err.message)}`); // V-17
        done.push({ marque: brand.id, id, statut });
      }
    }
  }
  purgerSignalements(actives, examinees, new Set(marquesListe.map((b) => b.id)));
  return done;
}
