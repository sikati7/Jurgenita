// Appels aux services externes avec délai maximal (V-15).
//
// Sans délai, un service qui ne répond jamais bloque pour toujours l'opération
// en cours : un passage du programmateur de publication, une validation client
// qui attend une notification Telegram, etc. Ici, l'appel ET la lecture de la
// réponse doivent se terminer avant l'échéance ; sinon l'appel est abandonné
// (AbortController) et une erreur `DelaiDepasse` est levée.
//
// L'erreur ne recopie jamais l'adresse appelée (elle peut contenir un jeton,
// par exemple l'adresse de l'API Telegram ou un access_token Meta).
//
// La réponse renvoyée a la même forme que celle de fetch pour ce qu'en
// utilisent les connecteurs : `ok`, `status` et `json()`. Son corps a déjà été
// lu (dans le délai) : `json()` renvoie le résultat de cette lecture, ou lève
// l'erreur de lecture (réponse illisible).

// Délais par défaut (millisecondes), modifiables par variable d'environnement.
export const DELAIS = {
  // Lectures (statistiques, commentaires, boîte mail, agenda, avis…).
  lecture: { defaut: 30_000, variable: "JURGENITA_DELAI_LECTURE_MS" },
  // Actions qui changent quelque chose chez le service (publication, réponse,
  // brouillon Gmail) : plus long, une publication avec image peut être lente.
  envoi: { defaut: 120_000, variable: "JURGENITA_DELAI_ENVOI_MS" },
  // Connexion Google (échange de code, rafraîchissement du jeton).
  oauth: { defaut: 30_000, variable: "JURGENITA_DELAI_OAUTH_MS" },
  // Envoi d'un message Telegram (notifications, réponses).
  telegram: { defaut: 15_000, variable: "JURGENITA_DELAI_TELEGRAM_MS" },
  // Durée au-delà de laquelle un passage du programmateur de publication est
  // considéré comme bloqué : le passage suivant peut alors démarrer (voir
  // programmateur.js ; les verrous de publication restent en place).
  passage: { defaut: 900_000, variable: "JURGENITA_DELAI_PASSAGE_MS" },
};

// Bornes d'une valeur configurée : en dehors, le délai par défaut s'applique.
const MIN_MS = 10;
const MAX_MS = 3_600_000;

export function delai(nom, env = process.env) {
  const d = DELAIS[nom];
  if (!d) throw new Error(`Délai inconnu : ${nom}`);
  const brut = env[d.variable];
  if (brut === undefined || brut === "") return d.defaut;
  const n = Number(brut);
  return Number.isInteger(n) && n >= MIN_MS && n <= MAX_MS ? n : d.defaut;
}

export class DelaiDepasse extends Error {
  constructor(service, ms) {
    super(`${service} : délai dépassé (aucune réponse en ${ms >= 1000 ? `${Math.round(ms / 1000)} s` : `${ms} ms`})`);
    this.name = "TimeoutError";
    this.delaiDepasse = true;
  }
}

export async function fetchAvecDelai(url, options = {}, { delaiMs = delai("lecture"), service = "Service externe" } = {}) {
  const controleur = new AbortController();
  let minuteur;
  const echeance = new Promise((_, reject) => {
    minuteur = setTimeout(() => {
      const err = new DelaiDepasse(service, delaiMs);
      controleur.abort(err);
      reject(err);
    }, delaiMs);
  });
  const appel = (async () => {
    const res = await fetch(url, { ...options, signal: controleur.signal });
    let corps;
    try {
      corps = { valeur: await res.json() };
    } catch (erreur) {
      // Échéance atteinte pendant la lecture : c'est un délai dépassé, pas une réponse illisible.
      if (controleur.signal.aborted) throw controleur.signal.reason;
      corps = { erreur };
    }
    return {
      ok: res.ok,
      status: res.status,
      json: async () => {
        if (corps.erreur) throw corps.erreur;
        return corps.valeur;
      },
    };
  })();
  // L'appel abandonné finit souvent par échouer après l'échéance : ce rejet
  // tardif est attendu et ne doit jamais devenir une erreur non traitée.
  appel.catch(() => {});
  try {
    return await Promise.race([appel, echeance]);
  } finally {
    clearTimeout(minuteur);
  }
}
