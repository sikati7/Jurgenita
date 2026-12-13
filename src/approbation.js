// Approbation liée au contenu approuvé (V-08).
//
// Une approbation n'est plus un simple statut : elle enregistre l'empreinte
// SHA-256 de la version exacte approuvée (plateforme, format, sujet, légende,
// image), son origine (client ou agence) et sa date. La date et l'heure de
// programmation ne font pas partie de l'empreinte : les décaler ne demande pas
// de nouvelle approbation.
// - Un champ publiable modifié après approbation retire l'approbation : le
//   contenu repasse « en validation » (approuvé par le client) ou « brouillon »
//   (approuvé par l'agence).
// - La publication (programmée ou manuelle) recalcule l'empreinte et refuse un
//   contenu sans approbation valide.
// - Le champ `approbation` n'est jamais accepté depuis une requête : il n'est
//   posé que par ce module.
import { createHash } from "node:crypto";
import { instantCivil, ErreurTemps } from "./temps.js";

export const CHAMPS_PUBLIABLES = ["plateforme", "format", "sujet", "legende", "image_url"];
export const ORIGINES = ["client", "agence"];

// Empreinte de la version publiable. Valeurs comparées exactement (aucune
// normalisation) : un espace ajouté change ce qui sera publié.
export function empreinte(item) {
  const valeurs = CHAMPS_PUBLIABLES.map((champ) => [champ, item?.[champ] == null ? "" : String(item[champ])]);
  return createHash("sha256").update(JSON.stringify(valeurs)).digest("hex");
}

export function nouvelleApprobation(item, par, le = new Date()) {
  if (!ORIGINES.includes(par)) throw new Error("Origine d'approbation inconnue");
  return { empreinte: empreinte(item), par, le: le.toISOString() };
}

// Vrai seulement si le contenu porte une approbation bien formée, dont
// l'empreinte correspond exactement à sa version actuelle.
export function approbationValide(item) {
  const a = item?.approbation;
  return Boolean(a && typeof a === "object" && ORIGINES.includes(a.par) && typeof a.le === "string"
    && typeof a.empreinte === "string" && /^[0-9a-f]{64}$/.test(a.empreinte) && a.empreinte === empreinte(item));
}

// Statut où replacer un contenu dont l'approbation n'est plus valable.
export const statutApresRetrait = (approbation) => (approbation?.par === "agence" ? "brouillon" : "en validation");

// Changements demandés depuis l'interface ou l'API (hors lien client) sur un
// contenu existant. Renvoie les changements à enregistrer réellement :
// - le champ `approbation` fourni par la requête est toujours ignoré ;
// - passer à « approuvé » enregistre une approbation de l'agence pour la
//   version qui en résulte (sauf si l'approbation en cours la couvre déjà) ;
// - quitter « approuvé », ou modifier un champ publiable d'un contenu
//   approuvé, retire l'approbation ;
// - une modification qui ne change pas l'empreinte ne retire rien.
export function appliquerChangements(item, changes) {
  // `decision_client` et son historique (V-07) ne sont posés que par l'espace
  // de validation du client et par ce module.
  const { approbation: _ignore, decision_client: _ignore2, decisions_client_precedentes: _ignore3, ...demande } = changes || {};
  const resultat = changementsApprobation(item, demande);
  // Envoi (ou renvoi, après un retrait d'approbation V-08) au client.
  const nouveauCycle = (resultat.statut ?? item.statut) === "en validation" && item.statut !== "en validation";
  // Nouvel envoi au client : la décision du cycle précédent ne le représente
  // plus ; elle est archivée (historique conservé), jamais effacée.
  return nouveauCycle && item.decision_client ? { ...resultat, ...archiverDecision(item) } : resultat;
}

// Historique des décisions du client (Lot 2b-2c, F10) : les décisions des
// cycles précédents, les plus récentes en dernier, bornées.
export const HISTORIQUE_MAX = 20;
export function archiverDecision(item) {
  const precedentes = Array.isArray(item?.decisions_client_precedentes) ? item.decisions_client_precedentes : [];
  return { decision_client: null, decisions_client_precedentes: [...precedentes, item.decision_client].slice(-HISTORIQUE_MAX) };
}

// Décision du client sur la version affichée (V-07, V-08). `version` est
// l'empreinte de cette version ; pour une demande de modification, la version
// concernée est conservée (champs publiables) pour que le client puisse la
// distinguer d'une version modifiée ensuite par l'agence.
export function nouvelleDecisionClient(item, decision, commentaire, le = new Date()) {
  const d = { decision, le: le.toISOString(), commentaire, version: empreinte(item) };
  if (decision === "modifier") d.contenu = Object.fromEntries(CHAMPS_PUBLIABLES.map((c) => [c, item?.[c] == null ? "" : String(item[c])]));
  return d;
}

// Demande de modification du client, vue par le client (F10). `modifie_depuis` :
// vrai si l'agence a changé la version publiable depuis la demande, faux sinon,
// null si on ne peut pas le savoir (décision antérieure au Lot 2b-2c, sans
// empreinte) : aucun message n'est alors affiché, jamais un faux.
export function demandeVueClient(item) {
  const d = item?.decision_client;
  if (item?.statut !== "modifs demandées" || d?.decision !== "modifier") return undefined;
  const modifie = typeof d.version === "string" ? d.version !== empreinte(item) : null;
  const vue = { le: d.le, commentaire: d.commentaire ?? item.commentaire_client ?? "", modifie_depuis: modifie };
  if (modifie && d.contenu && typeof d.contenu === "object") {
    const c = d.contenu;
    vue.version_concernee = {
      plateforme: String(c.plateforme ?? ""), format: String(c.format ?? ""), sujet: String(c.sujet ?? ""), legende: String(c.legende ?? ""),
      visuel_modifie: String(c.image_url ?? "") !== String(item.image_url ?? ""),
    };
  }
  return vue;
}

// Dernier avis du client sur un contenu de nouveau soumis (F10) : décision en
// cours (contenu renvoyé par un autre chemin) ou dernière archivée.
export function avisPrecedentVueClient(item) {
  if (item?.statut !== "en validation") return undefined;
  const hist = Array.isArray(item.decisions_client_precedentes) ? item.decisions_client_precedentes : [];
  const d = item.decision_client || hist[hist.length - 1];
  if (!d || !["approuver", "modifier"].includes(d.decision)) return undefined;
  return { decision: d.decision, le: d.le, commentaire: typeof d.commentaire === "string" ? d.commentaire : "" };
}

function changementsApprobation(item, demande) {
  const apres = { ...item, ...demande };
  const valideAvant = approbationValide(item);
  if (demande.statut === "approuvé") {
    if (item.statut === "approuvé" && valideAvant && empreinte(apres) === item.approbation.empreinte) return { ...demande, approbation: item.approbation };
    return { ...demande, approbation: nouvelleApprobation(apres, "agence") };
  }
  if (apres.statut !== "approuvé") return item.approbation ? { ...demande, approbation: null } : demande;
  // Le contenu reste « approuvé » : l'approbation tient tant que la version publiable est identique.
  if (valideAvant && empreinte(apres) === item.approbation.empreinte) return demande;
  if (!valideAvant && !CHAMPS_PUBLIABLES.some((c) => c in demande && String(demande[c] ?? "") !== String(item[c] ?? ""))) return demande;
  return {
    ...demande,
    statut: statutApresRetrait(item.approbation),
    approbation: null,
    erreur: "Contenu modifié après approbation : il doit être de nouveau approuvé avant publication.",
  };
}

// ---------------------------------------------------------------------------
// Espace de validation du client (V-07, Lot 2b-2b)
// ---------------------------------------------------------------------------

// Image affichable dans l'espace du client : aucune, ou une adresse https.
// Une image qui ne s'afficherait pas (http) ne peut être ni soumise au client
// ni approuvée par lui : l'approbation porte sur l'adresse de l'image (empreinte).
export const imageAffichable = (url) => url == null || url === "" || /^https:\/\/\S+$/.test(String(url));

// Contenus que le client voit : ceux qui lui sont soumis, et ceux qui portent
// SA décision, tant que leur état la reflète encore. Jamais un contenu approuvé
// par l'agence seule ; jamais « modifs demandées » posé par l'agence.
// (Données antérieures au Lot 2b-2b : une approbation `par: "client"` vaut décision du client.)
export function visibleParClient(item) {
  if (!item || typeof item !== "object") return false;
  if (item.statut === "en validation") return true;
  if (item.statut === "modifs demandées") return item.decision_client?.decision === "modifier";
  if (item.statut === "approuvé" || item.statut === "publié") return item.approbation?.par === "client" && approbationValide(item);
  return false;
}

// ---------------------------------------------------------------------------
// Programmation (F2c-2) : instant de publication d'un contenu, calculé dans le
// fuseau de sa marque (src/temps.js). Fonctions sans effet de bord.
// - Aucune heure de remplacement (D-d) : sans date ou sans heure valides, le
//   contenu n'est pas programmable, il est signalé, jamais publié.
// - Heure inexistante (passage à l'heure d'été) : première minute valide qui
//   suit ; heure répétée : première occurrence (D-b).
// La date et l'heure restent hors de l'empreinte d'approbation (ci-dessus).
// ---------------------------------------------------------------------------
export const PROBLEMES_PROGRAMMATION = Object.freeze({
  DATE_ABSENTE: "DATE_ABSENTE",
  HEURE_ABSENTE: "HEURE_ABSENTE",
  DATE_HEURE_INVALIDE: "DATE_HEURE_INVALIDE",
  HORS_DOMAINE: "HORS_DOMAINE",
  FUSEAU_INCOHERENT: "FUSEAU_INCOHERENT",
});

const FORME_DATE = /^[0-9]{4}-[0-9]{2}-[0-9]{2}$/;
const FORME_HEURE = /^([01][0-9]|2[0-3]):[0-5][0-9]$/;
const jourReel = (date) => {
  const d = new Date(0);
  const [a, m, j] = date.split("-").map(Number);
  d.setUTCFullYear(a, m - 1, j);
  return d.getUTCFullYear() === a && d.getUTCMonth() === m - 1 && d.getUTCDate() === j;
};

// { ok: true, instant, ajustement, date, heure, fuseau } ou { ok: false, code }.
// `fuseau` : fuseau effectif de la marque (déjà choisi par l'appelant).
export function programmation(item, fuseau) {
  const date = item?.date;
  const heure = item?.heure;
  const P = PROBLEMES_PROGRAMMATION;
  if (date == null || date === "") return { ok: false, code: P.DATE_ABSENTE };
  if (heure == null || heure === "") return { ok: false, code: P.HEURE_ABSENTE };
  if (typeof date !== "string" || typeof heure !== "string" || !FORME_DATE.test(date) || !FORME_HEURE.test(heure) || !jourReel(date)) {
    return { ok: false, code: P.DATE_HEURE_INVALIDE };
  }
  let r;
  try {
    r = instantCivil(date, heure, fuseau);
  } catch (err) {
    if (err instanceof ErreurTemps) return { ok: false, code: P.FUSEAU_INCOHERENT };
    throw err;
  }
  if (r === null) return { ok: false, code: P.HORS_DOMAINE };
  return { ok: true, instant: r.instant, ajustement: r.ajustement, date: r.date, heure: r.heure, fuseau };
}

// Ancien calcul (avant F2c-2), reproduit à l'identique pour le rapport de
// comparaison uniquement : heure du FUSEAU DU PROCESSUS (variable TZ), 09:00
// si l'heure est vide. Instant (ms) ou null si jamais dû.
export function ancienneProgrammation(item) {
  if (!item?.date) return null;
  const t = new Date(`${item.date}T${item.heure || "09:00"}`).getTime();
  return Number.isNaN(t) ? null : t;
}

export const CATEGORIES_PROGRAMMATION = Object.freeze({
  INSTANT_CHANGE: "INSTANT_CHANGE",
  DEVIENT_NON_PUBLIABLE: "DEVIENT_NON_PUBLIABLE",
  DATE_HEURE_ABSENTE_OU_INVALIDE: "DATE_HEURE_ABSENTE_OU_INVALIDE",
  INCHANGE: "INCHANGE",
});

// Contenu approuvé (hors démonstration) : comparaison de l'ancien et du nouveau
// calcul. null pour tout autre contenu. Un contenu programmable n'est retenu
// que si l'un des deux instants est à venir ; un contenu non programmable est
// toujours retenu (il ne partira jamais sans correction).
export function comparerProgrammation(item, fuseau, maintenant) {
  if (!item || item.statut !== "approuvé" || item.demo === true) return null;
  const C = CATEGORIES_PROGRAMMATION;
  const ancien = ancienneProgrammation(item);
  const nouveau = programmation(item, fuseau);
  const now = maintenant instanceof Date ? maintenant.getTime() : maintenant;
  if (!nouveau.ok) {
    return { categorie: ancien !== null ? C.DEVIENT_NON_PUBLIABLE : C.DATE_HEURE_ABSENTE_OU_INVALIDE, code: nouveau.code, ancien, nouveau };
  }
  const aVenir = nouveau.instant > now || (ancien !== null && ancien > now);
  if (!aVenir || ancien === nouveau.instant) return { categorie: C.INCHANGE, ancien, nouveau };
  return { categorie: C.INSTANT_CHANGE, ancien, nouveau };
}

const LIBELLES_PROBLEME = {
  DATE_ABSENTE: "date absente",
  HEURE_ABSENTE: "heure absente",
  DATE_HEURE_INVALIDE: "date ou heure invalide",
  HORS_DOMAINE: "date hors de la période gérée (1970-2099)",
  FUSEAU_INCOHERENT: "heure incalculable de façon sûre dans ce fuseau",
};
export const libelleProbleme = (code) => LIBELLES_PROBLEME[code] || "problème de programmation";

const isoUtc = (t) => `${new Date(t).toISOString().slice(0, 16).replace("T", " ")} UTC`;

// Rapport de migration F2c-2 (démarrage du serveur et scripts/liste-programmation.mjs,
// mêmes lignes). `marques` : [{ id, nom, calendrier, profil }] ou [{ id, nom, erreur }].
// `fuseauProcessus` : fuseau du processus, qui fixe l'ancien calcul.
// Le fuseau effectif d'une marque est fourni par `fuseauDe(profil)`.
export function rapportProgrammation(marques, maintenant, fuseauProcessus, fuseauDe) {
  const C = CATEGORIES_PROGRAMMATION;
  const lignes = [];
  const compte = { [C.INSTANT_CHANGE]: 0, [C.DEVIENT_NON_PUBLIABLE]: 0, [C.DATE_HEURE_ABSENTE_OU_INVALIDE]: 0, illisibles: 0 };
  for (const m of marques) {
    if (m.erreur) {
      compte.illisibles++;
      lignes.push(`${m.nom} : rapport impossible (profil ou calendrier illisible). Aucune publication programmée pour cette marque tant que ses données ne sont pas lisibles.`);
      continue;
    }
    const fuseau = fuseauDe(m.profil);
    for (const item of Array.isArray(m.calendrier) ? m.calendrier : []) {
      const c = comparerProgrammation(item, fuseau, maintenant);
      if (!c || c.categorie === C.INCHANGE) continue;
      compte[c.categorie]++;
      const quoi = `${m.nom} — « ${String(item.sujet ?? "")} » (${String(item.plateforme ?? "")}, programmé ${item.date ? String(item.date) : "sans date"} ${item.heure ? String(item.heure) : "sans heure"})`;
      const avant = c.ancien === null ? "jamais publié" : `${isoUtc(c.ancien)} [heure du serveur, fuseau ${fuseauProcessus}]`;
      const apres = c.nouveau.ok
        ? `${c.nouveau.date} ${c.nouveau.heure} [fuseau de la marque ${fuseau}] = ${isoUtc(c.nouveau.instant)}${c.nouveau.ajustement === "inexistante" ? " (heure inexistante ce jour-là, ajustée)" : ""}`
        : `jamais publié : ${libelleProbleme(c.code)} [fuseau de la marque ${fuseau}]`;
      lignes.push(`${c.categorie} : ${quoi}\n      avant : ${avant}\n      après : ${apres}`);
    }
  }
  const total = compte[C.INSTANT_CHANGE] + compte[C.DEVIENT_NON_PUBLIABLE] + compte[C.DATE_HEURE_ABSENTE_OU_INVALIDE];
  const entete = total === 0 && compte.illisibles === 0
    ? "Programmation (F2c-2) : aucun contenu approuvé concerné par le nouveau calcul."
    : `Programmation (F2c-2) : ${total} contenu(s) approuvé(s) concerné(s) — instant modifié : ${compte[C.INSTANT_CHANGE]}, devient non publiable : ${compte[C.DEVIENT_NON_PUBLIABLE]}, date ou heure absente ou invalide : ${compte[C.DATE_HEURE_ABSENTE_OU_INVALIDE]}${compte.illisibles ? `, marque(s) illisible(s) : ${compte.illisibles}` : ""}. Aucun statut n'a été modifié.`;
  return { entete, lignes, total, compte };
}

// Données du rapport, lues par `lire(nom, marque)` (store.read) : liste des
// marques, puis calendrier et profil de chacune. Lecture seule.
export function donneesRapport(lire) {
  const marques = lire("brands");
  return (Array.isArray(marques) ? marques : []).map((b) => {
    const id = String(b?.id ?? "");
    const nom = String(b?.nom ?? id);
    try {
      const profil = lire("profile", id);
      if (!profil || typeof profil !== "object" || Array.isArray(profil)) throw new Error("profil illisible");
      return { id, nom, profil, calendrier: lire("calendar", id) };
    } catch {
      return { id, nom, erreur: true };
    }
  });
}
