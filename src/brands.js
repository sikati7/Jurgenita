// Les marques (clients) gérées par Jurgenita et la configuration de leurs
// connexions. Les jetons sont gardés dans data/secrets/brands/, hors de Git.
// Les accès du .env (META_*, TIKTOK_*, LINKEDIN_*, GOOGLE_BUSINESS_LOCATION)
// ne s'appliquent qu'à la marque désignée explicitement par JURGENITA_ENV_MARQUE
// (V-03) : jamais à une marque choisie d'après sa position dans la liste.
import fs from "node:fs";
import path from "node:path";
import * as liens from "./liens-validation.js";
import * as store from "./store.js";
import { COULEUR } from "./entrees.js";
import {
  readJsonFile, readJsonFileRetrying, writeJsonAtomicAsync, removeFileAsync, withFileLock, leftoverTemps, describeUnreadable,
  FileBusyError, ReadOnlyFileError, AccessDeniedError,
} from "./atomic-file.js";
import { brandsDir, avantEcriture, diagnostiquerAcces } from "./secret-dir.js";

// Dossier des accès des marques : chemin centralisé dans secret-dir.js (2b.4).
const SECRETS_DIR = brandsDir();

export const list = () => store.read("brands");
// V-12 : aucune modification de marque pendant une maintenance des données
// (sinon un effet irréversible, comme la suppression des accès, précéderait le refus).
function refuserPendantMaintenance() {
  if (store.enMaintenance()) throw Object.assign(new Error("Maintenance des données en cours : rien n'a été modifié. Réessayez dans un instant."), { status: 409 });
}
export const defaultId = () => list()[0]?.id;

export function get(id) {
  const brand = list().find((b) => b.id === id);
  if (!brand) throw Object.assign(new Error("Marque inconnue"), { status: 404 });
  return brand;
}

export function create({ nom, couleur } = {}) {
  refuserPendantMaintenance(); // V-12 : avant tout effet (accès, fichiers)
  if (typeof nom !== "string" || !nom.trim()) throw Object.assign(new Error("Donnez un nom à la marque"), { status: 400 });
  // V-14 : nom sur une ligne, taille bornée ; couleur #rrggbb uniquement (elle
  // est insérée dans un style : aucune déclaration CSS supplémentaire possible).
  if (nom.trim().length > 60 || /[\x00-\x1f\x7f\u2028\u2029]/.test(nom)) throw Object.assign(new Error("Nom de marque invalide : une seule ligne, 60 caractères au plus."), { status: 400 });
  if (couleur !== undefined && couleur !== null && couleur !== "" && (typeof couleur !== "string" || !COULEUR.test(couleur))) {
    throw Object.assign(new Error("Couleur invalide : utilisez le format #rrggbb."), { status: 400 });
  }
  const base = nom.normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 30) || "marque";
  const brands = list();
  let id = base;
  // Un identifiant dont le fichier d'accès existe encore (orphelin laissé par
  // une ancienne version) n'est jamais réutilisé : la nouvelle marque
  // n'hérite pas d'anciens accès, et l'orphelin n'est ni modifié ni supprimé.
  // De même, l'identifiant désigné par JURGENITA_ENV_MARQUE n'est jamais
  // attribué à une marque créée : elle hériterait des accès du .env (V-03).
  const reserve = envBrandSetting();
  for (let i = 2; brands.some((b) => b.id === id) || fs.existsSync(secretFile(id)) || id === reserve; i++) id = `${base}-${i}`;
  const brand = { id, nom: nom.trim(), couleur: couleur || "#4fd8ff" };
  store.write("brands", [...brands, brand]);
  const template = store.read("profile", defaultId());
  store.write("profile", {
    prenom: template.prenom,
    appellation: template.appellation,
    marque: brand.nom,
    activite: "",
    niche: "",
    ton_de_marque: "",
    plateformes: ["Instagram", "Facebook"],
    objectifs: [],
    regles: [],
    concurrents: [],
    mots_cles_veille: [brand.nom],
    site_web: "",
    heure_reveil: template.heure_reveil,
  }, id);
  return brand;
}

// Suppression d'une marque. Elle passe par la file d'attente du fichier
// d'accès : les enregistrements déjà en attente se terminent d'abord, ceux qui
// arrivent après échouent en 404 sans rien recréer. Les accès sont effacés
// AVANT de retirer la marque de la liste : si l'effacement échoue (verrou,
// lecture seule), la marque reste en place avec ses accès, sans orphelin.
// Une seule suppression à la fois, pour garder toujours au moins une marque.
export async function remove(id) {
  refuserPendantMaintenance(); // V-12 : avant tout effet (accès, fichiers)
  await withFileLock(REMOVALS_QUEUE, () => updateSecrets(id, async () => {
    if (list().length <= 1) throw Object.assign(new Error("Gardez au moins une marque"), { status: 400 });
    get(id);
    try {
      await removeFileAsync(secretFile(id));
    } catch (err) {
      const refus = await refusPermanent(err, secretFile(id));
      if (refus) {
        console.warn(`[accès] Suppression de la marque ${id} refusée par les droits du système. Rien n'a été supprimé.`);
        throw new AccessDeniedError(secretFile(id), `La marque « ${id} » n'a pas été supprimée : accès refusé par les droits ${refus === "windows" ? "Windows" : "du système"} sur le fichier de ses accès. La marque est conservée, ainsi que ses accès. Voir Profil → Connexions.`);
      }
      if (err instanceof FileBusyError) {
        console.warn(`[accès] Suppression de la marque ${id} reportée : fichier de ses accès verrouillé. Rien n'a été supprimé.`);
        throw new FileBusyError(secretFile(id), `La marque « ${id} » n'a pas été supprimée : le fichier de ses accès est momentanément verrouillé (antivirus, synchronisation OneDrive, sauvegarde…). La marque est conservée, ainsi que ses accès : réessayez dans quelques secondes.${incertitudeWindows(err)}`);
      }
      if (err instanceof ReadOnlyFileError) {
        throw new ReadOnlyFileError(secretFile(id), `La marque « ${id} » n'a pas été supprimée : le fichier de ses accès est en lecture seule. Retirez sa protection en écriture, puis réessayez.`);
      }
      throw err;
    }
    // Liste relue maintenant : une marque créée pendant l'attente n'est pas perdue.
    store.write("brands", list().filter((b) => b.id !== id));
    // Suppression finalisée : plus rien à masquer ni à signaler pour cette marque.
    redactionCache.delete(id);
    reported.delete(id);
    reported.delete(`verrou:${id}`);
  }));
}

const secretFile = (id) => path.join(SECRETS_DIR, `${store.checkBrandId(id)}.json`);
// Clé de file d'attente (aucun fichier n'est créé à cet emplacement).
const REMOVALS_QUEUE = path.join(SECRETS_DIR, ".suppressions-de-marques");

// Accès enregistrés d'une marque qui existent mais ne peuvent pas être lus
// (fichier abîmé, tronqué, inaccessible). Ils ne sont jamais écrasés.
export class UnreadableSecretsError extends Error {
  constructor(id) {
    super(`Les accès enregistrés de la marque « ${id} » sont illisibles. Ils ne seront pas écrasés : restaurez le fichier data/secrets/brands/${id}.json ou retirez-le vous-même avant de les ressaisir.`);
    this.name = "UnreadableSecretsError";
    this.status = 409;
  }
}

// Marques dont le fichier illisible a déjà été signalé : un seul message par
// incident, noté AVANT d'écrire, car le masquage des journaux relit lui-même
// les accès des marques (sinon : boucle infinie).
const reported = new Set();

// Cache réservé au MASQUAGE DES JOURNAUX (sous-étape 2b.3) : pour chaque
// marque, les seules valeurs à masquer (jetons Meta, TikTok, LinkedIn), issues
// de la dernière lecture valide. Il permet de masquer ces jetons même quand le
// fichier est momentanément verrouillé ou illisible. Il ne sert JAMAIS à
// configurer un connecteur, à authentifier quoi que ce soit, ni à réécrire un
// fichier, et il n'est jamais renvoyé par une réponse.
const redactionCache = new Map();
// V-17 : l'ancien jeton du lien de validation client (validation_token, en
// clair, antérieur au Lot 2b-2b) reste masqué dans toutes les sorties tant
// qu'il existe dans un fichier (il est effacé au prochain enregistrement).
// Les nouveaux liens ne sont enregistrés que sous forme d'empreinte.
const REDACTED_FIELDS = ["meta_token", "tiktok_token", "linkedin_token", "validation_token"];

// Mis à jour uniquement après une lecture valide : fichier lu (on remplace)
// ou absent (plus aucune valeur). Un fichier verrouillé ou illisible le laisse tel quel.
function refreshRedactionCache(id, result) {
  if (result.etat === "ok") {
    redactionCache.set(id, REDACTED_FIELDS.map((f) => result.valeur[f]).filter((v) => typeof v === "string" && v));
  } else if (result.etat === "absent") {
    redactionCache.delete(id);
  }
}

// Valeurs à masquer pour toutes les marques : lecture fraîche si possible,
// sinon les dernières valeurs valides connues. Uniquement pour redact.js.
export function secretsForRedaction() {
  return list().flatMap((b) => {
    refreshRedactionCache(b.id, readJsonFile(secretFile(b.id)));
    return redactionCache.get(b.id) || [];
  });
}

const isLocked = (result) => result.etat === "illisible" && result.erreur.diagnostic?.categorie === "verrouille";
const isDenied = (result) => result.etat === "illisible" && result.erreur.diagnostic?.categorie === "acces_refuse";

// Refus permanent ? Sous Linux et macOS, EACCES l'établit déjà
// (AccessDeniedError). Sous Windows, en fin de reprise (2b.3 inchangée), un
// diagnostic par le jeton et les autorisations tranche entre refus permanent
// et verrou passager ; en cas d'incertitude, le verrou (503) est conservé.
async function refusPermanent(err, fichier) {
  if (err instanceof AccessDeniedError) return "systeme";
  if (err instanceof FileBusyError && process.platform === "win32") {
    const d = await diagnostiquerAcces(fichier);
    if (d === "refuse") return "windows";
    if (d === "incertain") err.incertain = true;
  }
  return null;
}
const incertitudeWindows = (err) => (err?.incertain ? " Si le problème persiste, il peut aussi s'agir d'un refus des droits Windows : voir Profil → Connexions." : "");

// { etat: "absent" | "ok" | "illisible" | "verrouille" | "acces_refuse", valeurs }
// « verrouille » : fichier probablement valide mais momentanément inaccessible
// (antivirus, OneDrive…) ; ce n'est PAS un fichier abîmé.
// « acces_refuse » : refus permanent des droits du système (Linux, macOS).
function secretsState(id) {
  const result = readJsonFile(secretFile(id));
  refreshRedactionCache(id, result);
  if (isDenied(result)) {
    if (!reported.has(`refus:${id}`)) {
      reported.add(`refus:${id}`);
      console.warn(`[accès] Accès de la marque ${id} refusés par les droits du système : ${describeUnreadable(result.erreur)}. Voir Profil → Connexions.`);
    }
    return { etat: "acces_refuse", valeurs: {} };
  }
  reported.delete(`refus:${id}`);
  if (isLocked(result)) {
    if (!reported.has(`verrou:${id}`)) {
      reported.add(`verrou:${id}`);
      console.warn(`[accès] Accès de la marque ${id} momentanément inaccessibles : ${describeUnreadable(result.erreur)}. Les connexions de cette marque reprendront dès la libération du fichier.`);
    }
    return { etat: "verrouille", valeurs: {} };
  }
  reported.delete(`verrou:${id}`);
  if (result.etat === "illisible") {
    if (!reported.has(id)) {
      reported.add(id);
      // Jamais le message brut de l'erreur : seulement un diagnostic sans contenu.
      console.error(`[accès] ${result.erreur.message} (marque ${id}) : ${describeUnreadable(result.erreur)}`);
    }
    return { etat: "illisible", valeurs: {} };
  }
  reported.delete(id);
  return { etat: result.etat, valeurs: result.etat === "ok" ? result.valeur : {} };
}

// Lecture pour usage : un fichier illisible donne des accès vides (la marque
// fonctionne alors sans ses connexions, comme avant), mais il est signalé.
function readSecrets(id) {
  return secretsState(id).valeurs;
}

// Messages des erreurs de stockage, propres à une marque, sans chemin ni contenu.
const busyError = (id) => new FileBusyError(secretFile(id), `Les accès de la marque « ${id} » sont momentanément verrouillés (antivirus, synchronisation OneDrive, sauvegarde…). Rien n'a été modifié : réessayez dans quelques secondes.`);
const readOnlyError = (id) => new ReadOnlyFileError(secretFile(id), `Le fichier des accès de la marque « ${id} » est en lecture seule. Jurgenita ne le modifiera pas : retirez sa protection en écriture, puis réessayez.`);
const accessDeniedError = (id, refus) => new AccessDeniedError(secretFile(id), `Accès refusé par les droits ${refus === "windows" ? "Windows" : "du système"} sur les accès de la marque « ${id} » (propriétaire ou permissions du dossier des secrets). Rien n'a été modifié. Voir Profil → Connexions.`);

// Lecture avant modification (dans la file d'attente du fichier) : patiente
// pendant un verrou passager, refuse un fichier réellement illisible (409).
async function readSecretsForUpdate(id) {
  let result;
  try {
    result = await readJsonFileRetrying(secretFile(id));
  } catch (err) {
    const refus = await refusPermanent(err, secretFile(id));
    if (refus) throw accessDeniedError(id, refus);
    if (err instanceof FileBusyError) throw Object.assign(busyError(id), { message: busyError(id).message + incertitudeWindows(err) });
    throw err;
  }
  if (result.etat === "illisible") {
    secretsState(id); // signalement unique, sans contenu
    throw new UnreadableSecretsError(id);
  }
  refreshRedactionCache(id, result);
  return result.etat === "ok" ? result.valeur : {};
}

async function writeSecrets(id, value) {
  // V-07 : l'ancien jeton de validation (en clair) n'est jamais réécrit ; il
  // disparaît au premier enregistrement des accès de la marque.
  const { validation_token: _ancienJeton, ...aEcrire } = value;
  try {
    await avantEcriture(); // dossier des secrets disparu : recréé et protégé d'abord (2b.4)
    await writeJsonAtomicAsync(secretFile(id), aEcrire, { mode: 0o600, dirMode: 0o700 });
  } catch (err) {
    const refus = await refusPermanent(err, secretFile(id));
    if (refus) {
      console.warn(`[accès] Enregistrement des accès de la marque ${id} refusé par les droits du système. Rien n'a été modifié.`);
      throw accessDeniedError(id, refus);
    }
    if (err instanceof FileBusyError) {
      console.warn(`[accès] Enregistrement des accès de la marque ${id} reporté : fichier verrouillé. Rien n'a été modifié.`);
      throw Object.assign(busyError(id), { message: busyError(id).message + incertitudeWindows(err) });
    }
    if (err instanceof ReadOnlyFileError) throw readOnlyError(id);
    throw err;
  }
}

// Lecture, modification et écriture des accès d'une marque, sans qu'une autre
// opération sur le même fichier ne s'intercale (aucune mise à jour perdue).
const updateSecrets = (id, fn) => withFileLock(secretFile(id), fn);

// État de stockage des accès, pour l'interface et les diagnostics.
export function secretsHealth() {
  return {
    illisibles: list().filter((b) => secretsState(b.id).etat === "illisible").map((b) => b.id),
    fichiers_temporaires: leftoverTemps(SECRETS_DIR).length,
  };
}

// ---------------------------------------------------------------------------
// Accès du .env (V-03). Ils ne sont associés qu'à la marque dont l'identifiant
// figure dans JURGENITA_ENV_MARQUE. Sans cette variable, avec une valeur mal
// formée ou une marque inexistante (retirée, par exemple), la configuration
// est ambiguë : les accès du .env ne sont attribués à AUCUNE marque. L'ordre
// des marques, la marque par défaut, l'ajout ou le retrait d'une marque n'y
// changent jamais rien.
// ---------------------------------------------------------------------------
export const ENV_BRAND_VAR = "JURGENITA_ENV_MARQUE";
export const ENV_CREDENTIAL_VARS = [
  "META_ACCESS_TOKEN", "META_IG_USER_ID", "META_PAGE_ID", "META_AD_ACCOUNT_ID",
  "GOOGLE_BUSINESS_LOCATION", "TIKTOK_ACCESS_TOKEN", "LINKEDIN_ACCESS_TOKEN", "LINKEDIN_ORG_ID",
];
const envBrandSetting = () => String(process.env[ENV_BRAND_VAR] || "").trim();

// { etat: "aucun" | "associe" | "non_associe" | "invalide" | "marque_inconnue", marque, variables }
// `variables` : noms des variables d'accès renseignées (jamais leurs valeurs).
export function envCredentials() {
  const variables = ENV_CREDENTIAL_VARS.filter((v) => String(process.env[v] || "").trim());
  if (!variables.length) return { etat: "aucun", marque: null, variables };
  const marque = envBrandSetting();
  if (!marque) return { etat: "non_associe", marque: null, variables };
  if (!/^[a-z0-9-]{1,40}$/.test(marque)) return { etat: "invalide", marque: null, variables };
  if (!list().some((b) => b.id === marque)) return { etat: "marque_inconnue", marque: null, variables };
  return { etat: "associe", marque, variables };
}

// Un seul avertissement par situation, sans aucune valeur secrète.
let envWarned = null;
function warnEnvCredentials(state) {
  const key = `${state.etat}:${envBrandSetting()}`;
  if (state.etat === "aucun" || state.etat === "associe" || envWarned === key) return;
  envWarned = key;
  const why = {
    non_associe: `${ENV_BRAND_VAR} n'est pas défini`,
    invalide: `${ENV_BRAND_VAR} n'est pas un identifiant de marque valide`,
    marque_inconnue: `${ENV_BRAND_VAR} désigne une marque qui n'existe pas (ou plus)`,
  }[state.etat];
  console.warn(`[accès] Les accès du .env (${state.variables.join(", ")}) ne sont associés à aucune marque : ${why}. Indiquez la marque concernée, par exemple ${ENV_BRAND_VAR}=${list().map((b) => b.id).join(" ou ")}, puis relancez Jurgenita.`);
}

// Configuration complète des connexions d'une marque.
export function config(id) {
  const state = envCredentials();
  warnEnvCredentials(state);
  const env = state.etat === "associe" && state.marque === id ? process.env : {};
  const s = readSecrets(id);
  return {
    meta: {
      token: s.meta_token || env.META_ACCESS_TOKEN || "",
      igUserId: s.meta_ig_user_id || env.META_IG_USER_ID || "",
      pageId: s.meta_page_id || env.META_PAGE_ID || "",
      adAccountId: (s.meta_ad_account_id || env.META_AD_ACCOUNT_ID || "").replace(/^act_/, ""),
    },
    googleBusinessLocation: s.google_business_location || env.GOOGLE_BUSINESS_LOCATION || "",
    tiktok: { token: s.tiktok_token || env.TIKTOK_ACCESS_TOKEN || "" },
    linkedin: { token: s.linkedin_token || env.LINKEDIN_ACCESS_TOKEN || "", orgId: s.linkedin_org_id || env.LINKEDIN_ORG_ID || "" },
  };
}

// Champs modifiables depuis l'interface. Une valeur vide ne remplace pas
// celle déjà enregistrée, pour ne pas effacer un jeton par erreur.
export const CONFIG_FIELDS = [
  "meta_token", "meta_ig_user_id", "meta_page_id", "meta_ad_account_id",
  "google_business_location", "tiktok_token", "linkedin_token", "linkedin_org_id",
];

export async function saveConfig(id, values) {
  refuserPendantMaintenance(); // V-12 : avant tout effet (accès, fichiers)
  get(id);
  await updateSecrets(id, async () => {
    get(id); // revérifiée dans la file : la marque a pu être supprimée entre-temps (404, rien n'est écrit)
    const current = await readSecretsForUpdate(id);
    for (const field of CONFIG_FIELDS) {
      if (typeof values[field] === "string" && values[field].trim()) current[field] = values[field].trim();
    }
    for (const field of values.effacer || []) {
      if (CONFIG_FIELDS.includes(field)) delete current[field];
    }
    await writeSecrets(id, current);
  });
}

// État des connexions, sans jamais renvoyer un jeton.
export function connectionStatus(id) {
  const c = config(id);
  const state = secretsState(id);
  return {
    acces_illisibles: state.etat === "illisible",
    acces_refuses: state.etat === "acces_refuse",
    meta: Boolean(c.meta.token && (c.meta.igUserId || c.meta.pageId)),
    meta_ads: Boolean(c.meta.token && c.meta.adAccountId),
    google_business: Boolean(c.googleBusinessLocation),
    tiktok: Boolean(c.tiktok.token),
    linkedin: Boolean(c.linkedin.token && c.linkedin.orgId),
    champs_renseignes: CONFIG_FIELDS.filter((f) => state.valeurs[f]),
  };
}

// ---------------------------------------------------------------------------
// Lien de validation donné au client (V-07, Lot 2b-2b) : un seul lien actif
// par marque, enregistré dans son fichier d'accès SANS le secret (empreinte
// SHA-256 seulement, voir liens-validation.js).
// ---------------------------------------------------------------------------

// Nouveau lien : remplace (révoque) le précédent. Renvoie le jeton, remis une
// seule fois : il ne peut plus être relu ensuite.
export async function genererLienValidation(id, { maintenant = Date.now() } = {}) {
  refuserPendantMaintenance(); // V-12 : avant tout effet
  get(id);
  return updateSecrets(id, async () => {
    get(id); // revérifiée dans la file : la marque a pu être supprimée entre-temps (404, rien n'est écrit)
    const s = await readSecretsForUpdate(id);
    const { jeton, enregistrement } = liens.nouveauLien({ maintenant });
    s.validation_lien = enregistrement;
    await writeSecrets(id, s);
    return { jeton, ...liens.etat(enregistrement, maintenant) };
  });
}

// Révocation explicite. Renvoie vrai si un lien était enregistré.
export async function revoquerLienValidation(id) {
  refuserPendantMaintenance();
  get(id);
  return updateSecrets(id, async () => {
    get(id);
    const s = await readSecretsForUpdate(id);
    const existait = Boolean(s.validation_lien || s.validation_token);
    delete s.validation_lien;
    await writeSecrets(id, s); // retire aussi un ancien validation_token
    return existait;
  });
}

// État du lien de la marque (aucun secret, aucune empreinte).
export function etatLienValidation(id, maintenant = Date.now()) {
  get(id);
  return liens.etat(readSecrets(id).validation_lien, maintenant);
}

// Décision du client, sérialisée avec tout changement des accès de la marque
// (nouveau lien, révocation, suppression de la marque, enregistrement des
// accès) : elle s'exécute dans la MÊME file que ces opérations. Dans la file,
// le lien est revérifié sur le fichier d'accès relu, puis `ecrire(marque)` est
// appelée de façon synchrone (contrôles du contenu et écriture de la décision,
// sans aucune attente). Garantie : une décision est soit entièrement écrite
// avant qu'une révocation (ou un nouveau lien, ou la suppression) ne commence,
// soit refusée (null) ; jamais écrite après. Un fichier d'accès illisible,
// verrouillé ou absent refuse la décision, sans rien révéler.
export async function sousLienValidation(id, jeton, ecrire, maintenant = () => Date.now()) {
  const analyse = liens.analyser(jeton);
  if (!analyse) return null;
  return updateSecrets(id, async () => {
    let s;
    try {
      s = await readSecretsForUpdate(id);
    } catch {
      return null;
    }
    // Après la dernière attente : plus rien ne s'intercale jusqu'à l'écriture.
    const marque = list().find((b) => b.id === id);
    if (!marque || !liens.correspond(s.validation_lien, analyse, maintenant())) return null;
    const resultat = ecrire(marque);
    if (resultat && typeof resultat.then === "function") throw new Error("La décision doit être écrite sans attente");
    return resultat;
  });
}

// Marque dont le lien correspond au jeton (actif, non expiré), ou null. Lecture
// synchrone (contrôle d'accès des lectures et premier filtre des décisions ;
// la décision elle-même est revérifiée dans la file : sousLienValidation). Un fichier d'accès illisible,
// verrouillé ou supprimé (marque supprimée) ne donne accès à rien. Les
// anciens jetons (validation_token) ne sont jamais acceptés.
export function marqueDuLienValidation(jeton, maintenant = Date.now()) {
  const analyse = liens.analyser(jeton);
  if (!analyse) return null;
  for (const b of list()) {
    if (liens.correspond(readSecrets(b.id).validation_lien, analyse, maintenant)) return b;
  }
  return null;
}
