// Lot 2a : V-18 (requêtes d'autres sites, GET sans effet), V-21 (qui peut
// commander Jurgenita sur Telegram), V-20 partie 1 (OAuth Google : PKCE,
// révocation, erreurs). Services externes simulés (faux fetch), données
// fictives, dossiers temporaires : aucune requête ne sort vers Internet.
import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { ouvrirSession, lancerServeur } from "./aide-session.js";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "jurgenita-lot2a-"));
const secretsDir = path.join(tmp, "secrets");
const JETON_BOT = "123456789:FAUXJETONTELEGRAMLOT2Axxxxxxxxxxxxxxxxx";
Object.assign(process.env, {
  JURGENITA_RUNTIME_DIR: path.join(tmp, "runtime"),
  JURGENITA_SECRETS_DIR: secretsDir,
  JURGENITA_SECRETS_BACKUP_DIR: path.join(tmp, "sauvegardes"),
  JURGENITA_ENV_MARQUE: "resto-afrik",
  GOOGLE_CLIENT_ID: "faux-client-lot2a.apps.googleusercontent.com", GOOGLE_CLIENT_SECRET: "faux-secret-lot2a",
  TELEGRAM_BOT_TOKEN: JETON_BOT, TELEGRAM_CHAT_ID: "4242", TELEGRAM_USER_ID: "",
  META_ACCESS_TOKEN: "", TIKTOK_ACCESS_TOKEN: "", LINKEDIN_ACCESS_TOKEN: "", GOOGLE_BUSINESS_LOCATION: "",
  JURGENITA_DELAI_OAUTH_MS: "200", JURGENITA_DELAI_LECTURE_MS: "200", JURGENITA_DELAI_TELEGRAM_MS: "200",
});
const TOKEN_FILE = path.join(secretsDir, "google-token.json");
const jamais = () => new Promise(() => {});
const reponse = (status, data) => new Response(JSON.stringify(data), { status });
const challengeDe = (v) => createHash("sha256").update(v, "ascii").digest("base64url");

// ---------- Faux Google et faux Telegram ----------
const g = {
  codes: new Map(), // code → { challenge, compte }
  refresh: new Map(), // refresh_token → compte
  acces: new Map(), // access_token → compte
  refuses: new Set(), // refresh_token refusés (invalid_grant)
  revocations: [], // { jeton, fichierAuMoment }
  revoke: "ok", // "ok" | "erreur" | "bloque"
  requetesJeton: [],
  n: 0,
};
const tg = { textes: [], appels: [], updates: [] };
const realFetch = globalThis.fetch;
globalThis.fetch = async (url, options = {}) => {
  const u = new URL(String(url));
  if (u.hostname === "oauth2.googleapis.com" && u.pathname === "/token") {
    const p = new URLSearchParams(String(options.body));
    g.requetesJeton.push(Object.fromEntries(p));
    if (p.get("grant_type") === "authorization_code") {
      const e = g.codes.get(p.get("code"));
      if (!e || !p.get("code_verifier") || challengeDe(p.get("code_verifier")) !== e.challenge) return reponse(400, { error: "invalid_grant", error_description: "Bad Request" });
      g.codes.delete(p.get("code"));
      const n = ++g.n;
      const rt = `rt-${e.compte}-${n}-xxxxxxxxxxxx`;
      const at = `at-${n}-xxxxxxxxxxxx`;
      g.refresh.set(rt, e.compte); g.acces.set(at, e.compte);
      return reponse(200, { access_token: at, refresh_token: rt, expires_in: 3600, scope: "https://www.googleapis.com/auth/gmail.readonly" });
    }
    const rt = p.get("refresh_token");
    if (g.refuses.has(rt) || !g.refresh.has(rt)) return reponse(400, { error: "invalid_grant", error_description: "Token has been expired or revoked." });
    const at = `at-r${++g.n}-xxxxxxxxxxxx`;
    g.acces.set(at, g.refresh.get(rt));
    return reponse(200, { access_token: at, expires_in: 3600 });
  }
  if (u.hostname === "oauth2.googleapis.com" && u.pathname === "/revoke") {
    g.revocations.push({ jeton: new URLSearchParams(String(options.body)).get("token"), fichierAuMoment: fs.existsSync(TOKEN_FILE) ? fs.readFileSync(TOKEN_FILE, "utf8") : null });
    if (g.revoke === "bloque") return jamais();
    if (g.revoke === "erreur") return reponse(503, { error: "backend_error" });
    return reponse(200, {});
  }
  if (u.hostname === "gmail.googleapis.com" && u.pathname.endsWith("/profile")) {
    const compte = g.acces.get(String(options.headers?.authorization || "").replace(/^Bearer /, ""));
    return compte && compte !== "sans-profil" ? reponse(200, { emailAddress: `${compte}@mail.example` }) : reponse(401, { error: { message: "non autorisé" } });
  }
  if (u.hostname === "gmail.googleapis.com") return reponse(200, { messages: [] });
  if (u.hostname === "api.telegram.org") {
    const methode = u.pathname.split("/").pop();
    tg.appels.push(methode);
    if (methode === "getUpdates") {
      const lot = tg.updates.shift();
      return reponse(200, { ok: true, result: typeof lot === "function" ? lot() : lot || [] });
    }
    if (methode === "sendMessage") tg.textes.push(JSON.parse(options.body));
    return reponse(200, { ok: true, result: true });
  }
  throw new Error(`appel réseau inattendu : ${u.hostname}`);
};

let telegram, google, sources, oauthStates, security;
before(async () => {
  telegram = await import("../src/connectors/telegram.js");
  google = await import("../src/connectors/google.js");
  sources = await import("../src/sources.js");
  oauthStates = await import("../src/oauth-states.js");
  security = await import("../src/security.js");
});
after(() => {
  globalThis.fetch = realFetch;
  fs.rmSync(tmp, { recursive: true, force: true });
});
beforeEach(() => {
  Object.assign(tg, { textes: [], appels: [], updates: [] });
  Object.assign(process.env, { TELEGRAM_CHAT_ID: "4242", TELEGRAM_USER_ID: "" });
  Object.assign(g, { revocations: [], revoke: "ok", requetesJeton: [] });
});

// ===========================================================================
// V-18 : contrôle d'origine (unitaire) puis serveur réel
// ===========================================================================

const HOTES = new Set(["127.0.0.1:3000"]);
const req = (method, url, headers = {}) => ({ method, url, headers: { host: "127.0.0.1:3000", ...headers } });

test("V-18 : règle d'origine sur /api/* (lecture comme action)", () => {
  // Refus : autre site, même site (autre port, sous-domaine), valeur inconnue.
  for (const site of ["cross-site", "same-site", "bizarre"]) {
    assert.equal(security.check(req("GET", "/api/status", { "sec-fetch-site": site }), HOTES)?.status, 403, site);
    assert.equal(security.check(req("POST", "/api/briefing", { "sec-fetch-site": site, "content-type": "application/json", "x-jurgenita": "1" }), HOTES)?.status, 403, site);
  }
  // Sans Sec-Fetch-Site : refus sans signe explicite.
  assert.equal(security.check(req("GET", "/api/status"), HOTES)?.status, 403);
  assert.equal(security.check(req("GET", "/api/status", { "x-jurgenita": "0" }), HOTES)?.status, 403);
  assert.equal(security.check(req("GET", "/api/status", { authorization: "Basic eA==" }), HOTES)?.status, 403);
  assert.equal(security.check(req("GET", "/api/status", { authorization: "Bearer " }), HOTES)?.status, 403);
  // Signe explicite accepté (ce n'est PAS une authentification).
  assert.equal(security.check(req("GET", "/api/status", { "x-jurgenita": "1" }), HOTES), null);
  assert.equal(security.check(req("GET", "/api/status", { authorization: "Bearer jeton-fictif" }), HOTES), null);
  // Navigateur : Jurgenita elle-même, ou adresse tapée.
  assert.equal(security.check(req("GET", "/api/status", { "sec-fetch-site": "same-origin" }), HOTES), null);
  assert.equal(security.check(req("GET", "/api/status", { "sec-fetch-site": "none" }), HOTES), null);
  // Le signe explicite ne contourne ni Origin, ni Host, ni le type JSON.
  assert.equal(security.check(req("POST", "/api/briefing", { "x-jurgenita": "1", "content-type": "application/json", origin: "https://attaquant.example" }), HOTES)?.status, 403);
  assert.equal(security.check(req("POST", "/api/briefing", { "x-jurgenita": "1", "content-type": "text/plain" }), HOTES)?.status, 415);
  assert.equal(security.check(req("GET", "/api/status", { "x-jurgenita": "1", host: "attaquant.example:3000" }), HOTES)?.status, 403);
  // Hors API (pages, retour OAuth) : inchangé.
  assert.equal(security.check(req("GET", "/rapport.html"), HOTES), null);
});

// Serveur réel en mode « Claude » avec une fausse clé : chaque appel externe
// (Claude, Meta…) est noté ; Claude répond 401 (aucune nouvelle tentative).
const FAUX_SERVICES = `data:text/javascript,${encodeURIComponent(`
import fs from "node:fs";
const reel = globalThis.fetch;
globalThis.fetch = async (url, options = {}) => {
  const u = new URL(String(url));
  if (u.hostname === "127.0.0.1" || u.hostname === "localhost") return reel(url, options);
  fs.appendFileSync(process.env.LOT2A_APPELS, u.hostname + "\\n");
  if (u.hostname === "api.anthropic.com") return new Response(JSON.stringify({ type: "error", error: { type: "authentication_error", message: "clé fictive" } }), { status: 401, headers: { "content-type": "application/json" } });
  throw new Error("appel réseau inattendu : " + u.hostname);
};`)}`;

test("V-18 : serveur réel — GET /api/rapport 405, refus 403 sans aucun appel externe, POST légitime accepté", async () => {
  const dossier = fs.mkdtempSync(path.join(tmp, "srv-"));
  const journal = path.join(dossier, "appels.txt");
  const proc = lancerServeur(process.execPath, ["--import", FAUX_SERVICES, "server.js"], {
    cwd: root,
    env: {
      ...process.env, PORT: "0", JURGENITA_NO_SCHEDULER: "1", JURGENITA_DEMO: "",
      ANTHROPIC_API_KEY: "sk-ant-fictif-lot2a-xxxxxxxxxxxxxxxx",
      JURGENITA_RUNTIME_DIR: path.join(dossier, "rt"), JURGENITA_SECRETS_DIR: path.join(dossier, "s"), JURGENITA_SECRETS_BACKUP_DIR: path.join(dossier, "sd"),
      GOOGLE_CLIENT_ID: "", GOOGLE_CLIENT_SECRET: "", TELEGRAM_BOT_TOKEN: "", META_ACCESS_TOKEN: "",
      LOT2A_APPELS: journal,
    },
  });
  let sortie = "";
  const appels = () => (fs.existsSync(journal) ? fs.readFileSync(journal, "utf8").trim().split("\n").filter(Boolean) : []);
  try {
    const port = await new Promise((resolve, reject) => {
      proc.stdout.on("data", (c) => { sortie += c; const m = sortie.match(/http:\/\/[\d.]+:(\d+)/); if (m) resolve(m[1]); });
      proc.stderr.on("data", (c) => { sortie += c; });
      proc.on("exit", (code) => reject(new Error(`arrêt (code ${code}) : ${sortie}`)));
    });
    const base = `http://127.0.0.1:${port}`;
    const cookie = await ouvrirSession(base, path.join(dossier, "s")); // Lot 2b-1 : vraie session
    const appel = async (method, chemin, headers = {}, corps) => {
      const r = await realFetch(base + chemin, { method, headers: { cookie, ...headers }, body: corps });
      return { status: r.status, allow: r.headers.get("allow"), texte: await r.text() };
    };
    const JSON_H = { "content-type": "application/json" };

    // GET /api/rapport : 405, même depuis Jurgenita elle-même.
    const get = await appel("GET", "/api/rapport?marque=kora", { "sec-fetch-site": "same-origin" });
    assert.equal(get.status, 405);
    assert.equal(get.allow, "POST");
    // Autre site / même site / sans signe explicite → 403.
    for (const h of [{ "sec-fetch-site": "same-site" }, { "sec-fetch-site": "cross-site" }, {}]) {
      assert.equal((await appel("GET", "/api/rapport?marque=kora", h)).status, 403, JSON.stringify(h));
      assert.equal((await appel("GET", "/api/data/inbox", h)).status, 403, JSON.stringify(h));
      assert.equal((await appel("POST", "/api/rapport?marque=kora", { ...JSON_H, ...h }, "{}")).status, 403, JSON.stringify(h));
      assert.equal((await appel("POST", "/api/chat", { ...JSON_H, ...h }, JSON.stringify({ message: "bonjour" }))).status, 403, JSON.stringify(h));
    }
    assert.deepEqual(appels(), [], "aucune requête refusée n'a déclenché Claude ni un autre service");

    // POST légitime (page de Jurgenita) : les contrôles laissent passer, Claude est sollicité.
    const ok = await appel("POST", "/api/rapport?marque=kora", { ...JSON_H, origin: base, "sec-fetch-site": "same-origin" }, "{}");
    // Le faux Claude refuse la clé fictive (401, renvoyé tel quel par publicError) :
    // l'essentiel est que la requête a franchi les contrôles (ni 403, ni 405).
    assert.ok(![403, 404, 405, 415].includes(ok.status), `${ok.status} ${ok.texte}`);
    assert.ok(!ok.texte.includes("sk-ant-fictif"));
    assert.ok(appels().includes("api.anthropic.com"), "la requête acceptée atteint bien Claude");
    // Outil en ligne de commande : signe explicite.
    assert.equal((await appel("GET", "/api/status", { "x-jurgenita": "1" })).status, 200);
    assert.equal((await appel("GET", "/api/status", { authorization: "Bearer jeton-fictif" })).status, 200);
    // Aucune route GET de l'API ne sollicite Claude.
    const avant = appels().length;
    for (const p of ["/api/status", "/api/data/brands", "/api/data/calendar", "/api/data/profile", "/api/maintenance/sauvegardes"]) {
      await appel("GET", p, { "sec-fetch-site": "same-origin" });
    }
    assert.equal(appels().filter((h) => h === "api.anthropic.com").length, appels().slice(0, avant).filter((h) => h === "api.anthropic.com").length);
    assert.ok(!sortie.includes("sk-ant-fictif"), "clé absente du journal");
  } finally {
    await new Promise((r) => { if (proc.exitCode !== null) return r(); proc.on("exit", r); proc.kill(); });
  }
});

test("V-18 : la page du rapport demande le rapport en POST", () => {
  const html = fs.readFileSync(path.join(root, "public", "rapport.html"), "utf8").replace(/\r\n/g, "\n");
  assert.match(html, /fetch\(`\/api\/rapport\?marque=\$\{encodeURIComponent\(marque\)\}`, \{\n\s*method: "POST"/);
  const app = fs.readFileSync(path.join(root, "public", "app.js"), "utf8");
  assert.match(app, /"x-jurgenita": "1"/);
});

// ===========================================================================
// V-21 : Telegram
// ===========================================================================

const message = ({ chat = 4242, type = "private", from = 4242, texte = "bonjour" } = {}) => ({ update_id: 1, message: { text: texte, chat: { id: chat, type }, from: { id: from } } });
async function ecouter(msg) {
  const arret = new AbortController();
  tg.updates.push([msg]);
  tg.updates.push(() => { arret.abort(); return []; });
  let traites = 0;
  await telegram.listen(async () => { traites++; return "réponse de l'agent"; }, { signal: arret.signal });
  return { traites, textes: tg.textes.map((t) => t.text), actions: tg.appels.filter((m) => m === "sendChatAction").length };
}
const ignore = (r) => { assert.equal(r.traites, 0, "agent non sollicité"); assert.deepEqual(r.textes, [], "aucune réponse"); assert.equal(r.actions, 0); };

test("V-21 : chat privé sans TELEGRAM_USER_ID → seul l'utilisateur du chat configuré est servi", async () => {
  const r = await ecouter(message());
  assert.equal(r.traites, 1);
  assert.deepEqual(r.textes, ["réponse de l'agent"]);
});

test("V-21 : expéditeur non autorisé, autre chat → ignorés sans réponse", async () => {
  ignore(await ecouter(message({ chat: 5555, from: 5555 })));
  process.env.TELEGRAM_USER_ID = "111,222";
  ignore(await ecouter(message())); // chat configuré, mais 4242 n'est pas dans la liste
  const ok = await ecouter(message({ chat: 4242, from: 222 }));
  assert.equal(ok.traites, 1, "un identifiant de la liste est servi");
});

test("V-21 : message de groupe ou de canal refusé, même avec un expéditeur autorisé", async () => {
  process.env.TELEGRAM_CHAT_ID = "-100777";
  ignore(await ecouter(message({ chat: -100777, type: "supergroup", from: 4242 }))); // groupe sans TELEGRAM_USER_ID
  process.env.TELEGRAM_USER_ID = "4242";
  ignore(await ecouter(message({ chat: -100777, type: "supergroup", from: 4242 })));
  ignore(await ecouter(message({ chat: -100777, type: "group", from: 4242 })));
  ignore(await ecouter(message({ chat: -100777, type: "channel", from: 4242 })));
  assert.equal(telegram.autorisation({ TELEGRAM_CHAT_ID: "-100777" }).ok, false);
});

test("V-21 : configuration invalide → aucune commande acceptée", async () => {
  for (const [chat, user] of [["4242", "abc"], ["4242", "12,x"], ["4242", "-5"], ["4242", "0"], ["pas-un-nombre", ""], ["4242", "1.5"]]) {
    Object.assign(process.env, { TELEGRAM_CHAT_ID: chat, TELEGRAM_USER_ID: user });
    assert.equal(telegram.autorisation().ok, false, `${chat} / ${user}`);
    ignore(await ecouter(message({ from: 4242 })));
  }
});

test("V-21 : refus journalisés au plus une fois par minute, sans identifiant ni texte", async () => {
  const lignes = [];
  const warn = console.warn;
  console.warn = (...a) => lignes.push(a.join(" "));
  try {
    for (let i = 0; i < 5; i++) await ecouter(message({ chat: 9999, from: 9999, texte: "secret-du-message" }));
  } finally {
    console.warn = warn;
  }
  const refus = lignes.filter((l) => /message ignoré : message venant d'un autre chat/.test(l));
  assert.ok(refus.length <= 1, `au plus une ligne : ${refus.length}`);
  assert.ok(!lignes.join("\n").includes("9999") && !lignes.join("\n").includes("secret-du-message"));
});

test("V-21 : notifications sortantes toujours envoyées (groupe, configuration invalide)", async () => {
  Object.assign(process.env, { TELEGRAM_CHAT_ID: "-100777", TELEGRAM_USER_ID: "abc" });
  await telegram.send("Publication réussie (test)");
  assert.deepEqual(tg.textes.map((t) => [t.chat_id, t.text]), [["-100777", "Publication réussie (test)"]]);
});

test("V-21 : mode installation (sans TELEGRAM_CHAT_ID) → seul un chat privé reçoit son identifiant, rien n'est traité", async () => {
  process.env.TELEGRAM_CHAT_ID = "";
  const groupe = await ecouter(message({ chat: -100888, type: "group", from: 7 }));
  ignore(groupe);
  const prive = await ecouter(message({ chat: 7, from: 7 }));
  assert.equal(prive.traites, 0);
  assert.equal(prive.textes.length, 1);
  assert.match(prive.textes[0], /identifiant de chat est 7/);
});

// ===========================================================================
// V-20 : OAuth Google
// ===========================================================================

const URI = "http://127.0.0.1:3000/auth/google/callback";
// Simule le passage chez Google : l'utilisateur du compte `compte` autorise,
// Google associe le code au code_challenge reçu dans l'adresse.
function autoriser(compte) {
  const pkce = google.nouveauPkce();
  const adresse = new URL(google.authUrl(URI, "etat-fictif", pkce.challenge));
  const code = `code-${compte}-${Math.random().toString(36).slice(2)}`;
  g.codes.set(code, { challenge: adresse.searchParams.get("code_challenge"), compte });
  return { code, pkce, adresse };
}
const fichierJeton = () => (fs.existsSync(TOKEN_FILE) ? JSON.parse(fs.readFileSync(TOKEN_FILE, "utf8")) : null);

test("V-20 : PKCE S256 — challenge dans l'adresse, verifier seulement à l'échange", async () => {
  const { code, pkce, adresse } = autoriser("ana");
  assert.equal(adresse.searchParams.get("code_challenge_method"), "S256");
  assert.equal(adresse.searchParams.get("code_challenge"), challengeDe(pkce.verifier));
  assert.match(pkce.verifier, /^[A-Za-z0-9_-]{43}$/);
  assert.ok(!adresse.toString().includes(pkce.verifier), "le verifier ne part jamais dans l'adresse");
  assert.notEqual(google.nouveauPkce().verifier, pkce.verifier, "aléatoire à chaque connexion");
  assert.throws(() => google.authUrl(URI, "etat"), /code_challenge/);

  await google.handleCallback(code, URI, pkce.verifier);
  const echange = g.requetesJeton.find((r) => r.grant_type === "authorization_code");
  assert.equal(echange.code_verifier, pkce.verifier);
  assert.match(fichierJeton().refresh_token, /^rt-ana-/);
});

test("V-20 : mauvais verifier ou verifier absent → refus, jeton enregistré inchangé", async () => {
  const avant = fs.readFileSync(TOKEN_FILE, "utf8");
  const { code } = autoriser("ana");
  await assert.rejects(google.handleCallback(code, URI, google.nouveauPkce().verifier), (e) => e.oauthErreur === "invalid_grant");
  await assert.rejects(google.handleCallback(code, URI), /PKCE/);
  await assert.rejects(google.handleCallback(code, URI, "court"), /PKCE/);
  assert.equal(fs.readFileSync(TOKEN_FILE, "utf8"), avant);
});

test("V-20 : state inconnu, réutilisé ou expiré → refusé ; il porte le verifier", () => {
  let t = 0;
  const session = "b".repeat(64);
  const etats = oauthStates.createStateStore({ ttlMs: 1000, now: () => t, sessionValide: (e) => e === session });
  const ouvrir = (v) => etats.ouvrir({ verifier: v.repeat(43), session, redirectUri: URI });
  const s = ouvrir("v");
  assert.deepEqual(etats.consommer(s.state, { nonce: s.nonce, redirectUri: URI }), { ok: true, verifier: "v".repeat(43), redirectUri: URI });
  assert.equal(etats.consommer(s.state, { nonce: s.nonce, redirectUri: URI }).ok, false, "usage unique");
  assert.equal(etats.consommer("inconnu", { nonce: s.nonce, redirectUri: URI }).ok, false);
  assert.equal(etats.consommer(undefined, { nonce: s.nonce, redirectUri: URI }).ok, false);
  const vieux = ouvrir("w");
  t = 2000;
  assert.equal(etats.consommer(vieux.state, { nonce: vieux.nonce, redirectUri: URI }).ok, false, "expiré");
});

test("V-20 : reconnexion au même compte → nouveau jeton écrit, ancien jamais révoqué (la révocation retirerait aussi le nouveau)", async () => {
  const ancien = fichierJeton().refresh_token;
  const { code, pkce } = autoriser("ana");
  const r = await google.handleCallback(code, URI, pkce.verifier);
  assert.equal(r.ancienJeton, "meme_compte");
  assert.notEqual(fichierJeton().refresh_token, ancien);
  assert.deepEqual(g.revocations, [], "aucune révocation");
});

test("V-20 : reconnexion à un autre compte → nouveau jeton écrit AVANT la révocation de l'ancien, jamais le nouveau révoqué", async () => {
  const ancien = fichierJeton().refresh_token;
  const { code, pkce } = autoriser("bob");
  const r = await google.handleCallback(code, URI, pkce.verifier);
  const nouveau = fichierJeton().refresh_token;
  assert.equal(r.ancienJeton, "revoque");
  assert.equal(g.revocations.length, 1);
  assert.equal(g.revocations[0].jeton, ancien, "seul l'ancien jeton est révoqué");
  assert.notEqual(g.revocations[0].jeton, nouveau);
  assert.equal(JSON.parse(g.revocations[0].fichierAuMoment).refresh_token, nouveau, "le nouveau jeton était déjà écrit au moment de la révocation");
});

test("V-20 : ancien jeton déjà invalide → rien à révoquer ; compte de l'ancien jeton illisible → conservé (prudence)", async () => {
  g.refuses.add(fichierJeton().refresh_token);
  const a = autoriser("carl");
  assert.equal((await google.handleCallback(a.code, URI, a.pkce.verifier)).ancienJeton, "deja_invalide");
  assert.deepEqual(g.revocations, []);
  // Le compte de l'ancien jeton ne peut pas être lu : on ne révoque pas.
  g.refresh.set(fichierJeton().refresh_token, "sans-profil");
  const b = autoriser("dina");
  const warn = console.warn; console.warn = () => {};
  try {
    assert.equal((await google.handleCallback(b.code, URI, b.pkce.verifier)).ancienJeton, "conserve");
  } finally {
    console.warn = warn;
  }
  assert.deepEqual(g.revocations, [], "dans le doute, aucune révocation");
});

test("V-20 : déconnexion → révocation chez Google puis suppression du fichier", async () => {
  const jeton = fichierJeton().refresh_token;
  const r = await google.disconnect();
  assert.equal(r.revocation, "revoque");
  assert.equal(g.revocations.at(-1).jeton, jeton);
  assert.equal(fs.existsSync(TOKEN_FILE), false);
  assert.equal((await google.disconnect()).revocation, "aucun_jeton");
});

test("V-20 : révocation en échec ou sans réponse → fichier local supprimé quand même, sans jeton dans le journal", async () => {
  const lignes = [];
  const warn = console.warn;
  console.warn = (...a) => lignes.push(a.join(" "));
  try {
    for (const mode of ["erreur", "bloque"]) {
      const { code, pkce } = autoriser("ana");
      await google.handleCallback(code, URI, pkce.verifier);
      const jeton = fichierJeton().refresh_token;
      g.revoke = mode;
      const t = Date.now();
      const r = await google.disconnect();
      assert.equal(r.revocation, "echec", mode);
      assert.equal(fs.existsSync(TOKEN_FILE), false, `${mode} : fichier supprimé`);
      assert.ok(Date.now() - t < 3000, `${mode} : pas d'attente infinie`);
      assert.ok(!lignes.join("\n").includes(jeton), "jeton absent du journal");
    }
  } finally {
    console.warn = warn;
  }
});

test("V-20 : invalid_grant → « reconnexion nécessaire », plus aucun rafraîchissement (pas de boucle)", async () => {
  const { code, pkce } = autoriser("ana");
  await google.handleCallback(code, URI, pkce.verifier);
  const jeton = fichierJeton().refresh_token;
  g.refuses.add(jeton);
  const warn = console.warn; console.warn = () => {};
  try {
    const etatAvant = sources.googleState();
    assert.equal(etatAvant.connecte, true);
    // Forcer l'expiration du jeton d'accès en mémoire : nouvelle instance du module.
    const g2 = await import(`../src/connectors/google.js?inst=${Date.now()}`);
    await assert.rejects(g2.inbox(), /reconnexion nécessaire/);
    const n = g.requetesJeton.length;
    await assert.rejects(g2.inbox(), /reconnexion nécessaire/);
    await assert.rejects(g2.agenda(), /reconnexion nécessaire/);
    assert.equal(g.requetesJeton.length, n, "aucune nouvelle tentative de rafraîchissement");
  } finally {
    console.warn = warn;
  }
  assert.equal(fichierJeton().refuse_par_google, true);
  assert.equal(fichierJeton().refresh_token, jeton, "jeton conservé (masquage, révocation à la déconnexion)");
  const etat = sources.googleState();
  assert.equal(etat.connecte, false);
  assert.equal(etat.reconnexion, true);
  assert.equal(etat.jeton_refuse, true);
  // Une reconnexion rétablit l'état normal.
  const b = autoriser("ana");
  await google.handleCallback(b.code, URI, b.pkce.verifier);
  assert.equal(fichierJeton().refuse_par_google, undefined);
  assert.equal(sources.googleState().connecte, true);
});

// Serveur réel : /auth/google et retour OAuth (aucun échange de code ici).
test("V-20 : serveur réel — PKCE dans la redirection, erreurs OAuth affichées sans contenu arbitraire, state à usage unique", async () => {
  const dossier = fs.mkdtempSync(path.join(tmp, "srv-oauth-"));
  const proc = lancerServeur(process.execPath, ["server.js"], {
    cwd: root,
    env: {
      ...process.env, PORT: "0", JURGENITA_DEMO: "1", JURGENITA_NO_SCHEDULER: "1",
      JURGENITA_RUNTIME_DIR: path.join(dossier, "rt"), JURGENITA_SECRETS_DIR: path.join(dossier, "s"), JURGENITA_SECRETS_BACKUP_DIR: path.join(dossier, "sd"),
      TELEGRAM_BOT_TOKEN: "",
    },
  });
  let sortie = "";
  try {
    const port = await new Promise((resolve, reject) => {
      proc.stdout.on("data", (c) => { sortie += c; const m = sortie.match(/http:\/\/[\d.]+:(\d+)/); if (m) resolve(m[1]); });
      proc.stderr.on("data", (c) => { sortie += c; });
      proc.on("exit", (code) => reject(new Error(`arrêt (code ${code}) : ${sortie}`)));
    });
    const base = `http://127.0.0.1:${port}`;
    // Lot 2b-1 : le lancement est réservé à l'administrateur (le retour, lui, vient de Google sans cookie).
    const cookie = await ouvrirSession(base, path.join(dossier, "s"));
    const debut = await realFetch(`${base}/auth/google`, { redirect: "manual", headers: { cookie } });
    assert.equal(debut.status, 302);
    const adresse = new URL(debut.headers.get("location"));
    assert.equal(adresse.hostname, "accounts.google.com");
    assert.equal(adresse.searchParams.get("code_challenge_method"), "S256");
    assert.match(adresse.searchParams.get("code_challenge"), /^[A-Za-z0-9_-]{43}$/);
    const state = adresse.searchParams.get("state");
    // V-20 (Lot 2b-2a) : le retour exige le cookie temporaire posé au lancement.
    const nonce = /(?:^|\s)jurgenita_oauth=([^;]+)/.exec(debut.headers.getSetCookie().join("\n"))?.[1];
    const avecCookie = { headers: { cookie: `jurgenita_oauth=${nonce}` } };

    const INJECTION = "Votre-compte-est-suspendu-appelez-le-0800";
    const r1 = await (await realFetch(`${base}/auth/google/callback?state=${state}&error=${INJECTION}&error_description=${INJECTION}`, avecCookie)).text();
    assert.match(r1, /Connexion Google interrompue/);
    assert.ok(!r1.includes(INJECTION), "paramètre error jamais affiché");
    const r2 = await (await realFetch(`${base}/auth/google/callback?state=${state}&error=access_denied`, avecCookie)).text();
    assert.match(r2, /Lien de connexion expiré/, "state à usage unique");
    const r3 = await (await realFetch(`${base}/auth/google/callback?state=fabrique&code=x`)).text();
    assert.match(r3, /Lien de connexion expiré/, "state inconnu");
  } finally {
    await new Promise((r) => { if (proc.exitCode !== null) return r(); proc.on("exit", r); proc.kill(); });
  }
});
