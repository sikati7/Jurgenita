// Lot 2b-2a (V-20) : connexion Google liée à la session administrateur.
// Aucun appel réel à Google : le serveur de test reçoit un faux fetch qui
// simule Google et note chaque appel ; tout autre hôte est refusé.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { requete, valeurCookie, ouvrirSession } from "./aide-session.js"; // (fixe aussi XDG_STATE_HOME : marqueurs dans un dossier temporaire)
import * as auth from "../src/auth.js";
import * as etatsOauth from "../src/oauth-states.js";
import * as google from "../src/connectors/google.js";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "jurgenita-lot2b2a-"));
after(() => fs.rmSync(tmp, { recursive: true, force: true }));
const lire = (f) => fs.readFileSync(f, "utf8");

// ===========================================================================
// Unitaires : magasin des connexions, sessions, cookie, scopes
// ===========================================================================
const URI = "http://127.0.0.1:3000/auth/google/callback";
const V = "v".repeat(43);

function cadre({ ttlMs = 10 * 60_000 } = {}) {
  let t = 1_000_000;
  let generation = "g".repeat(32);
  const horloge = { maintenant: () => t, avancer: (ms) => { t += ms; } };
  const sessions = auth.creerSessions({ maintenant: horloge.maintenant, generationCourante: () => generation });
  const etats = etatsOauth.createStateStore({ ttlMs, now: horloge.maintenant, sessionValide: (e) => sessions.valideParEmpreinte(e) });
  const id = sessions.creer();
  const ouvrir = (sid = id) => etats.ouvrir({ verifier: V, session: auth.empreinteSession(sid), redirectUri: URI });
  return { horloge, sessions, etats, id, ouvrir, changerGeneration: () => { generation = "h".repeat(32); } };
}

test("V-20 unitaire : connexion liée — empreintes seulement (ni identifiant de session, ni nonce en clair), state et nonce indépendants", () => {
  const c = cadre();
  const { state, nonce } = c.ouvrir();
  assert.match(state, /^[A-Za-z0-9_-]{43}$/);
  assert.match(nonce, /^[A-Za-z0-9_-]{43}$/);
  assert.notEqual(state, nonce);
  assert.deepEqual(c.etats.consommer(state, { nonce, redirectUri: URI }), { ok: true, verifier: V, redirectUri: URI });
  assert.throws(() => c.etats.ouvrir({ verifier: V, session: c.id, redirectUri: URI }), /session administrateur/, "jamais l'identifiant brut");
  assert.throws(() => c.etats.ouvrir({ verifier: "court", session: auth.empreinteSession(c.id), redirectUri: URI }), /PKCE/);
});

test("V-20 unitaire : chaque condition du retour est vérifiée — cookie absent, autre cookie, session fermée, expirée, nouveau secret, connexion expirée, réutilisée, autre adresse de retour", () => {
  const cas = [
    ["cookie absent", (c, o) => c.etats.consommer(o.state, { nonce: null, redirectUri: URI }), /cookie de connexion absent/],
    ["cookie d'une autre connexion", (c, o) => c.etats.consommer(o.state, { nonce: c.ouvrir().nonce, redirectUri: URI }), /autre connexion/],
    ["cookie mal formé", (c, o) => c.etats.consommer(o.state, { nonce: "x", redirectUri: URI }), /cookie de connexion absent/],
    ["session déconnectée", (c, o) => { c.sessions.supprimer(c.id); return c.etats.consommer(o.state, { nonce: o.nonce, redirectUri: URI }); }, /state inconnu|session/],
    ["session inactive (12 h)", (c, o) => { c.horloge.avancer(12 * 3600_000); return c.etats.consommer(o.state, { nonce: o.nonce, redirectUri: URI }); }, /state inconnu|session|expirée/],
    ["nouveau secret administrateur", (c, o) => { c.changerGeneration(); return c.etats.consommer(o.state, { nonce: o.nonce, redirectUri: URI }); }, /state inconnu|session/],
    ["connexion de plus de 10 minutes", (c, o) => { c.horloge.avancer(10 * 60_000); return c.etats.consommer(o.state, { nonce: o.nonce, redirectUri: URI }); }, /state inconnu|expirée/],
    ["autre adresse de retour", (c, o) => c.etats.consommer(o.state, { nonce: o.nonce, redirectUri: "https://jurgenita.example.test/auth/google/callback" }), /adresse de retour/],
    ["state inconnu", (c, o) => c.etats.consommer(`${o.state}x`, { nonce: o.nonce, redirectUri: URI }), /state inconnu/],
  ];
  for (const [nom, essayer, motif] of cas) {
    const c = cadre();
    const o = c.ouvrir();
    const r = essayer(c, o);
    assert.equal(r.ok, false, nom);
    assert.match(r.motif, motif, nom);
    // Le state présenté est consommé même en cas de refus (un state inventé ne touche pas aux autres).
    if (nom !== "state inconnu") assert.equal(c.etats.consommer(o.state, { nonce: o.nonce, redirectUri: URI }).ok, false, `${nom} : state consommé ou supprimé, jamais réutilisable`);
  }
});

test("V-20 unitaire : session vérifiée par empreinte sans prolonger son activité ; déconnexion → connexions de la session supprimées, celles des autres conservées", () => {
  const c = cadre();
  const autre = c.sessions.creer();
  c.horloge.avancer(11 * 3600_000);
  assert.equal(c.sessions.valideParEmpreinte(auth.empreinteSession(c.id)), true);
  c.horloge.avancer(3600_000);
  assert.equal(c.sessions.valideParEmpreinte(auth.empreinteSession(c.id)), false, "activité non prolongée par la vérification");
  assert.equal(c.sessions.valideParEmpreinte(c.id), false, "un identifiant brut n'est pas une empreinte");
  assert.equal(c.sessions.valideParEmpreinte("0".repeat(64)), false);

  const d = cadre();
  const autreSession = d.sessions.creer();
  const a = d.ouvrir();
  const b = d.ouvrir(autreSession);
  d.etats.supprimerSession(auth.empreinteSession(d.id));
  assert.equal(d.etats.consommer(a.state, { nonce: a.nonce, redirectUri: URI }).ok, false);
  assert.equal(d.etats.consommer(b.state, { nonce: b.nonce, redirectUri: URI }).ok, true, "autre session intacte");
  assert.ok(autre);
});

test("V-20 unitaire : cookie temporaire — HttpOnly, SameSite=Lax, chemin du retour, 10 min, Secure et __Secure- en HTTPS ; effacement", () => {
  assert.equal(etatsOauth.cookieOauth("n", { https: false }), "jurgenita_oauth=n; HttpOnly; SameSite=Lax; Path=/auth/google/callback; Max-Age=600");
  assert.equal(etatsOauth.cookieOauth("n", { https: true }), "__Secure-jurgenita_oauth=n; HttpOnly; SameSite=Lax; Path=/auth/google/callback; Max-Age=600; Secure");
  assert.equal(etatsOauth.cookieOauthEffacement({ https: false }), "jurgenita_oauth=; HttpOnly; SameSite=Lax; Path=/auth/google/callback; Max-Age=0");
  assert.equal(etatsOauth.cookieOauthEffacement({ https: true }), "__Secure-jurgenita_oauth=; HttpOnly; SameSite=Lax; Path=/auth/google/callback; Max-Age=0; Secure");
  assert.throws(() => etatsOauth.createStateStore({ ttlMs: 10 * 60_000 + 1 }), /10 minutes/);
});

test("V-20 unitaire : scopes Google inchangés, PKCE S256 conservé", () => {
  const u = new URL(google.authUrl(URI, "etat", google.nouveauPkce().challenge));
  assert.deepEqual(u.searchParams.get("scope").split(" "), [
    "https://www.googleapis.com/auth/gmail.readonly",
    "https://www.googleapis.com/auth/gmail.compose",
    "https://www.googleapis.com/auth/calendar.readonly",
    "https://www.googleapis.com/auth/business.manage",
  ]);
  assert.equal(u.searchParams.get("code_challenge_method"), "S256");
  assert.equal(u.searchParams.get("redirect_uri"), URI);
});

// ===========================================================================
// Serveur réel, faux Google
// ===========================================================================
// Faux Google : échange de code, rafraîchissement, profil Gmail, révocation.
// Chaque appel est noté (hôte, chemin, paramètres utiles ; jamais de secret réel).
const FAUX_GOOGLE = `data:text/javascript,${encodeURIComponent(`
import fs from "node:fs";
const reel = globalThis.fetch;
const noter = (o) => fs.appendFileSync(process.env.LOT2B2A_APPELS, JSON.stringify(o) + "\\n");
const json = (v, status = 200) => new Response(JSON.stringify(v), { status, headers: { "content-type": "application/json" } });
globalThis.fetch = async (url, options = {}) => {
  const u = new URL(String(url));
  if (u.hostname === "127.0.0.1" || u.hostname === "localhost") return reel(url, options);
  const corps = Object.fromEntries(new URLSearchParams(String(options.body || "")));
  noter({ hote: u.hostname, chemin: u.pathname, grant_type: corps.grant_type, redirect_uri: corps.redirect_uri, verifier: corps.code_verifier, code: corps.code });
  if (u.hostname === "oauth2.googleapis.com" && u.pathname === "/token") {
    if (corps.grant_type === "authorization_code") return json({ access_token: "at-nouveau", refresh_token: "rt-nouveau-" + corps.code, expires_in: 3600, scope: "s" });
    return json({ access_token: "at-ancien", expires_in: 3600 });
  }
  if (u.hostname === "gmail.googleapis.com") {
    const jeton = String(options.headers?.authorization || "");
    return json({ emailAddress: jeton.endsWith("at-nouveau") ? "nouveau@exemple.test" : "ancien@exemple.test" });
  }
  if (u.hostname === "oauth2.googleapis.com" && u.pathname === "/revoke") return json({});
  throw new Error("appel réseau inattendu : " + u.hostname);
};`)}`;

const PROXY = { JURGENITA_URL_PUBLIQUE: "https://jurgenita.example.test", JURGENITA_PROXY_DE_CONFIANCE: "127.0.0.1", JURGENITA_PROXY_PORT: "0" };
const PUBLIQUE = "https://jurgenita.example.test";
const H = { "x-jurgenita": "1" };

function lancer(nom, env = {}) {
  const d = path.join(tmp, nom);
  fs.mkdirSync(d, { recursive: true });
  const s = { d, secrets: path.join(d, "s"), appelsFichier: path.join(d, "appels.jsonl") };
  s.env = {
    ...process.env, PORT: "0", JURGENITA_DEMO: "1", JURGENITA_NO_SCHEDULER: "1", HOST: "",
    JURGENITA_RUNTIME_DIR: path.join(d, "rt"), JURGENITA_SECRETS_DIR: s.secrets, JURGENITA_SECRETS_BACKUP_DIR: path.join(d, "sd"),
    GOOGLE_CLIENT_ID: "faux-client.apps.googleusercontent.com", GOOGLE_CLIENT_SECRET: "faux-secret-2b2a",
    META_ACCESS_TOKEN: "", TELEGRAM_BOT_TOKEN: "", TIKTOK_ACCESS_TOKEN: "", LINKEDIN_ACCESS_TOKEN: "", ANTHROPIC_API_KEY: "",
    JURGENITA_URL_PUBLIQUE: "", JURGENITA_PROXY_DE_CONFIANCE: "", JURGENITA_ALLOWED_HOSTS: "",
    JURGENITA_PROXY_PORT: "", JURGENITA_PROXY_HOST: "", JURGENITA_MARQUEUR_ADMIN: "",
    LOT2B2A_APPELS: s.appelsFichier, ...env,
  };
  const init = spawnSync(process.execPath, ["scripts/admin.mjs", "initialiser"], { cwd: root, env: s.env, encoding: "utf8" });
  assert.equal(init.status, 0, init.stderr);
  const proc = spawn(process.execPath, ["--import", FAUX_GOOGLE, "server.js"], { cwd: root, env: s.env });
  let sortie = "";
  s.fin = new Promise((r) => proc.on("exit", (code) => r(code)));
  s.pret = new Promise((resolve, reject) => {
    proc.stdout.on("data", (c) => { sortie += c; const m = sortie.match(/http:\/\/[\d.]+:(\d+)/); if (m) resolve(`http://127.0.0.1:${m[1]}`); });
    proc.stderr.on("data", (c) => { sortie += c; });
    s.fin.then((code) => reject(new Error(`arrêt (code ${code}) : ${sortie}`)));
  });
  s.proxyPort = s.pret.then(() => Number(sortie.match(/Point d'écoute du reverse proxy : \S+:(\d+)/)?.[1]));
  s.sortie = () => sortie;
  s.proc = proc;
  s.ferme = false;
  proc.on("close", () => { s.ferme = true; }); // flux de sortie entièrement lus
  s.appels = () => (fs.existsSync(s.appelsFichier) ? lire(s.appelsFichier).trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []);
  s.jeton = path.join(s.secrets, "google-token.json");
  s.arreter = () => { if (proc.exitCode === null) proc.kill(); return s.fin; };
  return s;
}

// Attend qu'un motif apparaisse dans la sortie du serveur (stdout + stderr).
// Le journal arrive par un tube, indépendamment de la réponse HTTP : il peut
// être lu juste après elle (course observée en CI, run n° 66). L'attente est
// événementielle : elle se termine dès l'arrivée du motif, échoue après
// `delai` ms ou à l'arrêt du serveur sans le motif, avec la sortie complète.
function attendreSortie(s, motif, delai = 5000) {
  if (motif.test(s.sortie())) return Promise.resolve();
  const echec = (raison) => new assert.AssertionError({ message: `${raison} : ${motif} absent de la sortie du serveur.\nSortie complète :\n${s.sortie()}` });
  if (s.ferme) return Promise.reject(echec("serveur déjà arrêté"));
  return new Promise((resolve, reject) => {
    const { proc } = s;
    let minuteur;
    const nettoyer = () => {
      clearTimeout(minuteur);
      proc.stdout.off("data", verifier);
      proc.stderr.off("data", verifier);
      proc.off("close", ferme);
    };
    // Les écouteurs de lancer() sont inscrits avant : la sortie contient déjà le morceau reçu.
    function verifier() {
      if (motif.test(s.sortie())) { nettoyer(); resolve(); }
    }
    function ferme() {
      nettoyer();
      if (motif.test(s.sortie())) resolve();
      else reject(echec("serveur arrêté"));
    }
    minuteur = setTimeout(() => { nettoyer(); reject(echec(`délai de ${delai} ms dépassé`)); }, delai);
    proc.stdout.on("data", verifier);
    proc.stderr.on("data", verifier);
    proc.on("close", ferme);
  });
}

// Reverse proxy de test (HTTPS terminé « en amont » : Host public et X-Forwarded-Proto: https).
function demarrerProxy(port) {
  const proxy = http.createServer((req, res) => {
    const headers = { ...req.headers, host: "jurgenita.example.test", "x-forwarded-proto": "https", "x-forwarded-for": req.socket.remoteAddress };
    const amont = http.request({ host: "127.0.0.1", port, method: req.method, path: req.url, headers }, (r) => { res.writeHead(r.statusCode, r.headers); r.pipe(res); });
    amont.on("error", () => res.writeHead(502).end());
    req.pipe(amont);
  });
  return new Promise((r) => proxy.listen(0, "127.0.0.1", () => r({ base: `http://127.0.0.1:${proxy.address().port}`, fermer: () => new Promise((f) => proxy.close(f)) })));
}

const setCookies = (r) => [].concat(r.headers["set-cookie"] || []);
const cookieNomme = (r, nom) => setCookies(r).find((c) => c.startsWith(`${nom}=`));

// Lancement d'une connexion Google par une session : state, nonce, adresse de retour.
async function lancerGoogle(base, cookieSession, { https = false } = {}) {
  const r = await requete(base, "GET", "/auth/google", { headers: { cookie: cookieSession } });
  assert.equal(r.status, 302, r.texte);
  const adresse = new URL(r.headers.location);
  const cookie = cookieNomme(r, https ? "__Secure-jurgenita_oauth" : "jurgenita_oauth");
  assert.ok(cookie, "cookie temporaire posé");
  return { reponse: r, adresse, state: adresse.searchParams.get("state"), cookie, nonceCookie: cookie.split(";")[0] };
}
const retour = (base, state, cookie, suite = "&code=code-test") => requete(base, "GET", `/auth/google/callback?state=${state}${suite}`, { headers: { ...(cookie ? { cookie } : {}), "sec-fetch-site": "cross-site" } });
const efface = (r, https = false) => setCookies(r).some((c) => c.startsWith(`${https ? "__Secure-" : ""}jurgenita_oauth=;`) && /Max-Age=0/.test(c) && /Path=\/auth\/google\/callback/.test(c));
const REFUS = /Lien de connexion expiré ou invalide/;

test("serveur V-20 : démarrage sans session → refusé, aucun state ni cookie ; avec session → cookie temporaire conforme, adresse de retour locale", async () => {
  const s = lancer("demarrage");
  try {
    const base = await s.pret;
    for (const cookie of [undefined, "jurgenita_session=inventee-par-un-attaquant-aaaaaaaaaaaaaaaaaaaa"]) {
      const r = await requete(base, "GET", "/auth/google", { headers: cookie ? { cookie } : {} });
      assert.equal(r.status, 302);
      assert.equal(r.headers.location, "/connexion.html", "vers la connexion, jamais vers Google");
      assert.equal(cookieNomme(r, "jurgenita_oauth"), undefined);
    }
    const session = await ouvrirSession(base, s.secrets);
    const g = await lancerGoogle(base, session);
    assert.equal(g.adresse.hostname, "accounts.google.com");
    assert.equal(g.adresse.searchParams.get("redirect_uri"), `${base}/auth/google/callback`, "127.0.0.1 et port réel d'écoute");
    assert.equal(g.adresse.searchParams.get("code_challenge_method"), "S256");
    assert.match(g.cookie, /^jurgenita_oauth=[A-Za-z0-9_-]{43}; HttpOnly; SameSite=Lax; Path=\/auth\/google\/callback; Max-Age=600$/);
    assert.ok(!g.adresse.toString().includes(g.nonceCookie.split("=")[1]), "le nonce ne part jamais vers Google");
    assert.notEqual(g.state, g.nonceCookie.split("=")[1]);
    assert.equal(g.reponse.headers["cache-control"], "no-store");
    // Autre nom local admis (localhost) : l'adresse de retour vient de la configuration, jamais de Host.
    const g2 = await requete(base, "GET", "/auth/google", { headers: { cookie: session, host: `localhost:${new URL(base).port}` } });
    assert.equal(g2.status, 302, g2.texte);
    assert.equal(new URL(g2.headers.location).searchParams.get("redirect_uri"), `${base}/auth/google/callback`);
    assert.deepEqual(s.appels(), [], "aucun appel à Google au démarrage");
  } finally { await s.arreter(); }
});

test("serveur V-20 : retours refusés (sans cookie, cookie d'une autre connexion, state inconnu ou réutilisé, déconnexion, nouveau secret) → message générique, cookie effacé, aucun appel à Google, aucun jeton modifié ni révoqué", async () => {
  const s = lancer("refus");
  try {
    const base = await s.pret;
    // Jeton Google déjà enregistré (autre compte) : il ne doit être ni remplacé ni révoqué par un retour refusé.
    const ancien = JSON.stringify({ refresh_token: "rt-ancien-factice", scope: "s" });
    fs.writeFileSync(s.jeton, ancien, { mode: 0o600 });
    const session = await ouvrirSession(base, s.secrets);
    const essais = [];

    const a = await lancerGoogle(base, session);
    essais.push(["sans cookie", await retour(base, a.state, null)]);
    essais.push(["state déjà consommé (sans cookie)", await retour(base, a.state, a.nonceCookie)]);

    const b = await lancerGoogle(base, session);
    const c = await lancerGoogle(base, session);
    essais.push(["cookie d'une autre connexion", await retour(base, b.state, c.nonceCookie)]);
    essais.push(["state inventé", await retour(base, "fabrique-par-un-attaquant", c.nonceCookie)]);
    essais.push(["cookie inventé", await retour(base, c.state, "jurgenita_oauth=AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA")]);

    // Session déconnectée : ses connexions ne peuvent plus aboutir ; la déconnexion efface aussi le cookie temporaire.
    const session2 = await ouvrirSession(base, s.secrets);
    const d = await lancerGoogle(base, session2);
    const sortie = await requete(base, "POST", "/api/deconnexion", { headers: { ...H, cookie: session2 }, corps: {} });
    assert.ok(efface(sortie), "déconnexion : cookie temporaire effacé");
    essais.push(["session déconnectée", await retour(base, d.state, d.nonceCookie)]);

    // Nouveau secret administrateur (Jurgenita en marche) : toutes les connexions en cours sont refusées.
    const session3 = await ouvrirSession(base, s.secrets);
    const e = await lancerGoogle(base, session3);
    const rotation = spawnSync(process.execPath, ["scripts/admin.mjs", "nouveau-secret"], { cwd: root, env: s.env, encoding: "utf8" });
    assert.equal(rotation.status, 0, rotation.stderr);
    essais.push(["nouveau secret administrateur", await retour(base, e.state, e.nonceCookie)]);

    for (const [nom, r] of essais) {
      assert.equal(r.status, 200, nom);
      assert.match(r.texte, REFUS, nom);
      assert.ok(efface(r), `${nom} : cookie temporaire effacé`);
      assert.equal(r.headers["cache-control"], "no-store", nom);
    }
    assert.deepEqual(s.appels(), [], "aucun appel à Google (ni échange, ni révocation)");
    assert.equal(lire(s.jeton), ancien, "jeton enregistré inchangé");
    await attendreSortie(s, /retour de connexion refusé : cookie de connexion absent/);
    await attendreSortie(s, /retour de connexion refusé : cookie de connexion d'une autre connexion/);
    assert.match(s.sortie(), /retour de connexion refusé : cookie de connexion absent/);
    assert.match(s.sortie(), /retour de connexion refusé : cookie de connexion d'une autre connexion/);
    assert.ok(!s.sortie().includes(a.state) && !s.sortie().includes(c.nonceCookie.split("=")[1]), "ni state ni nonce dans le journal");
  } finally { await s.arreter(); }
});

test("serveur V-20 : retour valide (local) → échange avec le verifier et l'adresse de retour enregistrés, ancien jeton d'un autre compte révoqué APRÈS (Lot 2a), cookie effacé ; réutilisation refusée", async () => {
  const s = lancer("valide-local");
  try {
    const base = await s.pret;
    fs.writeFileSync(s.jeton, JSON.stringify({ refresh_token: "rt-ancien-factice", scope: "s" }), { mode: 0o600 });
    const session = await ouvrirSession(base, s.secrets);
    const g = await lancerGoogle(base, session);
    const r = await retour(base, g.state, g.nonceCookie, "&code=code-a");
    assert.match(r.texte, /Votre compte Google est connecté/);
    assert.ok(efface(r), "cookie effacé après succès");
    const appels = s.appels();
    const echange = appels.find((x) => x.grant_type === "authorization_code");
    assert.equal(echange.redirect_uri, g.adresse.searchParams.get("redirect_uri"), "même adresse de retour qu'au lancement");
    assert.match(echange.verifier, /^[A-Za-z0-9_-]{43}$/);
    assert.equal(echange.code, "code-a");
    assert.equal(JSON.parse(lire(s.jeton)).refresh_token, "rt-nouveau-code-a");
    assert.equal(appels.filter((x) => x.chemin === "/revoke").length, 1, "ancien jeton d'un autre compte révoqué (règles du Lot 2a)");
    assert.ok(appels.findIndex((x) => x.grant_type === "authorization_code") < appels.findIndex((x) => x.chemin === "/revoke"), "échange d'abord");

    const n = s.appels().length;
    const again = await retour(base, g.state, g.nonceCookie, "&code=code-a");
    assert.match(again.texte, REFUS, "state à usage unique");
    assert.equal(s.appels().length, n, "aucun nouvel appel");

    // Échec (Google annulé) avec une connexion valide : cookie effacé aussi.
    const h = await lancerGoogle(base, session);
    const annule = await retour(base, h.state, h.nonceCookie, "&error=access_denied");
    assert.match(annule.texte, /Connexion annulée/);
    assert.ok(efface(annule), "cookie effacé après échec");
    assert.equal(s.appels().length, n);
  } finally { await s.arreter(); }
});

test("serveur V-20 : derrière le reverse proxy — adresse de retour JURGENITA_URL_PUBLIQUE, cookie __Secure- ; retour sur l'autre point d'écoute (autre adresse de retour) refusé ; retour par le proxy accepté", async () => {
  const s = lancer("proxy", PROXY);
  const base = await s.pret;
  const p = await demarrerProxy(await s.proxyPort);
  try {
    const login = await requete(p.base, "POST", "/api/connexion", { headers: H, corps: { secret: (await import("./aide-session.js")).secretAdmin(s.secrets) } });
    assert.equal(login.status, 200, login.texte);
    const session = valeurCookie(login.headers["set-cookie"]);
    assert.match(session, /^__Host-jurgenita_session=/);
    const g = await lancerGoogle(p.base, session, { https: true });
    assert.equal(g.adresse.searchParams.get("redirect_uri"), `${PUBLIQUE}/auth/google/callback`);
    assert.match(g.cookie, /^__Secure-jurgenita_oauth=[A-Za-z0-9_-]{43}; HttpOnly; SameSite=Lax; Path=\/auth\/google\/callback; Max-Age=600; Secure$/);

    // Même connexion, retour sur le point d'écoute local (autre adresse de retour) : refusé, sans appel.
    const nonce = g.nonceCookie.split("=")[1];
    const local = await retour(base, g.state, `jurgenita_oauth=${nonce}`);
    assert.match(local.texte, REFUS);
    assert.deepEqual(s.appels(), []);
    await attendreSortie(s, /retour de connexion refusé : adresse de retour différente/);
    assert.match(s.sortie(), /retour de connexion refusé : adresse de retour différente/);

    // Nouvelle connexion, retour par le proxy : accepté, échange avec l'adresse publique.
    const g2 = await lancerGoogle(p.base, session, { https: true });
    const ok = await retour(p.base, g2.state, g2.nonceCookie, "&code=code-p");
    assert.match(ok.texte, /Votre compte Google est connecté/);
    assert.ok(efface(ok, true), "cookie __Secure- effacé");
    const echange = s.appels().find((x) => x.grant_type === "authorization_code");
    assert.equal(echange.redirect_uri, `${PUBLIQUE}/auth/google/callback`);
  } finally { await p.fermer(); await s.arreter(); }
});
