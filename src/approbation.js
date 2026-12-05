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
  const { approbation: _ignore, ...demande } = changes || {};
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
