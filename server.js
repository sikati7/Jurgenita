// Serveur Jurgenita : sert l'interface (public/), l'API JSON et les connecteurs.
import http from "node:http";
import net from "node:net";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { randomUUID, randomBytes } from "node:crypto";
import Anthropic from "@anthropic-ai/sdk";
import * as redaction from "./src/redact.js";
import { createStateStore, cookieOauth, cookieOauthEffacement, nomCookieOauth, CHEMIN_RETOUR as CHEMIN_RETOUR_OAUTH } from "./src/oauth-states.js";
import { safeForLog } from "./src/safe-error.js";
import * as reseau from "./src/reseau.js";
import * as liensValidation from "./src/liens-validation.js";

// Les journaux masquent les secrets dès le démarrage, quel que soit le module qui écrit.
redaction.installConsoleRedaction();

// Une vraie erreur fatale (non rattrapée) : journalisée de façon sûre — sans
// extrait de fichier ni propriétés brutes, et masquée — puis arrêt propre avec
// le code 1, plutôt que de continuer dans un état incohérent. L'écriture est
// synchrone pour que le message ne soit pas perdu par l'arrêt (Windows).
function fatal(kind) {
  return (err) => {
    try { fs.writeSync(2, `${redaction.redact(`[fatal] ${kind} : ${safeForLog(err)}`)}\n`); }
    catch { /* rien de plus à faire : on s'arrête quand même */ }
    process.exit(1);
  };
}
process.on("uncaughtException", fatal("erreur non rattrapée"));
process.on("unhandledRejection", fatal("promesse rejetée non rattrapée"));

const here = path.dirname(fileURLToPath(import.meta.url));
if (fs.existsSync(path.join(here, ".env"))) process.loadEnvFile(path.join(here, ".env"));

// Lot 2b-1 (D2/D8) : le point d'écoute principal reste local ; l'accès réseau
// passe uniquement par le point d'écoute séparé du reverse proxy HTTPS
// (src/reseau.js). Configuration incohérente → démarrage refusé, avant toute
// autre action (aucune exception HTTP sans TLS).
const HOST = process.env.HOST || "127.0.0.1";
const confReseau = reseau.lireConfiguration();
{
  const refus = reseau.verifierExposition(HOST, confReseau);
  if (refus) {
    fs.writeSync(2, `\n  ✗ ${refus}\n\n`);
    process.exit(1);
  }
}

// V-07 : durée des liens de validation client (JURGENITA_VALIDATION_JOURS,
// 1 à 90 jours, 30 par défaut). Valeur invalide → démarrage refusé.
try { liensValidation.dureeJours(); } catch (err) {
  fs.writeSync(2, `\n  ✗ ${err.message}\n    Jurgenita arrêtée.\n\n`);
  process.exit(1);
}

const SECRET_ENV = [
  "ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "GOOGLE_CLIENT_SECRET", "META_ACCESS_TOKEN",
  "TIKTOK_ACCESS_TOKEN", "LINKEDIN_ACCESS_TOKEN", "TELEGRAM_BOT_TOKEN",
];
redaction.addSecretSource(() => SECRET_ENV.map((name) => process.env[name]));

const store = await import("./src/store.js");
const brands = await import("./src/brands.js");
const sources = await import("./src/sources.js");
const brouillons = await import("./src/brouillons.js");
const publisher = await import("./src/publisher.js");
const maintenance = await import("./src/maintenance.js");
const instance = await import("./src/instance.js");

// V-12 : une seule instance par dossier de données (verrous en mémoire).
let verrouInstance;
try {
  verrouInstance = instance.acquerir(store.dossierRuntime());
} catch (err) {
  fs.writeSync(2, `\n  ✗ ${err.message}\n\n`);
  process.exit(1);
}
process.on("exit", () => verrouInstance.liberer());
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(signal, () => process.exit(0));
const security = await import("./src/security.js");
const approbation = await import("./src/approbation.js");
const { fuseauMarque } = await import("./src/temps.js");

// F2c-2 : fuseau de programmation d'une marque. Profil lisible sans fuseau
// valide → Africa/Douala (D-a) ; profil illisible → refus (rien n'est écrit),
// jamais de repli (Q2).
function fuseauProgrammation(marque) {
  const profil = store.read("profile", marque);
  if (!profil || typeof profil !== "object" || Array.isArray(profil)) throw fail(409, "Profil de la marque illisible : rien n'a été modifié.");
  return fuseauMarque(profil.fuseau);
}
const entrees = await import("./src/entrees.js");
const google = await import("./src/connectors/google.js");
const meta = await import("./src/connectors/meta.js");
const telegram = await import("./src/connectors/telegram.js");
const { creerReponseTelegram } = await import("./src/telegram-commandes.js");
const { creerProgrammateur } = await import("./src/programmateur.js");
const { delai } = await import("./src/fetch-delai.js");
const secretDir = await import("./src/secret-dir.js");
const auth = await import("./src/auth.js");
const acces = await import("./src/routes-acces.js");
const LIVE = !process.env.JURGENITA_DEMO && Boolean(process.env.ANTHROPIC_API_KEY || process.env.ANTHROPIC_AUTH_TOKEN);
const brain = LIVE ? await import("./src/claude.js") : await import("./src/demo.js");
// Jetons des marques : dernières valeurs valides connues, pour qu'ils restent
// masqués même pendant un verrou passager sur leur fichier (masquage seulement).
redaction.addSecretSource(() => brands.secretsForRedaction());

const PORT = Number(process.env.PORT || 3000);
const PUBLIC_DIR = path.join(here, "public");
const GLOBAL_DATA = { inbox: () => sources.inbox(), agenda: () => sources.agenda() };
const BRAND_DATA = {
  // F1 (D1) : brouillons de la marque de la requête seulement.
  drafts: (b) => brouillons.lister(b),
  profile: (b) => store.read("profile", b),
  notes: (b) => store.read("notes", b),
  veille: (b) => store.read("veille", b),
  calendar: (b) => sources.calendar(b),
  community: (b) => sources.community(b),
  stats: (b) => sources.stats(b),
  ads: (b) => sources.ads(b),
};
const MIME = { ".html": "text/html; charset=utf-8", ".css": "text/css", ".js": "text/javascript", ".svg": "image/svg+xml", ".json": "application/json" };

function send(res, status, body, headers = {}) {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", ...headers });
  res.end(JSON.stringify(body));
}

function fail(status, message) {
  return Object.assign(new Error(message), { status });
}

// Taille maximale du corps d'une requête : 1 Mo, sauf pour l'analyse d'images.
const BODY_LIMIT = 1_000_000;
const BODY_LIMITS = { "/api/vision": 20_000_000 };

// Un corps trop gros est lu jusqu'au bout sans être gardé en mémoire : couper la
// connexion en plein envoi ferait voir au navigateur une erreur réseau au lieu
// du message 413 (le délai maximal de Node, requestTimeout, borne la lecture).
function receive(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let tooBig = Number(req.headers["content-length"]) > limit;
    req.on("data", (chunk) => {
      if (tooBig) return;
      size += chunk.length;
      if (size > limit) {
        tooBig = true;
        chunks.length = 0;
      } else chunks.push(chunk);
    });
    req.on("end", () => (tooBig ? reject(fail(413, "Requête trop volumineuse")) : resolve(Buffer.concat(chunks))));
    req.on("error", reject);
  });
}

async function readBody(req, limit = BODY_LIMIT) {
  const raw = await receive(req, limit);
  if (!raw.length) return {};
  let body;
  try {
    body = JSON.parse(raw.toString("utf8"));
  } catch {
    throw fail(400, "Corps JSON invalide");
  }
  if (body === null || typeof body !== "object" || Array.isArray(body)) throw fail(400, "Le corps de la requête doit être un objet JSON");
  return body;
}

// Ce que voit le navigateur quand une erreur survient. Les erreurs prévues
// (statut < 500, refus, services externes) gardent leur message, masqué ;
// les erreurs inattendues donnent un message générique et une référence,
// le détail n'allant que dans le journal.
function publicError(err) {
  // Fichier momentanément verrouillé : message prévu pour l'utilisateur, à réessayer.
  if (err.status === 503 && err.retryAfter) return { status: 503, erreur: redaction.redact(err.message), retryAfter: err.retryAfter };
  if (err.status && err.status < 500) return { status: err.status, erreur: redaction.redact(err.message) };
  if (err instanceof Anthropic.APIError) {
    const why = { 401: "clé API refusée", 403: "accès refusé", 429: "trop de demandes, réessayez dans un instant" }[err.status] || "service momentanément indisponible";
    return { status: 502, erreur: `Claude : ${why}`, log: true };
  }
  if (err.constructor?.name === "RefusalError") return { status: 422, erreur: err.message };
  // Erreur levée volontairement par Jurgenita ou par un connecteur (Error simple, sans code système).
  if (err.constructor === Error && !err.code) {
    const external = /^(Meta|Google|TikTok|LinkedIn|Telegram)\b/.test(err.message);
    return { status: external ? 502 : 500, erreur: redaction.redact(err.message), log: true };
  }
  const ref = randomBytes(4).toString("hex");
  return { status: 500, erreur: `Erreur interne (réf. ${ref}). Le détail est dans le journal du serveur.`, log: true, ref };
}

// Renvoie false si l'envoi a échoué (F2c-2 : un signalement non délivré est
// réessayé au passage suivant) ; rien si Telegram n'est pas configuré.
const notify = async (text) => {
  if (!telegram.ready()) return;
  try { await telegram.send(text); return true; } catch (err) { console.error("[telegram]", err.message); return false; }
};

// Briefing pour Telegram : un message par marque, pas plus d'une fois par jour.
let lastTelegramBriefing = null;
async function sendTelegramBriefing() {
  for (const b of brands.list()) {
    await telegram.send(`━━ ${b.nom.toUpperCase()} ━━\n\n${telegram.formatBriefing(await brain.briefing(b.id))}`);
  }
  lastTelegramBriefing = new Date().toDateString();
}

// Données réunies pour le rapport client, puis analysées par Jurgenita.
async function buildReport(brand) {
  const [statistiques, publicite, communaute] = await Promise.all([sources.stats(brand), sources.ads(brand), sources.community(brand)]);
  const calendrier = sources.calendar(brand);
  const parType = {};
  for (const c of communaute) parType[c.type] = (parType[c.type] || 0) + 1;
  const data = {
    marque: brands.get(brand).nom,
    genere_le: new Date().toISOString(),
    statistiques,
    publicite: {
      ...publicite,
      total_depense: Number(publicite.annonces.reduce((n, a) => n + a.depense, 0).toFixed(2)),
      total_conversions: publicite.annonces.reduce((n, a) => n + (a.conversions || 0), 0),
    },
    communaute: { interactions: communaute.length, par_type: parType },
    contenus: {
      publies: calendrier.filter((x) => x.statut === "publié").length,
      planifies: calendrier.filter((x) => !["publié", "échec"].includes(x.statut)).length,
    },
  };
  return { donnees: data, analyse: await brain.reportInsights(data, brand) };
}


const routes = {
  // Version complète réservée à l'administrateur (version publique minimale : voir le serveur).
  "GET /api/status": (body, brand) => ({
    mode: LIVE ? "live" : "demo",
    modele: LIVE ? brain.MODEL : null,
    marque: brand,
    marques: brands.list(),
    profil: store.read("profile", brand),
    connexions: {
      ...sources.connections(brand),
      telegram: { configure: telegram.configured(), pret: telegram.ready() },
      protection_secrets: secretDir.rapportPublic(secretDir.dernierRapport()),
    },
  }),

  // Marques
  "POST /api/brands": (body) => brands.create(body),
  "POST /api/brands/delete": async (body) => {
    await brands.remove(body.id);
    return { ok: true };
  },
  "PUT /api/brand/connexions": async (body, brand) => {
    await brands.saveConfig(brand, body);
    return brands.connectionStatus(brand);
  },
  // V-07 : lien de validation client. Générer remplace (révoque) le lien
  // précédent ; le jeton n'est remis qu'ici, une seule fois (jamais relisible).
  "GET /api/brand/validation-link": (body, brand) => brands.etatLienValidation(brand),
  "POST /api/brand/validation-link": async (body, brand) => {
    const { jeton, ...etat } = await brands.genererLienValidation(brand);
    const chemin = `/validation#${jeton}`;
    return { ...etat, chemin, adresse: confReseau.urlPublique ? `${confReseau.urlPublique}${chemin}` : null };
  },
  "POST /api/brand/validation-link/revoke": async (body, brand) => ({ revoque: await brands.revoquerLienValidation(brand), ...brands.etatLienValidation(brand) }),
  // V-14 : seuls les champs du profil, avec leurs types et tailles (clé inconnue → 400).
  "PUT /api/profile": (body, brand) => store.write("profile", { ...store.read("profile", brand), ...entrees.profil(body) }, brand),

  // Assistant
  "POST /api/briefing": (body, brand) => brain.briefing(brand),
  "POST /api/email/reply": (body, brand) => brain.emailReply(body, brand),
  "POST /api/studio": (body, brand) => {
    if (!body.sujet?.trim()) throw fail(400, "Indiquez un sujet");
    return brain.contentStudio(body, brand);
  },
  "POST /api/vision": (body, brand) => {
    if (!Array.isArray(body.images) || !body.images.length) throw fail(400, "Aucune image reçue");
    return brain.visionReport(body, brand);
  },
  "POST /api/chat": (body, brand) => {
    if (!body.message?.trim()) throw fail(400, "Message vide");
    return brain.chat({ conversationId: body.conversationId || randomUUID(), message: body.message }, brand);
  },
  "POST /api/chat/reset": (body, brand) => (brain.resetConversation(body.conversationId, brand), { ok: true }),

  // Communauté
  "POST /api/community": (body, brand) => brain.communityTriage(brand),
  "POST /api/community/publish": async (body, brand) => {
    if (typeof body.message === "string" && !body.message.trim()) throw fail(400, "Réponse vide");
    body = entrees.reponseCommunaute(body); // V-14 : réseau, référence et message contrôlés avant tout appel
    if (body.reseau === "google") {
      if (!sources.googleState().avis_autorises) throw fail(400, "Avis Google non connectés (reconnectez Google depuis Profil → Connexions)");
      // F2a : la réponse est liée à la marque active. Son établissement vient
      // de ses accès, ou du .env uniquement s'il lui est associé (V-03) ; il
      // doit être configuré, bien formé, et l'avis doit lui appartenir.
      const location = brands.config(brand).googleBusinessLocation;
      if (!location) throw fail(400, "Aucun établissement Google n'est configuré pour cette marque (Profil → Connexions) : rien n'a été envoyé.");
      if (!entrees.emplacementGoogleValide(location)) throw fail(400, "L'établissement Google configuré pour cette marque est mal formé (attendu : accounts/…/locations/…) : rien n'a été envoyé.");
      if (!entrees.nomAvisValide(body.ref, location)) throw fail(400, "Cet avis n'appartient pas à l'établissement Google de cette marque : rien n'a été envoyé.");
      await google.replyReview(location, body.ref, body.message);
      return { ok: true };
    }
    const cfg = brands.config(brand).meta;
    if (!meta.configured(cfg)) throw fail(400, "Meta n'est pas connecté pour cette marque");
    await meta.reply(cfg, body);
    return { ok: true };
  },

  // Calendrier, validation et publication
  // V-08 : le champ `approbation` n'est jamais accepté depuis une requête, ni
  // l'identifiant `id` (généré côté serveur, unique : aucun doublon possible).
  // V-14 : champs du formulaire uniquement (types, formats, tailles) ; aucun
  // statut de publication ni champ réservé au circuit de publication.
  "POST /api/calendar": (body, brand) => store.append("calendar", { statut: "idée", heure: "18:00", legende: "", image_url: "", ...entrees.creationContenu(body) }, brand),
  "POST /api/calendar/update": (body, brand) => {
    const { id, ...changes } = entrees.modificationContenu(body);
    if (changes.statut && !publisher.STATUTS.includes(changes.statut)) throw fail(400, "Statut inconnu");
    if (changes.statut === "publié") throw fail(400, "Utilisez « Publier maintenant »");
    publisher.verifierModification(brand, id, changes); // V-04 : rien pendant une publication, statut de publication figé
    const item = sources.calendarItem(brand, id); // 409 si l'identifiant est en double
    if (!item) throw fail(404, "Contenu introuvable");
    // V-08 : approbation liée à la version approuvée (posée, conservée ou retirée ici seulement).
    const aEnregistrer = approbation.appliquerChangements(item, changes);
    // V-07 : un contenu soumis au client doit avoir une image qu'il peut voir (https ou aucune).
    const apres = { ...item, ...aEnregistrer };
    // F2c-2 (D-d, Q1) : date et heure valides dans le fuseau de la marque, sinon
    // refus de TOUTE la modification (aucune heure de remplacement, rien d'écrit) :
    // - approbation ou envoi au client demandés ;
    // - date/heure modifiées d'un contenu approuvé ou en validation ;
    // - approbation retirée par la modification (V-08 : retour automatique en
    //   validation ou en brouillon) : jamais d'approbation invalide conservée.
    const demande = ["approuvé", "en validation"].includes(changes.statut);
    const retrait = item.statut === "approuvé" && !("statut" in changes) && apres.statut !== "approuvé";
    const dateChangee = ["approuvé", "en validation"].includes(apres.statut) && ("date" in changes || "heure" in changes);
    if (demande || retrait || dateChangee) {
      const p = approbation.programmation(apres, fuseauProgrammation(brand));
      if (!p.ok) {
        const quoi = retrait ? "Modification refusée (elle retire l'approbation)" : apres.statut === "approuvé" ? "Contenu non approuvé" : "Contenu non envoyé en validation";
        throw fail(400, `${quoi} : ${approbation.libelleProbleme(p.code)}. Indiquez une date et une heure de publication valides. Rien n'a été modifié.`);
      }
    }
    if (apres.statut === "en validation" && !approbation.imageAffichable(apres.image_url)) {
      throw fail(400, "Pour être soumis au client, le visuel doit être une adresse https (ou être retiré) : sinon le client ne le verrait pas avant de l'approuver. Rien n'a été modifié.");
    }
    return sources.updateCalendarItem(brand, id, aEnregistrer);
  },
  "POST /api/calendar/delete": (body, brand) => (publisher.verifierModification(brand, body.id), sources.removeCalendarItem(brand, body.id), { ok: true }),
  "POST /api/calendar/publish": (body, brand) => publisher.publishNow(brand, body.id),
  // V-04 : résultat incertain vérifié par vous, et nouvelle publication explicite.
  "POST /api/calendar/verification": (body, brand) => publisher.resolveUncertain(brand, body.id, { publie: body.publie, post_id: body.post_id }),
  "POST /api/calendar/republication": (body, brand) => publisher.prepareRepublication(brand, body.id),
  // F1 (D2) : confirmation, par l'administrateur, d'une publication faite à la
  // main (statut « à publier manuellement » et approbation valide exigés).
  "POST /api/calendar/publication-manuelle": (body, brand) => {
    const { id, post_id } = entrees.publicationManuelle(body);
    return publisher.confirmerPublicationManuelle(brand, id, { post_id });
  },

  // Publicité
  "POST /api/ads/generate": (body, brand) => {
    if (!body.produit?.trim()) throw fail(400, "Décrivez le produit ou l'offre");
    return brain.adsGenerator(body, brand);
  },
  "POST /api/ads/review": (body, brand) => brain.adsReview(brand),

  // Veille et rapport
  "POST /api/veille": (body, brand) => brain.veille(brand),
  // V-18 : génération payante (Claude) et appels aux réseaux → jamais en GET.
  "POST /api/rapport": (body, brand) => buildReport(brand),

  // Divers
  "POST /api/drafts": async (body, brand) => {
    // V-09 : un brouillon d'email est validé AVANT tout enregistrement, que
    // Gmail soit connecté ou non (aucun brouillon local d'une entrée refusée).
    if (body.canal === "email") google.validerBrouillon({ to: body.destinataire, subject: body.objet, body: body.texte, threadId: body.threadId, inReplyTo: body.messageId });
    const draft = brouillons.creer(brand, body); // F1 (D1) : marque de la requête, jamais celle du corps
    // Si Gmail est connecté, le brouillon d'un mail est aussi créé dans Gmail.
    if (body.canal === "email" && sources.googleState().connecte) {
      await google.createDraft({ to: body.destinataire, subject: body.objet, body: body.texte, threadId: body.threadId, inReplyTo: body.messageId });
      return { ...draft, gmail: true };
    }
    return draft;
  },
  // V-20 : révocation chez Google, puis suppression locale même si elle échoue.
  "POST /api/google/disconnect": async () => ({ ok: true, ...(await google.disconnect()) }),
  "POST /api/telegram/briefing": async () => {
    if (!telegram.ready()) throw fail(400, "Telegram n'est pas configuré (TELEGRAM_BOT_TOKEN et TELEGRAM_CHAT_ID)");
    await sendTelegramBriefing();
    return { ok: true };
  },
  // Maintenance des données (V-12) : réinitialisation par périmètre et
  // restauration, toujours après sauvegarde complète, confirmées en deux temps.
  "GET /api/maintenance/sauvegardes": () => maintenance.listerSauvegardes(),
  "POST /api/maintenance/proteger": () => maintenance.reproteger(),
  "POST /api/maintenance/preparer": (body) => maintenance.preparer(body),
  "POST /api/maintenance/executer": (body) => maintenance.executer(body),
  // Ancienne réinitialisation destructrice : supprimée.
  "POST /api/reset": () => {
    throw fail(410, "L'ancienne réinitialisation (effacement sans sauvegarde) n'existe plus. Utilisez Profil → Données et sauvegardes : chaque réinitialisation est précédée d'une sauvegarde complète et peut être annulée par une restauration.");
  },
};

// Espace de validation du client (V-07, Lot 2b-2b) : accessible avec le seul
// lien de la marque (jeton dans l'en-tête X-Validation, lu UNIQUEMENT ici).
const limiteurValidation = liensValidation.creerLimiteurValidation();
const SANS_CACHE = { "cache-control": "no-store" };
const refusLien = (res) => send(res, 401, { erreur: liensValidation.MESSAGE_REFUS }, SANS_CACHE);

// Contenu tel que le client le voit (liste fermée de champs). `version` :
// empreinte V-08 de ce qui est affiché ; la décision porte sur elle.
const vueClient = (x) => ({
  id: x.id, date: x.date, heure: x.heure, plateforme: x.plateforme, format: x.format, sujet: x.sujet, legende: x.legende,
  image_url: x.image_url, statut: x.statut, commentaire_client: x.decision_client || x.approbation?.par === "client" ? x.commentaire_client : undefined,
  version: approbation.empreinte(x),
  // F10 (Lot 2b-2c) : sa demande de modification (et si l'agence a modifié le
  // contenu depuis), ou son dernier avis sur un contenu de nouveau soumis.
  demande: approbation.demandeVueClient(x),
  avis_precedent: approbation.avisPrecedentVueClient(x),
});

async function handleValidation(req, res, url, client) {
  // Anciens liens (/api/validation/<jeton>) : réponse générique, sans rien vérifier.
  if (url.pathname !== "/api/validation") return send(res, 410, { erreur: liensValidation.MESSAGE_REFUS }, SANS_CACHE);
  if (req.method !== "GET" && req.method !== "POST") return send(res, 405, { erreur: "Méthode non autorisée pour cette route" }, { allow: "GET, POST", ...SANS_CACHE });
  const admis = limiteurValidation.entrer(client);
  if (!admis.ok) return send(res, 429, { erreur: "Trop de requêtes. Réessayez dans un instant." }, { "retry-after": String(admis.retryAfterS), ...SANS_CACHE });
  const jeton = req.headers["x-validation"];
  const marque = brands.marqueDuLienValidation(jeton);
  if (!marque) { limiteurValidation.invalide(client); return refusLien(res); }
  if (req.method === "GET") {
    return send(res, 200, { marque: marque.nom, contenus: sources.calendar(marque.id).filter(approbation.visibleParClient).map(vueClient) }, SANS_CACHE);
  }
  const body = await readBody(req);
  // Après la lecture du corps : la décision s'exécute dans la file des accès de
  // la marque (brands.sousLienValidation), la même que le nouveau lien, la
  // révocation et la suppression de la marque. Le lien y est revérifié, puis
  // tout ce qui suit est synchrone jusqu'à l'écriture : la décision est écrite
  // entièrement avant une révocation, ou refusée après elle.
  const resultat = await brands.sousLienValidation(marque.id, jeton, (m) => decisionClient(m, body));
  if (!resultat) return refusLien(res);
  if (resultat.notification) {
    // V-15 : la notification part sans être attendue. Telegram lent ou bloqué ne
    // retarde jamais la réponse au client (la décision est déjà enregistrée).
    void notify(resultat.notification);
  }
  return send(res, resultat.status, resultat.corps, SANS_CACHE);
}

// Contrôles et écriture d'une décision du client. SYNCHRONE (aucune attente) :
// appelée dans la file des accès de la marque, après la revérification du lien.
function decisionClient(marque, body) {
  const refus = (status, erreur) => ({ status, corps: { erreur } });
  // Erreurs de stockage (identifiant en double → 409, fichier verrouillé…) :
  // remontées au gestionnaire d'erreurs commun, rien n'est écrit.
  const item = sources.calendarItem(marque.id, body.id);
  if (!item || item.statut !== "en validation") return refus(400, "Ce contenu n'attend pas de validation");
  if (!["approuver", "modifier"].includes(body.decision)) return refus(400, "Décision inconnue");
  // V-08 : la décision porte sur la version affichée au client ; si le contenu a changé depuis, rien n'est enregistré.
  if (typeof body.version !== "string" || body.version !== approbation.empreinte(item)) {
    return refus(409, "Ce contenu a été modifié depuis son affichage : rechargez la page pour voir la version actuelle avant de décider.");
  }
  // V-07 : une image que le client ne peut pas voir ne peut pas être approuvée.
  if (body.decision === "approuver" && !approbation.imageAffichable(item.image_url)) {
    return refus(409, "Ce contenu ne peut pas être approuvé : son visuel ne peut pas être affiché. Demandez une modification à votre agence.");
  }
  // F2c-2 (D-d) : jamais d'approbation sans date et heure de publication valides.
  if (body.decision === "approuver" && !approbation.programmation(item, fuseauProgrammation(marque.id)).ok) {
    return refus(409, "Ce contenu ne peut pas être approuvé : sa date et son heure de publication ne sont pas définies correctement. Demandez une modification à votre agence.");
  }
  const commentaire = String(body.commentaire || "").slice(0, 2000);
  const decision = body.decision === "approuver" ? "approuver" : "modifier";
  // D2 (Lot 2b-2c) : une demande de modification dit ce qu'il faut modifier.
  if (decision === "modifier" && !commentaire.trim()) return refus(400, "Indiquez ce qu'il faut modifier.");
  const updated = sources.updateCalendarItem(marque.id, item.id, {
    statut: decision === "approuver" ? "approuvé" : "modifs demandées",
    approbation: decision === "approuver" ? approbation.nouvelleApprobation(item, "client") : null,
    // Une décision encore présente (contenu renvoyé sans passer par l'interface) est archivée, jamais perdue.
    ...(item.decision_client ? approbation.archiverDecision(item) : {}),
    decision_client: approbation.nouvelleDecisionClient(item, decision, commentaire),
    commentaire_client: commentaire,
  });
  return {
    status: 200,
    corps: { ok: true, statut: updated.statut },
    notification: `${decision === "approuver" ? "👍" : "✏️"} ${marque.nom} — le client a ${decision === "approuver" ? "approuvé" : "demandé des modifications sur"} « ${item.sujet} »${commentaire ? `\n« ${commentaire} »` : ""}`,
  };
}

// Page de l'espace de validation (le jeton est dans le fragment, jamais reçu ici).
// CSP propre à cette page (l'interface administrateur garde la sienne) : aucun
// script ni style en ligne, scripts et styles de même origine seulement,
// requêtes vers Jurgenita seulement (un script injecté ne pourrait envoyer le
// jeton nulle part ailleurs), visuels en https seulement.
const CSP_VALIDATION = [
  "default-src 'none'", "script-src 'self'", "style-src 'self'", "img-src https:", "connect-src 'self'",
  "base-uri 'none'", "form-action 'none'", "frame-ancestors 'none'",
].join("; ");
function pageValidation(res) {
  res.writeHead(200, { "content-type": "text/html; charset=utf-8", "content-security-policy": CSP_VALIDATION, ...SANS_CACHE });
  fs.createReadStream(path.join(PUBLIC_DIR, "validation.html")).pipe(res);
}
// Anciens liens (/validation/<jeton>) : page générique, sans rien vérifier.
function ancienLienValidation(res) {
  res.writeHead(410, { "content-type": "text/html; charset=utf-8", ...SANS_CACHE });
  res.end(`<!doctype html><meta charset="utf-8"><meta name="robots" content="noindex"><title>Jurgenita</title><body style="background:#05080f;color:#e6f1ff;font:16px system-ui;display:grid;place-items:center;height:100vh;margin:0"><div style="text-align:center"><p>${liensValidation.MESSAGE_REFUS}.</p><p>Demandez un nouveau lien à votre agence.</p></div>`);
}

// Connexion Google (OAuth) : /auth/google redirige vers Google, qui revient sur le callback.
// V-20 (Lot 2b-2a) : chaque connexion est liée à la session administrateur qui
// l'a lancée (empreinte), à un nonce remis dans un cookie temporaire
// (empreinte) et à l'adresse de retour du point d'écoute utilisé.
const oauthStates = createStateStore({ sessionValide: (empreinte) => sessions.valideParEmpreinte(empreinte) });

// Adresse de retour du point d'écoute, tirée de la configuration seulement
// (jamais de Host ni de X-Forwarded-Host) : local → 127.0.0.1 et le port
// d'écoute réel ; reverse proxy → JURGENITA_URL_PUBLIQUE (à déclarer dans la
// console Google, CONNEXIONS.md section 2).
function adresseRetourGoogle(ecoute) {
  if (ecoute === reseau.PROXY) return `${confReseau.urlPublique}${CHEMIN_RETOUR_OAUTH}`;
  return `http://127.0.0.1:${server.address()?.port ?? PORT}${CHEMIN_RETOUR_OAUTH}`;
}

function pageRetourGoogle(res, message, https) {
  res.writeHead(200, {
    "content-type": "text/html; charset=utf-8",
    "cache-control": "no-store",
    // Données temporaires de la connexion : supprimées dans tous les cas.
    "set-cookie": cookieOauthEffacement({ https }),
  });
  res.end(`<!doctype html><meta charset="utf-8"><title>Jurgenita</title><body style="background:#05080f;color:#e6f1ff;font:16px system-ui;display:grid;place-items:center;height:100vh;margin:0"><div style="text-align:center"><p>${message.replace(/[<>&]/g, "")}</p><p><a style="color:#4fd8ff" href="/">Retour à Jurgenita</a></p></div>`);
}

async function handleAuth(req, res, url, session, ecoute) {
  if (url.pathname === "/auth/google") {
    if (!google.configured()) {
      res.writeHead(400, { "content-type": "text/plain; charset=utf-8" }).end("Ajoutez GOOGLE_CLIENT_ID et GOOGLE_CLIENT_SECRET dans .env (voir CONNEXIONS.md).");
      return;
    }
    // Route administrateur (routes-acces.js) : la session est déjà vérifiée ;
    // revérifiée ici, car la connexion lui est liée.
    if (!sessions.valider(session.id)) return refuserSansSession(req, res, url);
    // V-20 : PKCE ; le verifier reste ici, avec le state (jamais dans le navigateur).
    const pkce = google.nouveauPkce();
    const redirectUri = adresseRetourGoogle(ecoute);
    const { state, nonce } = oauthStates.ouvrir({ verifier: pkce.verifier, session: auth.empreinteSession(session.id), redirectUri });
    res.writeHead(302, {
      location: google.authUrl(redirectUri, state, pkce.challenge),
      "set-cookie": cookieOauth(nonce, { https: session.https }),
      "cache-control": "no-store",
    }).end();
    return;
  }
  if (url.pathname !== CHEMIN_RETOUR_OAUTH) return send(res, 404, { erreur: "Route inconnue" });

  // Retour de Google : toutes les vérifications AVANT le moindre appel à Google
  // et avant toute modification ou révocation de jeton. Refus → message fixe.
  const verification = oauthStates.consommer(url.searchParams.get("state"), {
    nonce: auth.lireCookie(req.headers.cookie, nomCookieOauth({ https: session.https })),
    redirectUri: adresseRetourGoogle(ecoute),
  });
  if (!verification.ok) {
    console.warn(`[google] retour de connexion refusé : ${verification.motif}.`);
    return pageRetourGoogle(res, "Lien de connexion expiré ou invalide. Recommencez depuis Jurgenita.", session.https);
  }
  // V-20 : messages fixes ; rien de ce qui arrive dans l'adresse (error,
  // error_description…) ni du texte des erreurs de Google n'est affiché.
  const code = url.searchParams.get("code");
  let message = "Votre compte Google est connecté. Vous pouvez fermer cet onglet.";
  if (!code) message = url.searchParams.get("error") === "access_denied" ? "Connexion annulée : l'accès n'a pas été autorisé." : "Connexion Google interrompue. Recommencez depuis Jurgenita.";
  else {
    try { await google.handleCallback(code, verification.redirectUri, verification.verifier); }
    catch (err) {
      console.error(`[google] connexion échouée : ${safeForLog(err)}`); // journal masqué (V-17)
      message = err.delaiDepasse ? "Google n'a pas répondu à temps. Réessayez dans un instant."
        : err.oauthErreur === "invalid_grant" ? "Google a refusé le code de connexion (expiré ou déjà utilisé). Recommencez depuis Jurgenita."
          : "Échec de la connexion Google. Le détail est dans le journal de Jurgenita.";
    }
  }
  pageRetourGoogle(res, message, session.https);
}

function serveFile(res, file) {
  if (!file.startsWith(PUBLIC_DIR) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) {
    res.writeHead(404).end("Introuvable");
    return;
  }
  res.writeHead(200, { "content-type": MIME[path.extname(file)] || "application/octet-stream" });
  fs.createReadStream(file).pipe(res);
}

function brandOf(req, url) {
  const id = url.searchParams.get("marque") || req.headers["x-marque"] || brands.defaultId();
  return brands.get(String(id)).id;
}

// ---------------------------------------------------------------------------
// Authentification de l'administrateur (Lot 2b-1, V-01/V-16)
// ---------------------------------------------------------------------------
const suiviGeneration = auth.creerSuiviGeneration();
const sessions = auth.creerSessions({ generationCourante: suiviGeneration });
const limiteur = auth.creerLimiteur();

// Cookie de la requête : nom __Host- (Secure) uniquement pour une requête
// arrivée en HTTPS par le reverse proxy déclaré.
function sessionDe(req, admission) {
  return { https: admission.https, client: admission.client, id: auth.lireCookie(req.headers.cookie, admission.https ? auth.NOM_COOKIE_HTTPS : auth.NOM_COOKIE) };
}

// Échecs de connexion dans le journal : au plus 10 lignes par minute, le reste
// est compté (une attaque ne remplit pas le disque). Jamais le secret proposé.
let journalEchecs = { debut: 0, lignes: 0, masques: 0 };
function journaliserEchec(client) {
  const t = Date.now();
  if (t - journalEchecs.debut >= 60_000) {
    if (journalEchecs.masques) console.warn(`[connexion] ${journalEchecs.masques} autre(s) échec(s) non détaillé(s) dans la minute précédente`);
    journalEchecs = { debut: t, lignes: 0, masques: 0 };
  }
  if (journalEchecs.lignes < 10) { journalEchecs.lignes++; console.warn(`[connexion] échec (client ${client})`); } else journalEchecs.masques++;
}

const REFUS_AUTH = "Connexion requise.";
const REFUS_SECRET = "Secret incorrect.";

async function connexion(req, res, session) {
  const client = session.client;
  const trop = (r) => send(res, 429, { erreur: "Trop de tentatives de connexion. Réessayez plus tard." }, { "retry-after": String(r.retryAfter) });
  // Limitation AVANT toute lecture ou vérification du secret.
  const controle = limiteur.verifier(client);
  if (!controle.ok) return trop(controle);
  const body = await readBody(req, 4096);
  const cles = Object.keys(body);
  if (cles.length !== 1 || cles[0] !== "secret" || typeof body.secret !== "string" || !body.secret.trim() || body.secret.length > 256) {
    return send(res, 400, { erreur: "Requête de connexion invalide." });
  }
  // Place pour la vérification (scrypt : 32 Mo par calcul), prise une fois le corps reçu :
  // un envoi volontairement lent ne bloque pas les autres connexions.
  const entree = limiteur.entrer(client);
  if (!entree.ok) return trop(entree);
  try {
    let admin = null;
    try { admin = auth.lireAdmin(); } catch (err) { console.error(`[connexion] ${safeForLog(err)}`); }
    if (!admin) console.error("[connexion] secret administrateur absent ou invalide : connexion impossible. Récupération : node scripts/admin.mjs nouveau-secret");
    if (!admin) return send(res, 503, { erreur: "Connexion momentanément impossible. Le détail est dans le journal de Jurgenita." });
    if (!(await auth.verifierSecret(body.secret, admin))) {
      limiteur.echec(client);
      journaliserEchec(client);
      return send(res, 401, { erreur: REFUS_SECRET });
    }
    limiteur.succes(client);
    // Fixation de session : toujours un identifiant neuf ; l'ancien (s'il y en a un) est invalidé.
    if (session.id) sessions.supprimer(session.id);
    const id = sessions.creer();
    if (!id) return send(res, 503, { erreur: "Connexion momentanément impossible. Le détail est dans le journal de Jurgenita." });
    // D1 : le fichier du premier accès a servi : il est supprimé.
    if (auth.supprimerPremierAcces()) console.log("  ✓ Premier accès terminé : le fichier du secret initial a été supprimé.");
    return send(res, 200, { authentifie: true }, { "set-cookie": auth.cookieSession(id, { https: session.https }), "cache-control": "no-store" });
  } finally {
    entree.liberer();
  }
}

function deconnexion(res, session) {
  if (session.id) {
    // V-20 : les connexions Google lancées par cette session ne peuvent plus aboutir.
    if (typeof session.id === "string") oauthStates.supprimerSession(auth.empreinteSession(session.id));
    sessions.supprimer(session.id);
  }
  return send(res, 200, { ok: true }, { "set-cookie": [auth.cookieEffacement({ https: session.https }), cookieOauthEffacement({ https: session.https })], "cache-control": "no-store" });
}

// Accès refusé faute de session : JSON pour l'API, page de connexion pour une navigation.
function refuserSansSession(req, res, url) {
  if (!url.pathname.startsWith("/api/") && (req.method === "GET" || req.method === "HEAD")) {
    res.writeHead(302, { location: "/connexion.html", "cache-control": "no-store" }).end();
    return;
  }
  return send(res, 401, { erreur: REFUS_AUTH });
}

// Noms de site acceptés par point d'écoute : noms locaux (port réel) pour le
// point d'écoute local ; nom public (et noms non locaux déclarés) pour celui
// du reverse proxy. Fixés au démarrage.
const nomsAutorises = { [reseau.LOCAL]: new Set(), [reseau.PROXY]: reseau.nomsProxy(confReseau) };

// Même traitement pour les deux points d'écoute ; seule l'admission (étape 2)
// et la liste des noms (étape 3) dépendent du point d'écoute.
const traiter = (ecoute) => async (req, res) => {
  // 1. En-têtes de sécurité.
  for (const [name, value] of Object.entries(security.SECURITY_HEADERS)) res.setHeader(name, value);
  // 2. Provenance réseau : point d'écoute local (cette machine, noms locaux,
  //    aucun en-tête de proxy) ou point d'écoute du reverse proxy déclaré (en
  //    HTTPS, seul à pouvoir transmettre X-Forwarded-*). Tout le reste est refusé.
  const admission = reseau.admettre(req, confReseau, ecoute);
  if (!admission.ok) return send(res, 403, { erreur: admission.erreur });
  // 3. Nom de site, provenance (CSRF), format des actions.
  const refused = security.check(req, nomsAutorises[ecoute]);
  if (refused) return send(res, refused.status, { erreur: refused.erreur });

  const url = new URL(req.url, "http://x");
  try {
    // 4. Classement de la route (administrateur par défaut).
    const classe = acces.classer(req.method, url.pathname);
    // 5-6. Limitation (dans connexion) puis authentification.
    const session = sessionDe(req, admission);
    const estAdmin = sessions.valider(session.id);
    const route = `${req.method} ${url.pathname}`;
    // Connexion, déconnexion, état de session : sans effet sur les données, permis
    // pendant une maintenance ou une indisponibilité.
    if (route === "POST /api/connexion") return await connexion(req, res, session);
    if (route === "POST /api/deconnexion") return deconnexion(res, session);
    if (route === "GET /api/session") return send(res, 200, { authentifie: estAdmin }, { "cache-control": "no-store" });
    if (classe === acces.ADMIN && !estAdmin) return refuserSansSession(req, res, url);

    // 7. Gardes V-12.
    // Données indisponibles (reprise impossible, état incohérent) → seul l'état est
    // servi, jamais de données d'origine à la place. Le motif (chemins, détails)
    // n'est donné qu'à l'administrateur.
    if (store.indisponibilite() && (url.pathname.startsWith("/api/") || url.pathname.startsWith("/auth/"))) {
      if (route === "GET /api/status") return send(res, 200, estAdmin ? { mode: LIVE ? "live" : "demo", indisponible: store.indisponibilite() } : { disponible: false });
      // V-20 : un retour de Google refusé ici efface aussi le cookie temporaire de connexion.
      const effacement = url.pathname === CHEMIN_RETOUR_OAUTH ? { "set-cookie": cookieOauthEffacement({ https: session.https }) } : {};
      return send(res, 503, { erreur: estAdmin ? `Données indisponibles : ${store.indisponibilite()}` : "Service momentanément indisponible." }, { "retry-after": "60", ...effacement });
    }
    // Pendant une maintenance, toute demande qui modifie est refusée AVANT le
    // moindre effet (suppression de marque, accès, appels externes…).
    if (store.enMaintenance() && req.method !== "GET" && !url.pathname.startsWith("/api/maintenance/")) {
      return send(res, 409, { erreur: "Maintenance des données en cours (sauvegarde, réinitialisation ou restauration) : rien n'a été modifié. Réessayez dans un instant." });
    }
    // D4 : état public minimal (disponibilité seule) sans session.
    if (route === "GET /api/status" && !estAdmin) return send(res, 200, { disponible: true });

    // 8-9. Corps de la requête, puis traitement.
    if (url.pathname.startsWith("/auth/google")) return await handleAuth(req, res, url, session, ecoute);
    if (url.pathname === "/api/validation" || url.pathname.startsWith("/api/validation/")) return await handleValidation(req, res, url, session.client);
    if (url.pathname === "/validation" || url.pathname === "/validation.html") return pageValidation(res);
    if (url.pathname.startsWith("/validation/")) return ancienLienValidation(res);
    if (!url.pathname.startsWith("/api/")) {
      return serveFile(res, path.normalize(path.join(PUBLIC_DIR, url.pathname === "/" ? "index.html" : url.pathname)));
    }

    const brand = brandOf(req, url);
    const dataMatch = req.method === "GET" && url.pathname.match(/^\/api\/data\/(\w+)$/);
    if (dataMatch) {
      const name = dataMatch[1];
      if (GLOBAL_DATA[name]) return send(res, 200, await GLOBAL_DATA[name]());
      if (BRAND_DATA[name]) return send(res, 200, await BRAND_DATA[name](brand));
      if (name === "brands") return send(res, 200, brands.list());
      throw fail(404, "Données inconnues");
    }
    const handler = routes[route];
    if (!handler) {
      // Chemin connu, mauvaise méthode (ex. GET /api/rapport) → 405, sans rien exécuter.
      const permises = Object.keys(routes).filter((k) => k.endsWith(` ${url.pathname}`)).map((k) => k.split(" ")[0]);
      if (permises.length) return send(res, 405, { erreur: "Méthode non autorisée pour cette route" }, { allow: permises.join(", ") });
      return send(res, 404, { erreur: "Route inconnue" });
    }
    const body = req.method === "GET" ? {} : await readBody(req, BODY_LIMITS[url.pathname]);
    send(res, 200, await handler(body, brand));
  } catch (err) {
    const pub = publicError(err);
    // V-17 : le jeton d'un lien de validation n'apparaît jamais dans le journal.
    if (pub.log) console.error(`[${req.method} ${redaction.cheminPourJournal(url.pathname)}]${pub.ref ? ` réf. ${pub.ref}` : ""} ${safeForLog(err)}`);
    if (!res.headersSent) send(res, pub.status, { erreur: pub.erreur }, pub.retryAfter ? { "retry-after": String(pub.retryAfter) } : {});
  }
};

const server = http.createServer(traiter(reseau.LOCAL));
const serveurProxy = confReseau.proxyPort === null ? null : http.createServer(traiter(reseau.PROXY));

// Protection du dossier des secrets (2b.4) : vérifiée, et corrigée par
// resserrement si c'est sûr, AVANT d'accepter la moindre requête. Ne bloque
// jamais le démarrage : une situation dangereuse ou incertaine donne un
// avertissement persistant (journal, Profil → Connexions).
await secretDir.ensureSecretsDir();

// Lot 2b-1 (D1) : secret administrateur. Le serveur ne crée JAMAIS
// d'administrateur (première installation : node scripts/admin.mjs initialiser).
// admin.json absent, marqueur d'installation (hors de data/) absent, illisible,
// corrompu ou d'une autre installation → démarrage refusé, rien n'est créé ni
// remplacé. Installation antérieure au marqueur → marqueur établi d'abord.
let premierAcces = null;
try {
  const init = await auth.initialiserAdmin();
  premierAcces = init.premierAcces;
  for (const a of init.avertissements) console.warn(`  ⚠ ${a}`);
} catch (err) {
  const detail = err instanceof auth.ConfigurationAdminError ? err.message : `${safeForLog(err)}. Récupération : node scripts/admin.mjs nouveau-secret.`;
  fs.writeSync(2, `\n  ✗ Authentification administrateur : ${detail}\n    Jurgenita arrêtée.\n\n`);
  process.exit(1);
}

// V-12 : une sauvegarde, réinitialisation ou restauration interrompue par un
// arrêt est terminée ou annulée (sans rien supprimer) AVANT toute requête ;
// le registre des publications est amorcé (publications antérieures). Si la
// reprise échoue ou si l'état est incohérent, les données restent
// INDISPONIBLES (503) : jamais de démarrage normal sur un dossier partiel.
{
  const etat = await maintenance.demarrer();
  for (const m of etat.messages) console.warn(`  ⚠ Maintenance des données : ${m}.`);
  if (!etat.ok) {
    store.rendreIndisponible(`${etat.problemes.join(" ; ")}. Rien n'a été supprimé : vérifiez le dossier des sauvegardes (${maintenance.dossierSauvegardes()}), puis redémarrez Jurgenita.`);
    for (const m of etat.problemes) console.error(`  ✗ Maintenance des données : ${m}. Données indisponibles.`);
  }
}

// V-04 : publications interrompues par un arrêt (« publication en cours » au
// démarrage) → « à vérifier », jamais republiées automatiquement.
for (const r of store.indisponibilite() ? [] : publisher.recupererPublicationsInterrompues()) {
  console.warn(`  ⚠ ${r.nom} — publication interrompue sur ${r.plateforme} (« ${r.sujet} ») : vérifiez si elle est en ligne avant toute nouvelle tentative (Calendrier).`);
}

// F2c-2 (D-c) : rapport des contenus approuvés touchés par le nouveau calcul de
// programmation, produit ICI, avant l'ouverture des points d'écoute et avant la
// création du programmateur (plus bas) : aucun contenu ne part avant ce rapport.
// Lecture seule : aucun statut ni fichier n'est modifié.
if (store.indisponibilite()) {
  console.warn("  ⚠ Programmation (F2c-2) : rapport non produit (données indisponibles ; le programmateur est suspendu).");
} else {
  try {
    const fuseauProcessus = new Intl.DateTimeFormat().resolvedOptions().timeZone || "inconnu";
    const r = approbation.rapportProgrammation(approbation.donneesRapport((n, b) => store.read(n, b)), new Date(), fuseauProcessus, (profil) => fuseauMarque(profil.fuseau));
    (r.lignes.length ? console.warn : console.log)(`  ${r.lignes.length ? "⚠ " : ""}${r.entete}`);
    for (const l of r.lignes) console.warn(`    ${l}`);
  } catch (err) {
    console.warn(`  ⚠ Programmation (F2c-2) : rapport impossible (${safeForLog(err)}).`);
  }
}

// Connexion non autorisée sur un point d'écoute : coupée dès son ouverture,
// avant toute lecture (local : cette machine seulement ; proxy : adresses
// déclarées seulement).
server.on("connection", (socket) => {
  if (!reseau.connexionAdmise(socket.remoteAddress, confReseau, reseau.LOCAL)) socket.destroy();
});
serveurProxy?.on("connection", (socket) => {
  if (!reseau.connexionAdmise(socket.remoteAddress, confReseau, reseau.PROXY)) socket.destroy();
});

// Point d'écoute du reverse proxy ouvert AVANT le point d'écoute local : son
// adresse réelle est affichée avec les autres informations de démarrage.
if (serveurProxy) {
  serveurProxy.on("error", (err) => {
    fs.writeSync(2, `\n  ✗ Point d'écoute du reverse proxy (${confReseau.proxyHote}:${confReseau.proxyPort}) : ${safeForLog(err)} (Jurgenita arrêtée).\n\n`);
    process.exit(1);
  });
  await new Promise((resolve) => serveurProxy.listen(confReseau.proxyPort, confReseau.proxyHote, resolve));
}
const hoteUrl = (h) => (net.isIP(h) === 6 ? `[${h}]` : h);

server.listen(PORT, HOST, () => {
  for (const nom of security.allowedHosts(server.address().port, "")) nomsAutorises[reseau.LOCAL].add(nom);
  if (serveurProxy) {
    console.log(`\n    Adresse publique : ${confReseau.urlPublique} (reverse proxy de confiance : ${[...confReseau.proxys].join(", ")})`);
    console.log(`    Point d'écoute du reverse proxy : ${hoteUrl(confReseau.proxyHote)}:${serveurProxy.address().port} (réservé au reverse proxy)`);
  }
  if (premierAcces) {
    console.log(`\n  🔑 Premier accès : le secret administrateur est dans ${secretDir.afficher(premierAcces)} (lisible par vous seul).`);
    console.log("     Il sera supprimé après la première connexion réussie.");
  }
  if (store.indisponibilite()) {
    console.log(`\n  ◉ JURGENITA — http://${HOST}:${server.address().port}`);
    console.error(`  ✗ DONNÉES INDISPONIBLES : ${store.indisponibilite()}\n`);
    return;
  }
  const c = sources.connections(brands.defaultId());
  console.log(`\n  ◉ JURGENITA en ligne — http://${HOST}:${server.address().port}`);
  console.log(LIVE ? `    Cerveau : ${brain.MODEL}` : "    Cerveau : mode démo (ajoutez ANTHROPIC_API_KEY dans .env)");
  console.log(`    Marques : ${brands.list().map((b) => b.nom).join(", ")}`);
  console.log(`    Gmail : ${c.gmail.connecte ? "connecté" : c.gmail.reconnexion ? "à reconnecter (jeton Google illisible, voir Profil → Connexions)" : c.gmail.configure ? "à connecter depuis le Profil" : "non configuré"}`);
  console.log(`    Telegram : ${telegram.ready() ? "prêt" : telegram.configured() ? "envoyez un message au bot pour obtenir TELEGRAM_CHAT_ID" : "non configuré"}\n`);
  // V-21 : configuration qui ne permet d'identifier aucun utilisateur → commandes refusées (notifications maintenues).
  if (telegram.ready() && !telegram.autorisation().ok) {
    console.warn(`  ⚠ Telegram : ${telegram.autorisation().motif}. Aucune commande Telegram ne sera acceptée ; les notifications continuent. Indiquez votre identifiant dans TELEGRAM_USER_ID.\n`);
  }
  const health = brands.secretsHealth();
  if (health.illisibles.length) {
    console.warn(`  ⚠ Accès illisibles pour : ${health.illisibles.join(", ")}. Ils ne seront pas écrasés (voir Profil → Connexions).\n`);
  }
  if (health.fichiers_temporaires) {
    console.warn(`  ⚠ ${health.fichiers_temporaires} fichier(s) temporaire(s) d'une écriture interrompue dans data/secrets/brands/ : ignorés, vos accès ne sont pas touchés.\n`);
  }
  const protection = secretDir.dernierRapport();
  for (const ligne of secretDir.lignesJournal(protection)) (protection?.niveau === "sur" ? console.log : console.warn)(ligne);
  if (protection) console.log("");

});

// Publication programmée : vérifie chaque minute les contenus approuvés.
// Un passage ne démarre pas tant que le précédent n'est pas terminé (V-04 ; le
// verrou de publishNow protège de toute façon chaque contenu). V-15/N-01 : les
// appels externes ont un délai maximal, et un passage anormalement long n'est
// plus attendu au-delà de JURGENITA_DELAI_PASSAGE_MS (voir programmateur.js).
const programmateur = creerProgrammateur({ passage: () => publisher.tick(notify), delaiMaxMs: delai("passage") });
if (!process.env.JURGENITA_NO_SCHEDULER) {
  setInterval(() => {
    if (store.indisponibilite()) return;
    programmateur.declencher();
  }, 60_000);
}

if (telegram.configured()) {
  // V-17/N-03 : maintenance ou données indisponibles → message contrôlé ;
  // jamais d'erreur interne brute sur Telegram (voir telegram-commandes.js).
  telegram.listen(creerReponseTelegram({
    store,
    briefing: sendTelegramBriefing,
    chat: async (text) => (await brain.chat({ conversationId: "telegram", message: text }, brands.defaultId())).texte,
  }));

  // Briefing automatique à l'heure de réveil (heure de Paris).
  setInterval(async () => {
    if (!telegram.ready() || store.enMaintenance() || store.indisponibilite()) return; // V-12
    const now = new Date();
    const hm = now.toLocaleTimeString("fr-FR", { hour: "2-digit", minute: "2-digit", timeZone: "Europe/Paris" });
    if (hm !== store.read("profile", brands.defaultId()).heure_reveil || lastTelegramBriefing === now.toDateString()) return;
    try { await sendTelegramBriefing(); }
    catch (err) { console.error("[telegram] briefing automatique :", err.message); }
  }, 30_000);
}
