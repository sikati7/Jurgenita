// Programmateur de publication (V-04, V-15/N-01) : lance un passage à chaque
// déclenchement, jamais deux en même temps… sauf si le passage en cours est
// bloqué.
//
// Les appels externes ont désormais un délai maximal (fetch-delai.js) : un
// passage se termine donc normalement. Par sécurité, si un passage dépasse
// `delaiMaxMs` (cause imprévue), le programmateur cesse de l'attendre : le
// passage suivant peut démarrer, au lieu que toutes les publications futures
// de toutes les marques restent arrêtées jusqu'au redémarrage.
//
// Ce n'est jamais une republication : le passage abandonné garde ses verrous
// de publication (publisher.js) tant qu'il n'est pas terminé, et un contenu
// « publication en cours » ou « à vérifier » n'est jamais republié
// automatiquement (registre durable, V-12).
import { safeMessage } from "./safe-error.js";

export function creerProgrammateur({ passage, delaiMaxMs, maintenant = () => Date.now(), journal = console }) {
  let enCours = null; // { debut } du passage attendu

  return {
    get occupe() {
      return enCours !== null;
    },
    // Renvoie true si un passage a été lancé (et l'a attendu), false sinon.
    async declencher() {
      if (enCours) {
        const duree = maintenant() - enCours.debut;
        if (duree < delaiMaxMs) return false;
        journal.error(`[publication] le passage précédent dure depuis ${Math.round(duree / 1000)} s sans se terminer : il n'est plus attendu, le passage suivant démarre (ses verrous de publication restent en place, aucun contenu n'est republié).`);
      }
      const moi = { debut: maintenant() };
      enCours = moi;
      try {
        await passage();
      } catch (err) {
        journal.error(`[publication] ${safeMessage(err)}`);
      } finally {
        if (enCours === moi) enCours = null;
      }
      return true;
    },
  };
}
