// Classement des routes HTTP (Lot 2b-1).
//
// - publique : pages sans données, connexion, état de session, état minimal ;
// - validation : espace du client (V-07, Lot 2b-2b). GET et POST
//   /api/validation, avec le jeton du lien dans l'en-tête X-Validation (lu
//   uniquement par cette route). Les anciens chemins /api/validation/<jeton>
//   reçoivent une réponse générique 410 ;
// - retour_oauth : retour de Google après autorisation. Google y renvoie le
//   navigateur depuis son propre site : le cookie de session (SameSite=Strict)
//   n'y est pas envoyé. La connexion ne peut être LANCÉE que par
//   l'administrateur (/auth/google), et le retour n'est accepté qu'avec un
//   « state » créé par ce lancement (usage unique, 10 min, PKCE), le cookie
//   temporaire de ce lancement (SameSite=Lax), une session initiatrice encore
//   valable et la même adresse de retour (V-20, Lot 2b-2a) ;
// - administrateur : tout le reste. Une route absente de ce classement est
//   réservée à l'administrateur par défaut.
//
// Les traitements internes (publication programmée, Telegram, briefing
// automatique, reprise V-12, scripts) appellent directement les modules et ne
// passent jamais par HTTP.
export const PUBLIQUE = "publique";
export const VALIDATION = "validation";
export const RETOUR_OAUTH = "retour_oauth";
export const ADMIN = "administrateur";

// Fichiers de l'interface : aucune donnée, l'interface demande la connexion.
const FICHIERS_PUBLICS = new Set([
  "/", "/index.html", "/app.js", "/edition.js", "/style.css", "/favicon.svg",
  "/connexion.html", "/connexion.js", "/rapport.html", "/validation.html", "/validation",
  "/validation.js", "/validation.css",
]);

const API_PUBLIQUES = new Set([
  "GET /api/status", // version minimale sans session (voir server.js)
  "GET /api/session",
  "POST /api/connexion",
  "POST /api/deconnexion",
]);

export function classer(methodeBrute, chemin) {
  const methode = methodeBrute === "HEAD" ? "GET" : methodeBrute;
  if (API_PUBLIQUES.has(`${methode} ${chemin}`)) return PUBLIQUE;
  if (chemin === "/api/validation" || chemin.startsWith("/api/validation/")) return VALIDATION;
  // Anciens liens /validation/<jeton> : page générique 410 (aucune donnée).
  if (methode === "GET" && /^\/validation\/[^/]*$/.test(chemin)) return PUBLIQUE;
  if (methode === "GET" && chemin === "/auth/google/callback") return RETOUR_OAUTH;
  if (methode === "GET" && FICHIERS_PUBLICS.has(chemin)) return PUBLIQUE;
  return ADMIN;
}
