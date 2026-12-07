// Connexions Google en cours (V-20, Lot 2b-2a).
//
// Chaque connexion lancée par l'administrateur garde, en mémoire seulement :
// - le code_verifier PKCE (jamais transmis au navigateur) ;
// - l'empreinte SHA-256 de la session administrateur qui l'a lancée (jamais
//   l'identifiant de session lui-même) ;
// - l'empreinte SHA-256 d'un nonce aléatoire, indépendant du state, remis au
//   navigateur dans un cookie temporaire (jurgenita_oauth) ;
// - l'adresse de retour exacte (redirect_uri) envoyée à Google ;
// - sa date de création.
//
// Le retour de Google n'est accepté que si TOUT concorde : state connu et
// consommé (usage unique), cookie présent dont l'empreinte correspond (temps
// constant), session initiatrice toujours valable (ni déconnectée, ni expirée,
// ni invalidée par un nouveau secret administrateur), moins de 10 minutes,
// même adresse de retour, verifier PKCE bien formé. Sinon : refus, sans aucun
// appel à Google.
//
// Les connexions d'une session fermée sont supprimées (déconnexion) ; celles
// d'une session devenue invalide le sont au plus tard à la prochaine
// opération. Le nombre de connexions en attente est borné : une accumulation
// de connexions abandonnées ne remplit pas la mémoire.
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";

const sha256 = (texte) => createHash("sha256").update(texte).digest();
const FORMAT_JETON = /^[A-Za-z0-9_-]{43}$/;
const FORMAT_EMPREINTE = /^[0-9a-f]{64}$/;

export const DUREE_MAX_MS = 10 * 60_000;

// `sessionValide(empreinte)` : vrai si la session initiatrice existe encore.
export function createStateStore({ ttlMs = DUREE_MAX_MS, max = 50, now = () => Date.now(), sessionValide = () => false } = {}) {
  if (!(ttlMs > 0 && ttlMs <= DUREE_MAX_MS)) throw new Error("Durée des connexions Google : 10 minutes au plus");
  // state → { cree, verifier, session, nonce (empreinte, Buffer), redirectUri }
  const states = new Map();

  function purge() {
    const t = now();
    for (const [state, e] of states) if (t - e.cree >= ttlMs || !sessionValide(e.session)) states.delete(state);
  }

  return {
    // Nouvelle connexion liée à la session (empreinte). Renvoie le state (dans
    // l'adresse envoyée à Google) et le nonce (cookie temporaire), jamais conservés en clair.
    ouvrir({ verifier, session, redirectUri }) {
      if (typeof verifier !== "string" || !FORMAT_JETON.test(verifier)) throw new Error("Connexion Google : verifier PKCE invalide");
      if (typeof session !== "string" || !FORMAT_EMPREINTE.test(session)) throw new Error("Connexion Google : session administrateur requise");
      if (typeof redirectUri !== "string" || !redirectUri) throw new Error("Connexion Google : adresse de retour manquante");
      purge();
      // Au-delà du maximum, les plus anciennes connexions en attente sont abandonnées.
      while (states.size >= max) states.delete(states.keys().next().value);
      const state = randomBytes(32).toString("base64url");
      const nonce = randomBytes(32).toString("base64url");
      states.set(state, { cree: now(), verifier, session, nonce: sha256(nonce), redirectUri });
      return { state, nonce };
    },

    // Retour de Google. Le state est consommé en premier (usage unique, même
    // en cas de refus). Renvoie { ok: true, verifier, redirectUri } ou
    // { ok: false, motif } (motif pour le journal, jamais affiché).
    consommer(state, { nonce, redirectUri }) {
      if (typeof state !== "string" || !states.has(state)) { purge(); return { ok: false, motif: "state inconnu, déjà utilisé ou expiré" }; }
      const e = states.get(state);
      states.delete(state);
      purge();
      if (typeof nonce !== "string" || !FORMAT_JETON.test(nonce)) return { ok: false, motif: "cookie de connexion absent" };
      if (!timingSafeEqual(sha256(nonce), e.nonce)) return { ok: false, motif: "cookie de connexion d'une autre connexion" };
      if (!sessionValide(e.session)) return { ok: false, motif: "session administrateur fermée ou expirée" };
      if (now() - e.cree >= ttlMs) return { ok: false, motif: "connexion expirée" };
      if (redirectUri !== e.redirectUri) return { ok: false, motif: "adresse de retour différente" };
      if (!FORMAT_JETON.test(e.verifier)) return { ok: false, motif: "verifier PKCE invalide" };
      return { ok: true, verifier: e.verifier, redirectUri: e.redirectUri };
    },

    // Déconnexion : toutes les connexions lancées par cette session sont supprimées.
    supprimerSession(session) {
      for (const [state, e] of states) if (e.session === session) states.delete(state);
    },

    get size() {
      purge();
      return states.size;
    },
  };
}

// Cookie temporaire de la connexion Google : renvoyé par le navigateur au
// retour de Google (navigation venant d'un autre site : SameSite=Lax), limité
// au chemin du retour, 10 minutes au plus. __Secure- (et Secure) en HTTPS.
// (__Host- est impossible ici : il impose Path=/.)
export const NOM_COOKIE_OAUTH = "jurgenita_oauth";
export const NOM_COOKIE_OAUTH_HTTPS = "__Secure-jurgenita_oauth";
export const CHEMIN_RETOUR = "/auth/google/callback";

export const nomCookieOauth = ({ https }) => (https ? NOM_COOKIE_OAUTH_HTTPS : NOM_COOKIE_OAUTH);

export function cookieOauth(valeur, { https, maxAgeS = DUREE_MAX_MS / 1000 }) {
  const attributs = ["HttpOnly", "SameSite=Lax", `Path=${CHEMIN_RETOUR}`, `Max-Age=${maxAgeS}`];
  if (https) attributs.push("Secure");
  return `${nomCookieOauth({ https })}=${valeur}; ${attributs.join("; ")}`;
}

export const cookieOauthEffacement = ({ https }) => cookieOauth("", { https, maxAgeS: 0 });
