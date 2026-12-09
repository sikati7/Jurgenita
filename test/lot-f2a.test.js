// Lot F2a (D5) — réponses aux avis Google liées à la marque active.
// L'établissement Google vient de la marque active (ses accès, ou le .env
// UNIQUEMENT s'il lui est associé par JURGENITA_ENV_MARQUE, V-03). Jamais de
// valeur par défaut tirée de la variable d'environnement brute.
// Serveurs réels sur des dossiers temporaires ; Google simulé DANS le serveur
// (tout autre hôte échoue) ; données fictives. Aucun appel réel.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { ouvrirSession, lancerServeur } from "./aide-session.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "jurgenita-f2a-"));
const LOC_ENV = "accounts/111/locations/222"; // établissement fictif du .env
const LOC_KORA = "accounts/111/locations/333"; // établissement fictif de kora (ses accès)
const LOC_AUTRE = "accounts/111/locations/999"; // même compte, autre établissement
const avis = (loc, id = "r1") => `${loc}/reviews/${id}`;

// Faux Google préchargé dans le serveur : chaque appel est noté.
const FAUX_API = `data:text/javascript,${encodeURIComponent(`
import fs from "node:fs";
const reel = globalThis.fetch;
globalThis.fetch = async (url, options = {}) => {
  const u = new URL(String(url));
  if (u.hostname === "127.0.0.1" || u.hostname === "localhost") return reel(url, options);
  fs.appendFileSync(process.env.F2A_APPELS, JSON.stringify({ method: options.method || "GET", hote: u.hostname, chemin: u.pathname }) + "\\n");
  if (u.hostname === "oauth2.googleapis.com") return new Response(JSON.stringify({ access_token: "faux-acces", expires_in: 3600 }), { status: 200 });
  if (u.hostname === "mybusiness.googleapis.com") return new Response(JSON.stringify({ comment: "ok" }), { status: 200 });
  throw new Error("appel réseau inattendu : " + u.hostname);
};`)}`;

const serveurs = [];
async function demarrer(nom, { envMarque, scope = "https://www.googleapis.com/auth/business.manage" }) {
  const dir = path.join(tmp, nom);
  const secrets = path.join(dir, "secrets");
  fs.mkdirSync(secrets, { recursive: true });
  fs.writeFileSync(path.join(secrets, "google-token.json"), JSON.stringify({ refresh_token: "faux-rafraichissement-f2a", scope }));
  const journal = path.join(dir, "appels.jsonl");
  const proc = lancerServeur(process.execPath, ["--import", FAUX_API, "server.js"], {
    cwd: root,
    env: {
      ...process.env, PORT: "0", JURGENITA_DEMO: "1", JURGENITA_NO_SCHEDULER: "1",
      JURGENITA_RUNTIME_DIR: path.join(dir, "runtime"), JURGENITA_SECRETS_DIR: secrets, JURGENITA_SECRETS_BACKUP_DIR: path.join(dir, "sd"),
      JURGENITA_ENV_MARQUE: envMarque,
      GOOGLE_CLIENT_ID: "faux-client.apps.googleusercontent.com", GOOGLE_CLIENT_SECRET: "faux-secret-f2a", GOOGLE_BUSINESS_LOCATION: LOC_ENV,
      META_ACCESS_TOKEN: "", TELEGRAM_BOT_TOKEN: "", TIKTOK_ACCESS_TOKEN: "", LINKEDIN_ACCESS_TOKEN: "", ANTHROPIC_API_KEY: "",
      F2A_APPELS: journal,
    },
  });
  serveurs.push(proc);
  let sortie = "";
  const url = await new Promise((resolve, reject) => {
    proc.stdout.on("data", (c) => { sortie += c; const m = String(sortie).match(/http:\/\/[\d.]+:(\d+)/); if (m) resolve(`http://127.0.0.1:${m[1]}`); });
    proc.stderr.on("data", (c) => { sortie += c; });
    proc.on("exit", (code) => reject(new Error(`arrêt (code ${code}) : ${sortie}`)));
  });
  const cookie = await ouvrirSession(url, secrets);
  const appel = async (chemin, corps, { marque, method = "POST", headers = {} } = {}) => {
    const res = await fetch(`${url}${chemin}`, {
      method,
      headers: { "x-jurgenita": "1", cookie, "content-type": "application/json", ...(marque ? { "x-marque": marque } : {}), ...headers },
      body: corps === undefined ? undefined : JSON.stringify(corps),
    });
    const texte = await res.text();
    let json = null;
    try { json = JSON.parse(texte); } catch { /* texte brut */ }
    return { status: res.status, body: json, texte };
  };
  const appels = () => (fs.existsSync(journal) ? fs.readFileSync(journal, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []);
  const reponses = () => appels().filter((a) => a.hote === "mybusiness.googleapis.com").map((a) => `${a.method} ${a.chemin}`);
  const repondre = (ref, marque, extra = {}) => appel("/api/community/publish", { reseau: "google", ref, message: "Merci pour votre avis" }, { marque, ...extra });
  return { url, appel, appels, reponses, repondre };
}

let A; // .env associé à resto-afrik ; kora a son propre établissement dans ses accès
let B; // .env NON associé (JURGENITA_ENV_MARQUE vide)
let C; // Google connecté sans l'autorisation « avis » (business.manage)

before(async () => {
  [A, B, C] = await Promise.all([
    demarrer("a", { envMarque: "resto-afrik" }),
    demarrer("b", { envMarque: "" }),
    demarrer("c", { envMarque: "resto-afrik", scope: "https://www.googleapis.com/auth/gmail.readonly" }),
  ]);
  // Établissement de kora enregistré dans ses accès (fictif).
  assert.equal((await A.appel("/api/brand/connexions", { google_business_location: LOC_KORA }, { marque: "kora", method: "PUT" })).status, 200);
  assert.equal((await B.appel("/api/brand/connexions", { google_business_location: LOC_KORA }, { marque: "kora", method: "PUT" })).status, 200);
});

after(async () => {
  await Promise.all(serveurs.map((proc) => new Promise((r) => { if (proc.exitCode !== null) return r(); proc.on("exit", r); proc.kill(); })));
  fs.rmSync(tmp, { recursive: true, force: true });
});

// Refus 400 avec un message explicite, et AUCUN appel vers Google (ni jeton, ni réponse).
async function refusSansAppel(S, ref, marque, motif) {
  const avant = S.appels().length;
  const r = await S.repondre(ref, marque);
  assert.equal(r.status, 400, `${marque} ${ref} → ${r.status} ${r.texte}`);
  if (motif) assert.match(r.body?.error || r.texte, motif);
  assert.match(r.body?.error || r.texte, /rien n'a été envoyé/);
  assert.deepEqual(S.appels().slice(avant), [], "aucun appel vers Google");
  return r;
}

// ---------------------------------------------------------------------------
// Fonctions de contrôle (sans serveur)
// ---------------------------------------------------------------------------
test("F2a nomAvisValide : établissement obligatoire, jamais la variable d'environnement par défaut", async () => {
  const { nomAvisValide, emplacementGoogleValide } = await import("../src/entrees.js");
  const ancien = process.env.GOOGLE_BUSINESS_LOCATION;
  process.env.GOOGLE_BUSINESS_LOCATION = LOC_ENV;
  try {
    assert.equal(nomAvisValide(avis(LOC_ENV)), false, "sans établissement fourni : refus, même si le .env est défini");
    assert.equal(nomAvisValide(avis(LOC_ENV), undefined), false);
    assert.equal(nomAvisValide(avis(LOC_ENV), ""), false);
    assert.equal(nomAvisValide(avis(LOC_ENV), LOC_ENV), true);
    assert.equal(nomAvisValide(avis(LOC_KORA), LOC_ENV), false, "avis d'un autre établissement");
    assert.equal(nomAvisValide(avis("accounts/111/locations/2222"), "accounts/111/locations/222"), false, "préfixe sans séparateur");
    for (const loc of ["accounts/111", "accounts/111/locations/222/", "accounts/111/locations/222/reviews/r1", "accounts/1/locations/2?x", "x/accounts/1/locations/2", 42, null, {}]) {
      assert.equal(emplacementGoogleValide(loc), false, JSON.stringify(loc));
    }
    // Établissement mal formé : invérifiable, donc refusé même si le préfixe correspond.
    assert.equal(nomAvisValide("accounts/1/locations/2/reviews/r1", "accounts/1/locations"), false);
  } finally {
    if (ancien === undefined) delete process.env.GOOGLE_BUSINESS_LOCATION; else process.env.GOOGLE_BUSINESS_LOCATION = ancien;
  }
});

test("F2a replyReview : sans établissement de la marque, refus 400 sans aucun appel réseau", async () => {
  // Connecteur importé avec des dossiers temporaires et un fetch simulé ;
  // les variables d'environnement sont rétablies à la fin, même en cas d'échec.
  const ENV_TEST = {
    JURGENITA_SECRETS_DIR: path.join(tmp, "unite", "secrets"), JURGENITA_RUNTIME_DIR: path.join(tmp, "unite", "runtime"),
    JURGENITA_SECRETS_BACKUP_DIR: path.join(tmp, "unite", "sd"), GOOGLE_BUSINESS_LOCATION: LOC_ENV,
  };
  const sauvegarde = Object.fromEntries(Object.keys(ENV_TEST).map((k) => [k, process.env[k]]));
  const reel = globalThis.fetch;
  const appels = [];
  try {
    Object.assign(process.env, ENV_TEST);
    globalThis.fetch = async (u) => { appels.push(String(u)); throw new Error("aucun appel attendu"); };
    const google = await import("../src/connectors/google.js");
    for (const args of [[undefined, avis(LOC_ENV), "Merci"], ["", avis(LOC_ENV), "Merci"], [LOC_KORA, avis(LOC_ENV), "Merci"], [avis(LOC_ENV), "Merci"]]) {
      await assert.rejects(google.replyReview(...args), (e) => e.status === 400 && /rien n'a été envoyé/.test(e.message), JSON.stringify(args));
    }
    assert.deepEqual(appels, [], "aucun appel réseau");
  } finally {
    globalThis.fetch = reel;
    for (const [k, v] of Object.entries(sauvegarde)) {
      if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
  }
});

// ---------------------------------------------------------------------------
// Route /api/community/publish (serveur réel, Google simulé)
// ---------------------------------------------------------------------------
test("F2a (1) marque avec établissement dans ses accès : réponse publiée sur SON établissement", async () => {
  const avant = A.reponses().length;
  const r = await A.repondre(avis(LOC_KORA, "k1"), "kora");
  assert.equal(r.status, 200, r.texte);
  assert.deepEqual(A.reponses().slice(avant), [`PUT /v4/${avis(LOC_KORA, "k1")}/reply`]);
});

test("F2a (7) marque associée au .env (V-03) : réponse autorisée sur l'établissement du .env", async () => {
  const avant = A.reponses().length;
  const r = await A.repondre(avis(LOC_ENV, "e1"), "resto-afrik");
  assert.equal(r.status, 200, r.texte);
  // Marque par défaut (sans en-tête) : même résultat, toujours via la marque résolue.
  assert.equal((await A.repondre(avis(LOC_ENV, "e2"))).status, 200);
  assert.deepEqual(A.reponses().slice(avant), [`PUT /v4/${avis(LOC_ENV, "e1")}/reply`, `PUT /v4/${avis(LOC_ENV, "e2")}/reply`]);
});

test("F2a (2) une marque ne répond jamais à un avis de l'établissement d'une autre marque", async () => {
  await refusSansAppel(A, avis(LOC_ENV), "kora", /n'appartient pas à l'établissement Google de cette marque/);
  await refusSansAppel(A, avis(LOC_KORA), "resto-afrik", /n'appartient pas à l'établissement Google de cette marque/);
});

test("F2a (5) avis d'un autre établissement (même compte) ou référence détournée : refus", async () => {
  for (const ref of [avis(LOC_AUTRE), avis("accounts/999/locations/333"), `${LOC_KORA}/reviews/../../locations/222/reviews/r1`, `${LOC_KORA}/reviews/r1?x=`, `${LOC_KORA}`]) {
    await refusSansAppel(A, ref, "kora");
  }
});

test("F2a (3) variable d'environnement non associée à une marque : jamais utilisée", async () => {
  // resto-afrik (marque par défaut) n'a pas d'établissement à elle : le .env brut ne la remplace pas.
  await refusSansAppel(B, avis(LOC_ENV), "resto-afrik", /Aucun établissement Google n'est configuré pour cette marque/);
  await refusSansAppel(B, avis(LOC_ENV), undefined, /Aucun établissement Google n'est configuré pour cette marque/);
  // kora, avec son établissement, ne peut pas répondre à celui du .env…
  await refusSansAppel(B, avis(LOC_ENV), "kora", /n'appartient pas/);
  // …mais reste libre de répondre sur le sien.
  const avant = B.reponses().length;
  assert.equal((await B.repondre(avis(LOC_KORA, "k2"), "kora")).status, 200);
  assert.deepEqual(B.reponses().slice(avant), [`PUT /v4/${avis(LOC_KORA, "k2")}/reply`]);
});

test("F2a (4) marque sans établissement configuré : refus explicite", async () => {
  const cree = await A.appel("/api/brands", { nom: "Marque sans avis F2a" });
  assert.equal(cree.status, 200, cree.texte);
  const id = cree.body.id;
  await refusSansAppel(A, avis(LOC_ENV), id, /Aucun établissement Google n'est configuré pour cette marque/);
  await refusSansAppel(A, avis(LOC_KORA), id, /Aucun établissement Google n'est configuré pour cette marque/);
});

test("F2a établissement mal formé dans les accès de la marque : invérifiable, refus", async () => {
  const cree = await A.appel("/api/brands", { nom: "Marque mal formee F2a" });
  const id = cree.body.id;
  assert.equal((await A.appel("/api/brand/connexions", { google_business_location: "accounts/111/locations/333/../222" }, { marque: id, method: "PUT" })).status, 200);
  await refusSansAppel(A, "accounts/111/locations/333/../222/reviews/r1", id, /mal formé/);
  await refusSansAppel(A, avis(LOC_ENV), id, /mal formé/);
});

test("F2a marque inconnue : 404, aucun appel", async () => {
  const avant = A.appels().length;
  assert.equal((await A.repondre(avis(LOC_ENV), "marque-inexistante")).status, 404);
  assert.deepEqual(A.appels().slice(avant), []);
});

test("F2a (8) session, CSRF et autorisation Google toujours exigées avant tout appel", async () => {
  const avant = A.appels().length;
  const corps = JSON.stringify({ reseau: "google", ref: avis(LOC_ENV), message: "Merci" });
  // Sans session.
  const sansSession = await fetch(`${A.url}/api/community/publish`, { method: "POST", headers: { "x-jurgenita": "1", "content-type": "application/json" }, body: corps });
  assert.equal(sansSession.status, 401);
  // Requête d'un autre site (CSRF), même avec la session.
  const autreSite = await A.repondre(avis(LOC_ENV), "resto-afrik", { headers: { origin: "https://attaquant.example", "sec-fetch-site": "cross-site" } });
  assert.equal(autreSite.status, 403, autreSite.texte);
  assert.deepEqual(A.appels().slice(avant), [], "aucun appel vers Google");
  // Google connecté sans l'autorisation « avis » : refus, même pour la marque associée.
  const avantC = C.appels().length;
  const r = await C.repondre(avis(LOC_ENV), "resto-afrik");
  assert.equal(r.status, 400);
  assert.match(r.body?.error || r.texte, /Avis Google non connectés/);
  assert.deepEqual(C.appels().slice(avantC), []);
});
