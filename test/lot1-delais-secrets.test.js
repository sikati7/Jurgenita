// Lot 1 : disponibilité (V-15/N-01) et protection des informations sensibles
// (V-17/N-03), résidu V-11 (jeton Google) et nettoyage N-04.
// Services externes simulés (faux fetch), données fictives, dossiers
// temporaires : aucune requête ne sort vers Internet.
import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { ouvrirSession, lancerServeur } from "./aide-session.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { nouvelleApprobation } from "../src/approbation.js";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "jurgenita-lot1-"));
const secretsDir = path.join(tmp, "secrets");
const JETON_META = "EAAFICTIFLOT1JETONXXXXXXXXXXXXXXXXXXXX";
const JETON_BOT = "123456789:FAUXJETONTELEGRAMLOT1xxxxxxxxxxxxxxxxxx";
const CHAT_ID = "4242";
Object.assign(process.env, {
  JURGENITA_RUNTIME_DIR: path.join(tmp, "runtime"),
  JURGENITA_SECRETS_DIR: secretsDir,
  JURGENITA_SECRETS_BACKUP_DIR: path.join(tmp, "sauvegardes"),
  JURGENITA_ENV_MARQUE: "resto-afrik",
  META_ACCESS_TOKEN: JETON_META, META_IG_USER_ID: "ig-fictif", META_PAGE_ID: "page-fictive",
  GOOGLE_CLIENT_ID: "faux-client-lot1.apps.googleusercontent.com", GOOGLE_CLIENT_SECRET: "faux-secret-lot1",
  TELEGRAM_BOT_TOKEN: JETON_BOT, TELEGRAM_CHAT_ID: CHAT_ID,
  TIKTOK_ACCESS_TOKEN: "", LINKEDIN_ACCESS_TOKEN: "", GOOGLE_BUSINESS_LOCATION: "",
  // Délais courts pour les tests.
  JURGENITA_DELAI_LECTURE_MS: "150", JURGENITA_DELAI_ENVOI_MS: "150",
  JURGENITA_DELAI_OAUTH_MS: "150", JURGENITA_DELAI_TELEGRAM_MS: "150",
});
const BRAND = "resto-afrik";

// ---------- Faux services externes ----------
// Pour chaque service, `mode` : "ok" | "bloque" (aucune réponse, jamais) |
// "refus" (refus clair qui recopie un jeton). Chaque appel est noté.
const jamais = () => new Promise(() => {});
const faux = { meta: "ok", telegram: "ok", oauth: "ok", appels: [], telegramTextes: [], updates: [] };
const realFetch = globalThis.fetch;
const reponse = (status, data) => new Response(JSON.stringify(data), { status });
let n = 0;
globalThis.fetch = async (url, options = {}) => {
  const u = new URL(String(url));
  faux.appels.push({ hote: u.hostname, chemin: u.pathname, signal: options.signal });
  if (u.hostname === "graph.facebook.com") {
    if (faux.meta === "bloque") return jamais();
    if (faux.meta === "refus") return reponse(400, { error: { message: `Jeton ${JETON_META} refusé (simulé)` } });
    if (u.pathname.endsWith("/feed")) return reponse(200, { id: `fb_post_${++n}` });
    return reponse(404, { error: { message: "inconnu" } });
  }
  if (u.hostname === "api.telegram.org") {
    const methode = u.pathname.split("/").pop();
    if (methode === "getUpdates") {
      const lot = faux.updates.shift();
      if (typeof lot === "function") return reponse(200, { ok: true, result: lot() });
      return reponse(200, { ok: true, result: lot || [] });
    }
    if (methode === "sendMessage") {
      if (faux.telegram === "bloque") return jamais();
      faux.telegramTextes.push(JSON.parse(options.body).text);
    }
    return reponse(200, { ok: true, result: true });
  }
  if (u.hostname === "oauth2.googleapis.com") {
    if (faux.oauth === "bloque") return jamais();
    return reponse(200, { access_token: "faux-acces-lot1", refresh_token: "faux-rafraichissement-lot1", expires_in: 3600, scope: "https://www.googleapis.com/auth/gmail.readonly" });
  }
  throw new Error(`appel réseau inattendu : ${u.hostname}`);
};

let store, sources, publisher, brands, redaction, telegram, google, fetchDelai, programmateur, commandes;
before(async () => {
  store = await import("../src/store.js");
  sources = await import("../src/sources.js");
  publisher = await import("../src/publisher.js");
  brands = await import("../src/brands.js");
  redaction = await import("../src/redact.js");
  telegram = await import("../src/connectors/telegram.js");
  google = await import("../src/connectors/google.js");
  fetchDelai = await import("../src/fetch-delai.js");
  programmateur = await import("../src/programmateur.js");
  commandes = await import("../src/telegram-commandes.js");
  redaction.addSecretSource(() => brands.secretsForRedaction());
});
after(() => {
  globalThis.fetch = realFetch;
  fs.rmSync(tmp, { recursive: true, force: true });
});
beforeEach(() => {
  Object.assign(faux, { meta: "ok", telegram: "ok", oauth: "ok", appels: [], telegramTextes: [], updates: [] });
});

const HIER = "2026-01-01";
const MAINTENANT = new Date("2026-06-01T12:00:00Z");
const contenu = (id) => {
  const x = { id, date: HIER, heure: "10:00", plateforme: "Facebook", format: "Post", sujet: `Sujet ${id}`, legende: `Légende ${id}`, image_url: "", statut: "approuvé" };
  return { ...x, approbation: nouvelleApprobation(x, "agence") };
};
const etat = (id) => sources.calendar(BRAND).find((x) => x.id === id);
const publications = () => faux.appels.filter((a) => a.hote === "graph.facebook.com" && /\/feed$/.test(a.chemin));
const chrono = async (fn) => { const t = Date.now(); let r, e; try { r = await fn(); } catch (err) { e = err; } return { ms: Date.now() - t, r, e }; };

// ---------- fetchAvecDelai ----------

test("V-15 : appel externe qui ne répond jamais → abandonné au délai, sans recopier l'adresse", async () => {
  faux.meta = "bloque";
  const { ms, e } = await chrono(() => fetchDelai.fetchAvecDelai(`https://graph.facebook.com/v23.0/x?access_token=${JETON_META}`, {}, { delaiMs: 100, service: "Meta" }));
  assert.ok(e, "l'appel doit échouer");
  assert.equal(e.delaiDepasse, true);
  assert.equal(e.name, "TimeoutError");
  assert.ok(ms < 2000, `abandon rapide (${ms} ms)`);
  assert.ok(!e.message.includes(JETON_META) && !e.message.includes("graph.facebook.com"), e.message);
});

test("V-15 : le délai couvre aussi la lecture de la réponse, et l'appel est réellement interrompu", async () => {
  let signalRecu;
  const precedent = globalThis.fetch;
  globalThis.fetch = async (url, options) => {
    signalRecu = options.signal;
    return { ok: true, status: 200, json: jamais };
  };
  try {
    const { e } = await chrono(() => fetchDelai.fetchAvecDelai("https://exemple.invalid/", {}, { delaiMs: 80, service: "Test" }));
    assert.equal(e?.delaiDepasse, true, "lecture bloquée → délai dépassé");
    assert.equal(signalRecu.aborted, true, "la requête est annulée (AbortController)");
  } finally {
    globalThis.fetch = precedent;
  }
});

test("V-15 : réponse illisible reçue à temps → erreur de lecture (pas un délai dépassé)", async () => {
  const precedent = globalThis.fetch;
  globalThis.fetch = async () => new Response("pas du json", { status: 200 });
  try {
    const res = await fetchDelai.fetchAvecDelai("https://exemple.invalid/", {}, { delaiMs: 1000 });
    assert.equal(res.ok, true);
    await assert.rejects(res.json(), SyntaxError);
  } finally {
    globalThis.fetch = precedent;
  }
});

test("V-15 : délais configurables, valeur invalide → délai par défaut", () => {
  assert.equal(fetchDelai.delai("lecture", {}), 30_000);
  assert.equal(fetchDelai.delai("envoi", {}), 120_000);
  assert.equal(fetchDelai.delai("envoi", { JURGENITA_DELAI_ENVOI_MS: "45000" }), 45_000);
  for (const mauvais of ["abc", "-5", "0", "1.5", "99999999999"]) assert.equal(fetchDelai.delai("telegram", { JURGENITA_DELAI_TELEGRAM_MS: mauvais }), 15_000, mauvais);
  assert.throws(() => fetchDelai.delai("inconnu"), /Délai inconnu/);
});

// ---------- Publication : délai dépassé et programmateur ----------

test("V-15/V-04 : délai Meta pendant une publication → « à vérifier », aucune republication, passage suivant possible", async () => {
  store.write("calendar", [contenu("lent")], BRAND);
  faux.meta = "bloque";
  const messages = [];
  const { ms, e } = await chrono(() => publisher.tick(async (m) => messages.push(m), MAINTENANT));
  assert.equal(e, undefined, "le passage se termine sans erreur");
  assert.ok(ms < 5000, `le passage se termine malgré Meta bloqué (${ms} ms)`);
  const x = etat("lent");
  assert.equal(x.statut, "à vérifier");
  assert.match(x.erreur, /incertain/i);
  assert.ok(!x.erreur.includes(JETON_META));
  assert.equal(publications().length, 1);
  assert.ok(messages.some((m) => /incertain/.test(m)));

  // Passage suivant : Meta répond de nouveau ; le contenu incertain ne repart pas,
  // un autre contenu approuvé est publié normalement.
  faux.meta = "ok";
  const liste = sources.calendar(BRAND);
  liste.push(contenu("suivant"));
  store.write("calendar", liste, BRAND);
  const fait = await publisher.tick(async () => {}, MAINTENANT);
  assert.deepEqual(fait.map((f) => [f.id, f.statut]), [["suivant", "publié"]]);
  assert.equal(etat("lent").statut, "à vérifier", "jamais republié automatiquement");
  assert.equal(publications().length, 2, "une seule publication de plus (le contenu « suivant »)");
  // La publication manuelle du contenu incertain reste refusée.
  await assert.rejects(publisher.publishNow(BRAND, "lent"), (err) => err.status === 400 || err.status === 409);
});

test("N-01 : le programmateur n'attend pas indéfiniment un passage bloqué", async () => {
  let t = 0;
  const journal = [];
  let lances = 0;
  const p = programmateur.creerProgrammateur({
    delaiMaxMs: 1000, maintenant: () => t, journal: { error: (m) => journal.push(m) },
    passage: () => (++lances === 1 ? jamais() : Promise.resolve()),
  });
  p.declencher(); // bloqué pour toujours
  assert.equal(p.occupe, true);
  assert.equal(await p.declencher(), false, "pas de second passage tant que le premier est récent");
  t = 500;
  assert.equal(await p.declencher(), false);
  t = 1500;
  assert.equal(await p.declencher(), true, "passage bloqué au-delà du délai → un nouveau passage démarre");
  assert.equal(lances, 2);
  assert.match(journal.join("\n"), /n'est plus attendu/);
  assert.equal(p.occupe, false, "le programmateur est libéré après le nouveau passage");
});

test("N-01 : un passage en erreur libère le programmateur, sans erreur brute non masquée", async () => {
  const journal = [];
  const p = programmateur.creerProgrammateur({ delaiMaxMs: 1000, journal: { error: (m) => journal.push(m) }, passage: async () => { throw new SyntaxError(`Unexpected token in JSON at position 3 "${JETON_META}"`); } });
  assert.equal(await p.declencher(), true);
  assert.equal(p.occupe, false);
  assert.equal(await p.declencher(), true, "le passage suivant démarre");
  assert.ok(!journal.join("\n").includes(JETON_META), "extrait JSON jamais recopié");
});

// ---------- Masquage des informations sensibles ----------

test("V-17 : refus de la plateforme qui recopie le jeton → erreur enregistrée et notification masquées", async () => {
  store.write("calendar", [contenu("refuse")], BRAND);
  faux.meta = "refus";
  const messages = [];
  await publisher.tick(async (m) => messages.push(m), MAINTENANT);
  const x = etat("refuse");
  assert.equal(x.statut, "échec");
  assert.match(x.erreur, /refusé \(simulé\)/);
  assert.ok(!x.erreur.includes(JETON_META), x.erreur);
  assert.ok(messages.length > 0 && messages.every((m) => !m.includes(JETON_META)), messages.join("\n"));
});

test("V-17 : le jeton du lien de validation est masqué partout, y compris dans les chemins du journal", async () => {
  // V-07 : nouveau format (v1.<identifiant>.<secret>), masqué par sa forme.
  const { jeton } = await brands.genererLienValidation(BRAND);
  assert.match(jeton, /^v1\.[A-Za-z0-9_-]{22}\.[A-Za-z0-9_-]{43}$/);
  assert.ok(!redaction.redact(`lien : /validation#${jeton} et ${jeton}`).includes(jeton));
  assert.ok(!redaction.redact(`X-Validation: ${jeton}`).includes(jeton.split(".")[2]), "secret masqué");
  // Ancien jeton (validation_token en clair, antérieur au Lot 2b-2b) encore
  // présent dans un fichier : toujours masqué, jusqu'à son effacement.
  const fichier = path.join(secretsDir, "brands", `${BRAND}.json`);
  const ancien = "ancienJetonFictifDeValidation123";
  fs.writeFileSync(fichier, JSON.stringify({ ...JSON.parse(fs.readFileSync(fichier, "utf8")), validation_token: ancien }), { mode: 0o600 });
  assert.ok(!redaction.redact(`lien : /validation/${ancien} et ${ancien}`).includes(ancien));
  assert.equal(redaction.cheminPourJournal(`/api/validation/${ancien}`), "/api/validation/[masqué]");
  assert.equal(redaction.cheminPourJournal(`/validation/${ancien}`), "/validation/[masqué]");
  // Un jeton inconnu (mal recopié, ancien) est masqué lui aussi.
  assert.equal(redaction.cheminPourJournal("/api/validation/jetonInconnuXYZ1234567890"), "/api/validation/[masqué]");
  assert.equal(redaction.cheminPourJournal("/api/calendar/update"), "/api/calendar/update");
});

test("V-15 : Telegram qui ne répond pas → envoi abandonné, sans jeton du bot dans l'erreur", async () => {
  faux.telegram = "bloque";
  const { ms, e } = await chrono(() => telegram.send("Bonjour"));
  assert.ok(e && e.delaiDepasse, "délai dépassé");
  assert.ok(ms < 2000);
  assert.ok(!e.message.includes(JETON_BOT) && !e.message.includes("FAUXJETON"), e.message);
});

// Écoute Telegram : un seul lot de messages puis arrêt.
async function ecouterUnMessage(texte, onMessage) {
  const arret = new AbortController();
  faux.updates.push([{ update_id: 1, message: { text: texte, chat: { id: Number(CHAT_ID), type: "private" }, from: { id: Number(CHAT_ID) } } }]);
  faux.updates.push(() => { arret.abort(); return []; });
  await telegram.listen(onMessage, { signal: arret.signal });
  return faux.telegramTextes;
}

test("V-17/N-03 : erreur interne pendant une demande Telegram → message générique, jamais l'erreur brute", async () => {
  const textes = await ecouterUnMessage("bonjour", async () => {
    throw new Error(`ENOENT: /home/secret/donnees/brands/x.json ${JETON_META}`);
  });
  assert.equal(textes.length, 1);
  assert.match(textes[0], /^Incident \(réf\. [0-9a-f]{8}\) : je n'ai pas pu traiter votre demande/);
  assert.ok(!textes[0].includes("/home/secret") && !textes[0].includes(JETON_META) && !textes[0].includes("ENOENT"));
});

test("N-03 : maintenance en cours → message Telegram contrôlé, l'agent n'est pas sollicité", async () => {
  let sollicite = 0;
  const repondre = commandes.creerReponseTelegram({ store, briefing: async () => { sollicite++; }, chat: async () => { sollicite++; return "réponse"; } });
  store.debutMaintenance("test");
  try {
    assert.equal(await repondre("bonjour"), commandes.MESSAGE_MAINTENANCE);
    assert.equal(await repondre("briefing"), commandes.MESSAGE_MAINTENANCE);
  } finally {
    store.finMaintenance();
  }
  assert.equal(sollicite, 0);
  assert.equal(await repondre("bonjour"), "réponse", "hors maintenance : fonctionnement normal");

  // Maintenance commencée PENDANT le traitement : même message contrôlé.
  const pendant = commandes.creerReponseTelegram({
    store, briefing: async () => {},
    chat: async () => { throw Object.assign(new Error(`Maintenance… ${tmp}`), { status: 409, maintenance: true }); },
  });
  const textes = await ecouterUnMessage("planifie un post", pendant);
  assert.deepEqual(textes, [commandes.MESSAGE_MAINTENANCE]);

  // Données indisponibles : message contrôlé, sans le motif (chemins).
  const indispo = commandes.creerReponseTelegram({ store: { indisponibilite: () => `dossier ${tmp} incohérent`, enMaintenance: () => false }, briefing: async () => {}, chat: async () => "x" });
  const m = await indispo("bonjour");
  assert.equal(m, commandes.MESSAGE_INDISPONIBLE);
  assert.ok(!m.includes(tmp));
});

// ---------- Jeton Google (V-11) et nettoyage (N-04) ----------

const TOKEN_FILE = path.join(secretsDir, "google-token.json");
const temporaires = () => fs.readdirSync(secretsDir).filter((f) => f.includes(".tmp-jurgenita"));

test("V-11 : jeton Google écrit de façon atomique (échec au remplacement → ancien jeton intact, aucun reste)", async () => {
  fs.mkdirSync(secretsDir, { recursive: true });
  const ancien = JSON.stringify({ refresh_token: "ancien-rafraichissement", scope: "x" });
  fs.writeFileSync(TOKEN_FILE, ancien);
  const renommer = fs.renameSync;
  fs.renameSync = () => { throw Object.assign(new Error("panne simulée"), { code: "EIO" }); };
  try {
    await assert.rejects(google.handleCallback("code-fictif", "http://127.0.0.1:3000/cb", google.nouveauPkce().verifier), /panne simulée/);
  } finally {
    fs.renameSync = renommer;
  }
  assert.equal(fs.readFileSync(TOKEN_FILE, "utf8"), ancien, "ancien jeton intact");
  assert.deepEqual(temporaires(), [], "aucun fichier temporaire laissé");

  await google.handleCallback("code-fictif", "http://127.0.0.1:3000/cb", google.nouveauPkce().verifier);
  const enregistre = JSON.parse(fs.readFileSync(TOKEN_FILE, "utf8"));
  assert.equal(enregistre.refresh_token, "faux-rafraichissement-lot1");
  assert.deepEqual(temporaires(), []);
  if (process.platform !== "win32") assert.equal(fs.statSync(TOKEN_FILE).mode & 0o777, 0o600);
});

test("V-15 : Google OAuth qui ne répond pas → échec au délai, jeton enregistré inchangé", async () => {
  const avant = fs.readFileSync(TOKEN_FILE, "utf8");
  faux.oauth = "bloque";
  const { ms, e } = await chrono(() => google.handleCallback("code-fictif", "http://127.0.0.1:3000/cb", google.nouveauPkce().verifier));
  assert.ok(e && /Google OAuth : délai dépassé/.test(e.message), e?.message);
  assert.ok(ms < 2000);
  assert.equal(fs.readFileSync(TOKEN_FILE, "utf8"), avant);
});

test("N-04 : hasBusinessScope supprimée (code mort), aucun usage restant", () => {
  assert.equal(google.hasBusinessScope, undefined);
  for (const f of ["server.js", ...fs.readdirSync(path.join(root, "src")).filter((x) => x.endsWith(".js")).map((x) => `src/${x}`), ...fs.readdirSync(path.join(root, "src", "connectors")).map((x) => `src/connectors/${x}`)]) {
    assert.ok(!fs.readFileSync(path.join(root, f), "utf8").includes("hasBusinessScope"), f);
  }
});

test("V-15 : les cinq connecteurs passent par fetchAvecDelai (aucun fetch direct)", () => {
  for (const c of ["meta", "google", "telegram", "tiktok", "linkedin"]) {
    const src = fs.readFileSync(path.join(root, "src", "connectors", `${c}.js`), "utf8").replace(/\r\n/g, "\n");
    assert.match(src, /fetchAvecDelai\(/, c);
    assert.ok(!/(^|[^A-Za-z])fetch\(/m.test(src.replace(/fetchAvecDelai\(/g, "")), `${c} : fetch direct restant`);
  }
});

// ---------- Serveur réel : Telegram bloqué pendant une validation client ----------

const FAUX_TELEGRAM = `data:text/javascript,${encodeURIComponent(`
import fs from "node:fs";
const reel = globalThis.fetch;
globalThis.fetch = async (url, options = {}) => {
  const u = new URL(String(url));
  if (u.hostname === "127.0.0.1" || u.hostname === "localhost") return reel(url, options);
  if (u.hostname === "api.telegram.org") {
    const methode = u.pathname.split("/").pop();
    fs.appendFileSync(process.env.LOT1_APPELS, methode + "\\n");
    if (methode === "getUpdates") { await new Promise((r) => setTimeout(r, 200)); return new Response(JSON.stringify({ ok: true, result: [] }), { status: 200 }); }
    return new Promise(() => {}); // sendMessage, sendChatAction : aucune réponse, jamais
  }
  throw new Error("appel réseau inattendu : " + u.hostname);
};`)}`;

test("V-15 : Telegram bloqué → la validation client répond immédiatement ; aucun jeton dans les journaux", async () => {
  const dossier = fs.mkdtempSync(path.join(tmp, "serveur-"));
  const journalAppels = path.join(dossier, "appels.txt");
  const proc = lancerServeur(process.execPath, ["--import", FAUX_TELEGRAM, "server.js"], {
    cwd: root,
    env: {
      ...process.env, PORT: "0", JURGENITA_DEMO: "1", JURGENITA_NO_SCHEDULER: "1",
      JURGENITA_RUNTIME_DIR: path.join(dossier, "runtime"), JURGENITA_SECRETS_DIR: path.join(dossier, "secrets"), JURGENITA_SECRETS_BACKUP_DIR: path.join(dossier, "sd"),
      GOOGLE_CLIENT_ID: "", GOOGLE_CLIENT_SECRET: "", META_ACCESS_TOKEN: "", TIKTOK_ACCESS_TOKEN: "", LINKEDIN_ACCESS_TOKEN: "", ANTHROPIC_API_KEY: "",
      TELEGRAM_BOT_TOKEN: JETON_BOT, TELEGRAM_CHAT_ID: CHAT_ID, JURGENITA_DELAI_TELEGRAM_MS: "3000",
      LOT1_APPELS: journalAppels,
    },
  });
  let sortie = "";
  try {
    const base = await new Promise((resolve, reject) => {
      proc.stdout.on("data", (c) => { sortie += c; const m = sortie.match(/http:\/\/[\d.]+:(\d+)/); if (m) resolve(`http://127.0.0.1:${m[1]}`); });
      proc.stderr.on("data", (c) => { sortie += c; });
      proc.on("exit", (code) => reject(new Error(`arrêt (code ${code}) : ${sortie}`)));
    });
    const cookie = await ouvrirSession(base, path.join(dossier, "secrets")); // Lot 2b-1 : vraie session
    const appel = async (chemin, corps, marque) => {
      const res = await realFetch(base + chemin, { method: corps === undefined ? "GET" : "POST", headers: { "x-jurgenita": "1", cookie, ...(marque ? { "x-marque": marque } : {}), ...(corps === undefined ? {} : { "content-type": "application/json" }) }, body: corps === undefined ? undefined : JSON.stringify(corps) });
      return { status: res.status, body: await res.json() };
    };
    const lien = (await appel("/api/brand/validation-link", {}, "kora")).body.chemin;
    const jeton = lien.split("#")[1];
    // V-07 : espace du client, jeton dans X-Validation.
    const client = async (corps) => {
      const res = await realFetch(`${base}/api/validation`, { method: corps === undefined ? "GET" : "POST", headers: { "x-jurgenita": "1", "x-validation": jeton, ...(corps === undefined ? {} : { "content-type": "application/json" }) }, body: corps === undefined ? undefined : JSON.stringify(corps) });
      return { status: res.status, body: await res.json() };
    };
    const enAttente = (await client()).body.contenus.find((x) => x.statut === "en validation");
    assert.ok(enAttente);

    const { ms, r } = await chrono(() => client({ id: enAttente.id, version: enAttente.version, decision: "approuver" }));
    assert.equal(r.status, 200);
    assert.equal(r.body.statut, "approuvé");
    assert.ok(ms < 1500, `réponse sans attendre Telegram (${ms} ms)`);

    // La notification a bien été tentée, puis abandonnée au délai (journal).
    const limite = Date.now() + 15_000;
    while (!/\[telegram\].*délai dépassé/.test(sortie) && Date.now() < limite) await new Promise((res) => setTimeout(res, 100));
    assert.match(fs.readFileSync(journalAppels, "utf8"), /sendMessage/);
    assert.match(sortie, /\[telegram\].*délai dépassé/);
    // Le serveur répond toujours.
    assert.equal((await appel("/api/status")).status, 200);
    assert.ok(!sortie.includes(jeton), "jeton de validation absent du journal");
    assert.ok(!sortie.includes("FAUXJETONTELEGRAM"), "jeton du bot absent du journal");
  } finally {
    await new Promise((r) => { if (proc.exitCode !== null) return r(); proc.on("exit", r); proc.kill(); });
  }
});
