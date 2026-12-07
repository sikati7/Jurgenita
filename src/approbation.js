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
  // `decision_client` (V-07) n'est posé que par l'espace de validation du client.
  const { approbation: _ignore, decision_client: _ignore2, ...demande } = changes || {};
  const resultat = changementsApprobation(item, demande);
  // Envoi (ou renvoi, après un retrait d'approbation V-08) au client.
  const nouveauCycle = (resultat.statut ?? item.statut) === "en validation" && item.statut !== "en validation";
  // Nouvel envoi au client : la décision du cycle précédent ne le représente plus.
  return nouveauCycle && item.decision_client ? { ...resultat, decision_client: null } : resultat;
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
