// Liens de validation client (V-07, Lot 2b-2b).
//
// Format du jeton : v1.<identifiant public>.<secret>
// - identifiant public : 16 octets aléatoires (base64url, 22 caractères), sert
//   seulement à retrouver le lien ;
// - secret : 32 octets aléatoires (base64url, 43 caractères). Seule son
//   empreinte SHA-256 est enregistrée (dans le fichier d'accès de la marque) ;
//   il n'existe en clair que dans le lien remis une fois à l'administrateur.
// Le lien donné au client est /validation#<jeton> : le fragment ne part jamais
// vers le serveur (ni dans les journaux du reverse proxy) ; la page le retire
// de l'adresse et l'envoie dans l'en-tête X-Validation.
//
// Un seul lien actif par marque : en générer un nouveau remplace l'ancien
// (révoqué aussitôt). Durée : JURGENITA_VALIDATION_JOURS (1 à 90, 30 par
// défaut). Les anciens jetons (validation_token, en clair) ne sont jamais
// convertis : ils ne donnent plus accès à rien et sont effacés au prochain
// enregistrement des accès de la marque.
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";

export const VERSION = "v1";
export const NOM_VARIABLE_JOURS = "JURGENITA_VALIDATION_JOURS";
export const JOURS_DEFAUT = 30;
export const JOURS_MIN = 1;
export const JOURS_MAX = 90;
const JOUR_MS = 24 * 3600_000;
const FORMAT_JETON = /^v1\.([A-Za-z0-9_-]{22})\.([A-Za-z0-9_-]{43})$/;
const FORMAT_ID = /^[A-Za-z0-9_-]{22}$/;
const FORMAT_EMPREINTE = /^[0-9a-f]{64}$/;

// Message unique pour tout lien refusé (inconnu, expiré, révoqué, mal formé,
// marque supprimée) : rien n'indique pourquoi.
export const MESSAGE_REFUS = "Lien invalide ou expiré";

const empreinte = (secret) => createHash("sha256").update(secret, "utf8").digest("hex");

// Durée de validité configurée, en jours. Lève une erreur (message en clair)
// pour une valeur hors bornes ou mal formée : le démarrage est alors refusé.
export function dureeJours(env = process.env) {
  const brut = String(env[NOM_VARIABLE_JOURS] ?? "").trim();
  if (!brut) return JOURS_DEFAUT;
  if (!/^\d{1,3}$/.test(brut) || Number(brut) < JOURS_MIN || Number(brut) > JOURS_MAX) {
    throw new Error(`${NOM_VARIABLE_JOURS} doit être un nombre entier de jours entre ${JOURS_MIN} et ${JOURS_MAX} (valeur actuelle invalide).`);
  }
  return Number(brut);
}

// Nouveau lien : le jeton (remis une fois) et l'enregistrement (sans secret).
export function nouveauLien({ maintenant = Date.now(), jours = dureeJours() } = {}) {
  const idPublic = randomBytes(16).toString("base64url");
  const secret = randomBytes(32).toString("base64url");
  return {
    jeton: `${VERSION}.${idPublic}.${secret}`,
    enregistrement: {
      version: 1,
      id_public: idPublic,
      empreinte: empreinte(secret),
      cree_le: new Date(maintenant).toISOString(),
      expire_le: new Date(maintenant + jours * JOUR_MS).toISOString(),
    },
  };
}

// { idPublic, secret } ou null si le jeton n'a pas le format attendu.
export function analyser(jeton) {
  if (typeof jeton !== "string") return null;
  const m = FORMAT_JETON.exec(jeton);
  return m ? { idPublic: m[1], secret: m[2] } : null;
}

// Enregistrement bien formé (lu dans le fichier d'accès) ?
export function enregistrementValide(e) {
  return Boolean(e && typeof e === "object" && e.version === 1 && typeof e.id_public === "string" && FORMAT_ID.test(e.id_public)
    && typeof e.empreinte === "string" && FORMAT_EMPREINTE.test(e.empreinte)
    && typeof e.expire_le === "string" && Number.isFinite(Date.parse(e.expire_le)));
}

export const expire = (e, maintenant = Date.now()) => !(Date.parse(e.expire_le) > maintenant);

// Vrai si le jeton analysé correspond à l'enregistrement et n'a pas expiré.
// L'empreinte est comparée à temps constant.
export function correspond(e, analyse, maintenant = Date.now()) {
  if (!analyse || !enregistrementValide(e) || e.id_public !== analyse.idPublic || expire(e, maintenant)) return false;
  return timingSafeEqual(Buffer.from(empreinte(analyse.secret), "hex"), Buffer.from(e.empreinte, "hex"));
}

// État affichable (aucun secret, aucune empreinte).
export function etat(e, maintenant = Date.now()) {
  if (!enregistrementValide(e)) return { actif: false, cree_le: null, expire_le: null, expire: false };
  const fini = expire(e, maintenant);
  return { actif: !fini, cree_le: e.cree_le || null, expire_le: e.expire_le, expire: fini };
}

// ---------------------------------------------------------------------------
// Limitation des requêtes de l'espace de validation (par adresse réelle) :
// - 60 requêtes par minute et par adresse ;
// - réserve commune de 600 requêtes par minute (toutes adresses) ;
// - 10 liens invalides en 10 minutes → adresse bloquée 10 minutes.
// Fenêtres glissantes simples, en mémoire ; table des adresses bornée (les
// adresses bloquées ne sont jamais oubliées avant la fin de leur blocage).
// ---------------------------------------------------------------------------
export function creerLimiteurValidation({
  maintenant = () => Date.now(),
  parAdresse = 60, reserve = 600, fenetreMs = 60_000,
  seuilInvalides = 10, fenetreInvalidesMs = 10 * 60_000, blocageMs = 10 * 60_000,
  maxAdresses = 10_000,
} = {}) {
  const adresses = new Map(); // adresse → { requetes: number[], invalides: number[], bloqueJusqua }
  let communes = [];
  const garder = (liste, depuis) => liste.filter((t) => t > depuis);

  function entree(adresse) {
    let e = adresses.get(adresse);
    if (!e) {
      if (adresses.size >= maxAdresses) {
        const t = maintenant();
        for (const [cle, v] of adresses) {
          if (adresses.size < maxAdresses) break;
          if (!(v.bloqueJusqua > t)) adresses.delete(cle);
        }
        if (adresses.size >= maxAdresses) return null; // table pleine d'adresses bloquées : refus prudent
      }
      e = { requetes: [], invalides: [], bloqueJusqua: 0 };
      adresses.set(adresse, e);
    }
    return e;
  }

  return {
    // { ok: true } ou { ok: false, retryAfterS } ; compte la requête si elle est admise.
    entrer(adresse) {
      const t = maintenant();
      const e = entree(String(adresse || "inconnue"));
      if (!e) return { ok: false, retryAfterS: 60 };
      if (e.bloqueJusqua > t) return { ok: false, retryAfterS: Math.ceil((e.bloqueJusqua - t) / 1000) };
      e.requetes = garder(e.requetes, t - fenetreMs);
      if (e.requetes.length >= parAdresse) return { ok: false, retryAfterS: Math.max(1, Math.ceil((e.requetes[0] + fenetreMs - t) / 1000)) };
      communes = garder(communes, t - fenetreMs);
      if (communes.length >= reserve) return { ok: false, retryAfterS: Math.max(1, Math.ceil((communes[0] + fenetreMs - t) / 1000)) };
      e.requetes.push(t);
      communes.push(t);
      return { ok: true };
    },
    // Lien invalide présenté par cette adresse.
    invalide(adresse) {
      const t = maintenant();
      const e = entree(String(adresse || "inconnue"));
      if (!e) return;
      e.invalides = garder(e.invalides, t - fenetreInvalidesMs);
      e.invalides.push(t);
      if (e.invalides.length >= seuilInvalides) {
        e.bloqueJusqua = t + blocageMs;
        e.invalides = [];
      }
    },
    get taille() { return adresses.size; },
  };
}
