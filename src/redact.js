// Masquage des secrets dans les journaux et dans les messages d'erreur.
// Deux protections complémentaires :
// - des motifs reconnus (jetons Meta, Google, Telegram, Anthropic, paramètres
//   d'URL sensibles, en-têtes Authorization) ;
// - les valeurs exactes des secrets configurés (.env et accès des marques),
//   fournies par des « sources » enregistrées au démarrage.
import util from "node:util";

const MASK = "[masqué]";

const PATTERNS = [
  // Paramètres d'URL ou de formulaire : access_token=…, refresh_token=…, client_secret=…
  [/\b(access_token|refresh_token|client_secret|id_token|code|token)=([^&\s"'<>]+)/gi, (_, name) => `${name}=${MASK}`],
  // En-têtes et textes « Bearer … » / « OAuth … »
  [/\b(Bearer|OAuth)\s+[A-Za-z0-9._~+/=-]{8,}/g, (_, type) => `${type} ${MASK}`],
  // Cookie de session administrateur (Lot 2b-1)
  [/\b((?:__Host-)?jurgenita_session)=[^;\s"'<>]+/g, (_, name) => `${name}=${MASK}`],
  // Jeton de lien de validation client (V-07) : v1.<identifiant>.<secret>
  [/\bv1\.[A-Za-z0-9_-]{22}\.[A-Za-z0-9_-]{43}\b/g, MASK],
  // Clés Anthropic
  [/\bsk-ant-[A-Za-z0-9_-]{8,}/g, MASK],
  // Jeton de bot Telegram, seul ou dans l'adresse de l'API (bot123456:ABC…)
  [/\b(bot)?\d{6,}:[A-Za-z0-9_-]{30,}/g, MASK],
  // Jetons Meta (EAA…) et Google (ya29.…, 1//…)
  [/\bEAA[A-Za-z0-9]{20,}/g, MASK],
  [/\bya29\.[A-Za-z0-9._-]{10,}/g, MASK],
  [/\b1\/\/[A-Za-z0-9._-]{10,}/g, MASK],
];

// Valeurs secrètes connues : chaque source renvoie une liste de chaînes.
const sources = new Set();
const MIN_SECRET_LENGTH = 8; // en dessous, ce sont des identifiants, pas des secrets

export function addSecretSource(fn) {
  sources.add(fn);
}

// Les plus longues d'abord, pour qu'un secret contenu dans un autre soit bien masqué.
const byLength = (values) => [...values].sort((a, b) => b.length - a.length);

// Dernière liste complète de secrets, et secrets trouvés pendant la collecte en cours.
let lastKnown = [];
let collecting = null;

// Si une source écrit elle-même dans le journal pendant la collecte, ce message
// est masqué avec la dernière liste connue et ce qui a déjà été trouvé, sans
// relancer la collecte (ce qui créerait une boucle infinie).
function knownSecrets() {
  if (collecting) return byLength(new Set([...lastKnown, ...collecting]));
  collecting = new Set();
  try {
    for (const fn of sources) {
      try {
        for (const v of fn() || []) if (typeof v === "string" && v.length >= MIN_SECRET_LENGTH) collecting.add(v);
      } catch {
        // une source illisible ne doit jamais empêcher d'écrire un journal
      }
    }
    lastKnown = byLength(collecting);
    return lastKnown;
  } finally {
    collecting = null;
  }
}

export function redact(text) {
  let out = String(text);
  for (const secret of knownSecrets()) out = out.split(secret).join(MASK);
  for (const [pattern, replacement] of PATTERNS) out = out.replace(pattern, replacement);
  return out;
}

// Chemin d'une requête pour le journal (V-17) : le segment qui porte le jeton
// du lien de validation client est toujours masqué, que le jeton soit valide
// ou non (un jeton inconnu, révoqué ou mal recopié reste une donnée sensible).
export function cheminPourJournal(chemin) {
  return String(chemin).replace(/^(\/(?:api\/)?validation\/)[^/?#]*/i, `$1${MASK}`);
}

// Remplace console.log/info/warn/error par des versions qui masquent les secrets,
// quel que soit le module qui écrit (connecteurs compris).
let installed = false;
export function installConsoleRedaction() {
  if (installed) return;
  installed = true;
  for (const method of ["log", "info", "warn", "error"]) {
    const original = console[method].bind(console);
    console[method] = (...args) => original(redact(util.formatWithOptions({ colors: false }, ...args)));
  }
}
