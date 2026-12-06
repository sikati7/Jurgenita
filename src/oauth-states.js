// Paramètres « state » des connexions Google en cours : aléatoires, à usage
// unique, valables quelques minutes, en nombre limité. Ils empêchent qu'un
// autre site termine une connexion Google à votre place (CSRF sur le retour
// OAuth) et qu'une accumulation de connexions abandonnées remplisse la mémoire.
import { randomBytes } from "node:crypto";

export function createStateStore({ ttlMs = 10 * 60_000, max = 50, now = () => Date.now() } = {}) {
  // state → { createdAt, data } ; `data` : ce qui accompagne la connexion
  // (V-20 : le code_verifier PKCE, jamais transmis au navigateur).
  const states = new Map();

  function purge() {
    const limit = now() - ttlMs;
    for (const [state, { createdAt }] of states) if (createdAt <= limit) states.delete(state);
  }

  return {
    create(data = {}) {
      purge();
      // Au-delà du maximum, les plus anciennes connexions en attente sont abandonnées.
      while (states.size >= max) states.delete(states.keys().next().value);
      const state = randomBytes(32).toString("base64url");
      states.set(state, { createdAt: now(), data });
      return state;
    },
    // Données du state, une seule fois, et seulement s'il existe et n'a pas
    // expiré ; sinon null.
    take(state) {
      purge();
      if (typeof state !== "string" || !states.has(state)) return null;
      const { data } = states.get(state);
      states.delete(state);
      return data;
    },
    // Vrai une seule fois, et seulement si le state existe et n'a pas expiré.
    consume(state) {
      return this.take(state) !== null;
    },
    get size() {
      purge();
      return states.size;
    },
  };
}
