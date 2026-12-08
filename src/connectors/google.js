// Connecteur Google : Gmail (lecture + brouillons), Google Agenda (lecture) et
// avis Google Business Profile (lecture + réponse).
// OAuth « application de bureau » : le jeton est gardé dans data/secrets/.
import fs from "node:fs";
import { createHash, randomBytes } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { nomAvisValide } from "../entrees.js";
import { writeJsonAtomic, readJsonFile } from "../atomic-file.js";
import { safeMessage } from "../safe-error.js";
import { fetchAvecDelai, delai } from "../fetch-delai.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const TOKEN_FILE = path.join(process.env.JURGENITA_SECRETS_DIR || path.join(here, "..", "..", "data", "secrets"), "google-token.json");
const SCOPES = [
  "https://www.googleapis.com/auth/gmail.readonly",
  "https://www.googleapis.com/auth/gmail.compose",
  "https://www.googleapis.com/auth/calendar.readonly",
  "https://www.googleapis.com/auth/business.manage",
];
const GMAIL = "https://gmail.googleapis.com/gmail/v1/users/me";

let cached = null; // { access_token, expires_at }

export const configured = () => Boolean(process.env.GOOGLE_CLIENT_ID && process.env.GOOGLE_CLIENT_SECRET);
export const connected = () => configured() && fs.existsSync(TOKEN_FILE);

// ---------------------------------------------------------------------------
// V-20 : PKCE (S256). Le code_verifier reste côté serveur (avec le « state ») ;
// seul son empreinte (code_challenge) part dans l'adresse d'autorisation.
// Un code d'autorisation intercepté est inutilisable sans le verifier.
// ---------------------------------------------------------------------------
const VERIFIER = /^[A-Za-z0-9._~-]{43,128}$/;
const challengeDe = (verifier) => createHash("sha256").update(verifier, "ascii").digest("base64url");

export function nouveauPkce() {
  const verifier = randomBytes(32).toString("base64url"); // 43 caractères, 256 bits
  return { verifier, challenge: challengeDe(verifier) };
}

export function authUrl(redirectUri, state, codeChallenge) {
  if (typeof codeChallenge !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(codeChallenge)) throw new Error("Connexion Google : code_challenge PKCE manquant");
  const params = new URLSearchParams({
    client_id: process.env.GOOGLE_CLIENT_ID,
    redirect_uri: redirectUri,
    response_type: "code",
    scope: SCOPES.join(" "),
    access_type: "offline",
    prompt: "consent",
    state,
    code_challenge: codeChallenge,
    code_challenge_method: "S256",
  });
  return `https://accounts.google.com/o/oauth2/v2/auth?${params}`;
}

// Erreur OAuth : `oauthErreur` porte le code renvoyé par Google (ex.
// « invalid_grant ») pour que l'appelant réagisse sans analyser le texte.
async function tokenRequest(params) {
  // V-15 : délai maximal.
  const res = await fetchAvecDelai("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      client_id: process.env.GOOGLE_CLIENT_ID,
      client_secret: process.env.GOOGLE_CLIENT_SECRET,
      ...params,
    }),
  }, { delaiMs: delai("oauth"), service: "Google OAuth" });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(`Google OAuth : ${data.error_description || data.error || res.status}`), { oauthErreur: typeof data.error === "string" ? data.error : "" });
  return data;
}

// Jeton de rafraîchissement enregistré, ou null (absent, illisible, vide).
function jetonEnregistre() {
  const r = readJsonFile(TOKEN_FILE);
  return r.etat === "ok" && typeof r.valeur.refresh_token === "string" && r.valeur.refresh_token ? r.valeur : null;
}

// Révocation chez Google (V-20). Ne lève jamais d'erreur et ne journalise
// jamais le jeton : renvoie true si Google confirme (ou si le jeton était déjà
// invalide), false sinon (refus, délai dépassé, réseau).
async function revoquer(jeton) {
  try {
    const res = await fetchAvecDelai("https://oauth2.googleapis.com/revoke", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ token: jeton }),
    }, { delaiMs: delai("oauth"), service: "Google OAuth" });
    if (res.ok) return true;
    const data = await res.json().catch(() => ({}));
    return data?.error === "invalid_token"; // déjà révoqué ou expiré : rien à faire
  } catch (err) {
    console.warn(`[google] révocation du jeton impossible : ${safeMessage(err)}`);
    return false;
  }
}

// Adresse du compte Gmail d'un jeton d'accès, ou null si elle ne peut pas être lue.
async function compteGmail(accesToken) {
  try {
    const res = await fetchAvecDelai(`${GMAIL}/profile`, { headers: { authorization: `Bearer ${accesToken}` } }, { delaiMs: delai("lecture"), service: "Google" });
    const data = await res.json().catch(() => ({}));
    return res.ok && typeof data.emailAddress === "string" ? data.emailAddress.toLowerCase() : null;
  } catch {
    return null;
  }
}

// Ancien jeton après une reconnexion (V-20). Le NOUVEAU jeton est déjà écrit.
// Google révoque l'AUTORISATION entière quand on révoque un jeton : révoquer
// l'ancien jeton d'un MÊME compte retirerait aussi le nouveau. L'ancien n'est
// donc révoqué que s'il appartient à un AUTRE compte Google ; s'il est déjà
// invalide, rien n'est fait ; dans le doute (compte illisible), il est
// conservé chez Google plutôt que de risquer de couper la nouvelle connexion.
async function traiterAncienJeton(ancien, nouvelAcces) {
  let ancienAcces;
  try {
    ancienAcces = (await tokenRequest({ refresh_token: ancien, grant_type: "refresh_token" })).access_token;
  } catch (err) {
    return err.oauthErreur === "invalid_grant" ? "deja_invalide" : "conserve";
  }
  const [nouveauCompte, ancienCompte] = await Promise.all([compteGmail(nouvelAcces), compteGmail(ancienAcces)]);
  if (!nouveauCompte || !ancienCompte) return "conserve";
  if (nouveauCompte === ancienCompte) return "meme_compte";
  return (await revoquer(ancien)) ? "revoque" : "echec";
}

export async function handleCallback(code, redirectUri, codeVerifier) {
  if (typeof codeVerifier !== "string" || !VERIFIER.test(codeVerifier)) {
    throw Object.assign(new Error("Connexion Google refusée : vérification PKCE manquante."), { status: 400 });
  }
  const ancien = jetonEnregistre()?.refresh_token ?? null;
  const data = await tokenRequest({ code, code_verifier: codeVerifier, redirect_uri: redirectUri, grant_type: "authorization_code" });
  if (!data.refresh_token) throw new Error("Google n'a pas renvoyé de jeton de rafraîchissement. Réessayez.");
  // V-11 : écriture atomique (fichier temporaire, vidage sur le disque,
  // vérification, remplacement) : jamais de jeton tronqué après un arrêt.
  // V-20 : le nouveau jeton est écrit AVANT tout traitement de l'ancien.
  writeJsonAtomic(TOKEN_FILE, { refresh_token: data.refresh_token, scope: data.scope || "" }, { mode: 0o600 });
  cached = { access_token: data.access_token, expires_at: Date.now() + (data.expires_in - 60) * 1000 };
  let ancienJeton = "aucun";
  if (ancien && ancien !== data.refresh_token) {
    ancienJeton = await traiterAncienJeton(ancien, data.access_token);
    if (ancienJeton === "echec" || ancienJeton === "conserve") {
      console.warn("[google] L'ancienne autorisation Google n'a pas pu être retirée automatiquement : vous pouvez la retirer depuis votre compte Google (Sécurité → Applications tierces).");
    }
  }
  return { ancienJeton };
}

// Déconnexion (V-20) : révocation chez Google, puis suppression du fichier
// local, MÊME si la révocation échoue ou dépasse le délai.
export async function disconnect() {
  const jeton = jetonEnregistre()?.refresh_token ?? null;
  cached = null;
  let revocation = "aucun_jeton";
  try {
    if (jeton) revocation = (await revoquer(jeton)) ? "revoque" : "echec";
  } finally {
    fs.rmSync(TOKEN_FILE, { force: true });
    cached = null;
  }
  return { revocation };
}

// invalid_grant (V-20) : Google refuse le jeton enregistré (accès retiré,
// mot de passe changé, jeton expiré). Le fichier est marqué « refusé » : plus
// aucune tentative de rafraîchissement (pas de boucle), état « reconnexion
// nécessaire » jusqu'à une nouvelle connexion. Le marquage n'a lieu que si le
// fichier contient toujours CE jeton (une reconnexion entre-temps est gardée).
const reconnexionNecessaire = () => Object.assign(new Error("Google : reconnexion nécessaire (jeton refusé par Google)"), { reconnexion: true });
function marquerRefuse(jeton) {
  try {
    const actuel = jetonEnregistre();
    if (actuel && actuel.refresh_token === jeton && actuel.refuse_par_google !== true) {
      writeJsonAtomic(TOKEN_FILE, { ...actuel, refuse_par_google: true, refuse_le: new Date().toISOString() }, { mode: 0o600 });
    }
  } catch (err) {
    console.error(`[google] marquage du jeton refusé impossible : ${safeMessage(err)}`);
  }
  console.warn("[google] Google a refusé le jeton enregistré (accès retiré ou expiré) : reconnectez Google depuis Profil → Connexions.");
}

async function accessToken() {
  if (cached && cached.expires_at > Date.now()) return cached.access_token;
  const valeur = jetonEnregistre();
  if (!valeur) throw new Error("Google : aucun jeton lisible");
  if (valeur.refuse_par_google === true) throw reconnexionNecessaire();
  let data;
  try {
    data = await tokenRequest({ refresh_token: valeur.refresh_token, grant_type: "refresh_token" });
  } catch (err) {
    if (err.oauthErreur === "invalid_grant") {
      cached = null;
      marquerRefuse(valeur.refresh_token);
      throw reconnexionNecessaire();
    }
    throw err;
  }
  cached = { access_token: data.access_token, expires_at: Date.now() + (data.expires_in - 60) * 1000 };
  return cached.access_token;
}

async function gfetch(url, options = {}) {
  // V-15 : délai maximal ; plus long pour une action (brouillon, réponse à un avis).
  const envoi = options.method && options.method !== "GET";
  const res = await fetchAvecDelai(url, {
    ...options,
    headers: { authorization: `Bearer ${await accessToken()}`, "content-type": "application/json", ...options.headers },
  }, { delaiMs: delai(envoi ? "envoi" : "lecture"), service: "Google" });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`Google : ${data.error?.message || res.status}`);
  return data;
}

const decode = (b64) => Buffer.from(b64.replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf8");

function findPart(part, mimeType) {
  if (part.mimeType === mimeType && part.body?.data) return decode(part.body.data);
  for (const p of part.parts || []) {
    const text = findPart(p, mimeType);
    if (text) return text;
  }
  return "";
}

// Le texte brut est préféré ; à défaut, le HTML est réduit à son texte.
function findBody(payload) {
  const plain = findPart(payload, "text/plain");
  if (plain) return plain;
  return findPart(payload, "text/html").replace(/<style[\s\S]*?<\/style>/gi, "").replace(/<[^>]+>/g, " ").replace(/&nbsp;/g, " ").replace(/\s+/g, " ");
}

export async function inbox({ max = 15 } = {}) {
  const q = encodeURIComponent("in:inbox newer_than:3d -category:promotions -category:social");
  const list = await gfetch(`${GMAIL}/messages?maxResults=${max}&q=${q}`);
  const messages = await Promise.all((list.messages || []).map((m) => gfetch(`${GMAIL}/messages/${m.id}?format=full`)));
  return messages.map((m) => {
    const header = (name) => m.payload.headers.find((h) => h.name.toLowerCase() === name)?.value || "";
    return {
      id: m.id,
      threadId: m.threadId,
      messageId: header("message-id"),
      de: header("from"),
      objet: header("subject") || "(sans objet)",
      recu: new Date(Number(m.internalDate)).toISOString(),
      corps: (findBody(m.payload) || m.snippet || "").trim().slice(0, 4000),
    };
  });
}

const b64url = (s) => Buffer.from(s, "utf8").toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const encodeHeader = (s) => (/^[\x20-\x7e]*$/.test(s) ? s : `=?UTF-8?B?${Buffer.from(s, "utf8").toString("base64")}?=`);

// ---------------------------------------------------------------------------
// Validation d'un brouillon (V-09) : aucune valeur ne peut ajouter un en-tête
// (CR/LF), un destinataire (liste, nom affiché) ou changer la structure du
// message. Toute valeur refusée donne 400, avant tout appel à Gmail. Les
// messages d'erreur ne recopient jamais la valeur refusée.
// ---------------------------------------------------------------------------
const refus = (message) => Object.assign(new Error(message), { status: 400 });
// Caractères de contrôle (dont CR, LF, tabulation) et séparateurs de ligne Unicode.
const CONTROLE = /[\x00-\x1f\x7f\u2028\u2029]/;
// Une seule adresse simple local@domaine : ni nom affiché, ni liste, ni espace.
const ADRESSE = /^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]{1,64}@[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)+$/;
// Un seul identifiant de message <…>, sans espace, chevron interne ni contrôle.
const MESSAGE_ID = /^<[^<>\s\x00-\x1f\x7f]{1,996}>$/;
const FIL = /^[A-Za-z0-9_-]{1,64}$/;

export function validerBrouillon({ to, subject, body, threadId, inReplyTo } = {}) {
  if (typeof to !== "string" || to.length > 254 || CONTROLE.test(to) || !ADRESSE.test(to)) {
    throw refus("Destinataire invalide : indiquez une seule adresse email simple (nom@domaine), sans nom affiché, virgule ni retour à la ligne.");
  }
  if (subject === undefined || subject === null) subject = "";
  if (typeof subject !== "string" || subject.length > 998 || CONTROLE.test(subject)) {
    throw refus("Objet invalide : une seule ligne de texte (998 caractères au plus), sans retour à la ligne ni caractère de contrôle.");
  }
  if (typeof body !== "string") throw refus("Texte du brouillon invalide : un texte est attendu.");
  if (threadId !== undefined && threadId !== null && threadId !== "" && (typeof threadId !== "string" || !FIL.test(threadId))) {
    throw refus("Identifiant de conversation Gmail invalide.");
  }
  if (inReplyTo !== undefined && inReplyTo !== null && inReplyTo !== "" && (typeof inReplyTo !== "string" || inReplyTo.length > 998 || !MESSAGE_ID.test(inReplyTo))) {
    throw refus("Identifiant du message auquel on répond invalide : un seul identifiant <…> est attendu.");
  }
  return { to, subject, body, threadId: threadId || "", inReplyTo: inReplyTo || "" };
}

// En-têtes autorisés, dans cet ordre exact. Défense en profondeur : chaque
// ligne doit être en ASCII imprimable et porter le nom attendu.
const EN_TETES = ["To", "Subject", "MIME-Version", "Content-Type", "Content-Transfer-Encoding", "In-Reply-To", "References"];
function verifierEnTetes(lignes) {
  const noms = lignes.map((l) => l.slice(0, l.indexOf(":")));
  const attendus = EN_TETES.slice(0, lignes.length);
  if (lignes.some((l) => !/^[\x20-\x7e]+$/.test(l)) || noms.join("\n") !== attendus.join("\n") || (lignes.length !== 5 && lignes.length !== 7)) {
    throw refus("Brouillon refusé : en-têtes inattendus.");
  }
}

// Crée un brouillon dans Gmail (jamais d'envoi).
export async function createDraft(brouillon) {
  const { to, subject, body, threadId, inReplyTo } = validerBrouillon(brouillon);
  const lines = [
    `To: ${to}`,
    `Subject: ${encodeHeader(subject)}`,
    "MIME-Version: 1.0",
    "Content-Type: text/plain; charset=UTF-8",
    "Content-Transfer-Encoding: 8bit",
  ];
  // References : construit uniquement à partir de l'identifiant validé.
  if (inReplyTo) lines.push(`In-Reply-To: ${inReplyTo}`, `References: ${inReplyTo}`);
  verifierEnTetes(lines);
  // Le corps vient après la ligne vide qui termine les en-têtes : son contenu
  // n'est jamais lu comme un en-tête.
  const raw = b64url(`${lines.join("\r\n")}\r\n\r\n${body}`);
  return gfetch(`${GMAIL}/drafts`, { method: "POST", body: JSON.stringify({ message: { raw, ...(threadId ? { threadId } : {}) } }) });
}

export async function agenda() {
  const start = new Date();
  start.setHours(0, 0, 0, 0);
  const end = new Date(start.getTime() + 86400000);
  const params = new URLSearchParams({ timeMin: start.toISOString(), timeMax: end.toISOString(), singleEvents: "true", orderBy: "startTime" });
  const data = await gfetch(`https://www.googleapis.com/calendar/v3/calendars/primary/events?${params}`);
  return (data.items || []).map((e) => ({
    heure: e.start.dateTime ? new Date(e.start.dateTime).toLocaleTimeString("fr-FR", { hour: "2-digit", minute: "2-digit", timeZone: "Europe/Paris" }) : "Journée",
    titre: e.summary || "(sans titre)",
    lieu: e.location || "",
  }));
}

const STARS = { ONE: 1, TWO: 2, THREE: 3, FOUR: 4, FIVE: 5 };

// Avis d'un établissement. `location` : « accounts/123/locations/456 ».
export async function reviews(location) {
  const data = await gfetch(`https://mybusiness.googleapis.com/v4/${location}/reviews?pageSize=20`);
  return (data.reviews || []).map((r) => ({
    id: `gr_${r.reviewId}`,
    ref: r.name,
    reseau: "google",
    plateforme: "Google",
    type: "avis",
    auteur: r.reviewer?.displayName || "Client Google",
    post: `Avis Google — ${STARS[r.starRating] ?? "?"}/5`,
    note: STARS[r.starRating] ?? null,
    texte: r.comment || "(avis sans commentaire)",
    date: r.updateTime || r.createTime,
    deja_repondu: Boolean(r.reviewReply),
  }));
}

// `location` : établissement de la marque active (obligatoire, F2a).
export async function replyReview(location, name, comment) {
  // V-14 : le nom de l'avis entre dans le chemin de l'API ; il doit désigner un
  // avis de l'établissement de la marque, sans caractère qui change la cible.
  if (!nomAvisValide(name, location)) throw Object.assign(new Error("Référence d'avis Google invalide : rien n'a été envoyé."), { status: 400 });
  if (typeof comment !== "string" || !comment.trim() || comment.length > 4000) throw Object.assign(new Error("Réponse invalide : rien n'a été envoyé."), { status: 400 });
  return gfetch(`https://mybusiness.googleapis.com/v4/${name}/reply`, { method: "PUT", body: JSON.stringify({ comment }) });
}
