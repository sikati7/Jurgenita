// Sous-phase corrective de V-08 (revue indépendante, problèmes P-1 à P-4).
// Réseau social simulé, données fictives, dossiers temporaires : aucune requête
// ne sort vers Internet (le navigateur de test bloque tout hôte autre que
// 127.0.0.1).
import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { connecter, cookiePour, secretAdmin, lancerServeur } from "./aide-session.js";
import { createRequire } from "node:module";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";
import { empreinte, nouvelleApprobation, approbationValide, appliquerChangements } from "../src/approbation.js";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "jurgenita-v08c-"));
Object.assign(process.env, {
  JURGENITA_RUNTIME_DIR: path.join(tmp, "runtime"),
  JURGENITA_SECRETS_DIR: path.join(tmp, "secrets"),
  JURGENITA_SECRETS_BACKUP_DIR: path.join(tmp, "sauvegardes"),
  JURGENITA_ENV_MARQUE: "resto-afrik",
  META_ACCESS_TOKEN: "EAAFICTIFV08CJETONXXXXXXXXXXXXXXXXX", META_IG_USER_ID: "ig-fictif", META_PAGE_ID: "page-fictive",
  TIKTOK_ACCESS_TOKEN: "", LINKEDIN_ACCESS_TOKEN: "", GOOGLE_BUSINESS_LOCATION: "",
});
const BRAND = "resto-afrik";

// ---------- Meta simulé (lent, pour ouvrir une fenêtre de concurrence) ----------
const meta = { attente: 0, appels: [] };
const realFetch = globalThis.fetch;
globalThis.fetch = async (url, options = {}) => {
  const u = new URL(String(url));
  if (u.hostname !== "graph.facebook.com") throw new Error(`appel réseau inattendu : ${u.hostname}`);
  meta.appels.push({ chemin: u.pathname, body: options.body ? new URLSearchParams(options.body) : null });
  await new Promise((r) => setTimeout(r, meta.attente));
  return { ok: true, status: 200, json: async () => ({ id: `post_${meta.appels.length}` }) };
};
const publications = () => meta.appels.filter((a) => /\/(media_publish|feed|photos)$/.test(a.chemin));

let store;
let sources;
let publisher;
before(async () => {
  store = await import("../src/store.js");
  sources = await import("../src/sources.js");
  publisher = await import("../src/publisher.js");
});
after(() => {
  globalThis.fetch = realFetch;
  fs.rmSync(tmp, { recursive: true, force: true });
});
beforeEach(() => { Object.assign(meta, { attente: 0, appels: [] }); });

const MAINTENANT = new Date("2026-06-01T12:00:00Z");
const base = (id, extra = {}) => ({ id, date: "2026-01-01", heure: "10:00", plateforme: "Facebook", format: "Post", sujet: `Sujet ${id}`, legende: `Légende ${id}`, image_url: "", statut: "approuvé", ...extra });
const approuve = (x, par = "client") => ({ ...x, approbation: nouvelleApprobation(x, par) });
const lire = () => JSON.parse(fs.readFileSync(path.join(process.env.JURGENITA_RUNTIME_DIR, "brands", BRAND, "calendar.json"), "utf8"));

// ---------- P-1 : état périmé du programmateur ----------

test("P-1 (1) : réapprobation pendant un passage du programmateur → l'approbation valide est conservée, puis publiée", async () => {
  // Course observée en revue : A1 est envoyé (Meta lente) ; pendant ce temps, A2
  // (ancienne donnée sans empreinte) est réapprouvé par l'agence.
  store.write("calendar", [approuve(base("A1")), base("A2")], BRAND);
  meta.attente = 60;
  const passage = publisher.tick(async () => {}, MAINTENANT);
  await new Promise((r) => setTimeout(r, 15));
  sources.updateCalendarItem(BRAND, "A2", appliquerChangements(sources.calendarItem(BRAND, "A2"), { statut: "approuvé" }));
  const approbationA2 = sources.calendarItem(BRAND, "A2").approbation;
  assert.equal(approbationA2.par, "agence");
  await passage;
  const a2 = sources.calendarItem(BRAND, "A2");
  assert.equal(a2.statut, "publié", "A2, réapprouvé, est publié sur son état actuel");
  assert.deepEqual(a2.approbation, approbationA2, "approbation valide jamais effacée par un état ancien");
  assert.equal(publications().length, 2);
});

test("P-1 : contenu publié à la main pendant le passage → jamais remis en validation par le programmateur", async () => {
  store.write("calendar", [approuve(base("B1")), base("B2")], BRAND); // B2 sans empreinte au début du passage
  meta.attente = 60;
  const passage = publisher.tick(async () => {}, MAINTENANT);
  await new Promise((r) => setTimeout(r, 15));
  // Réapprouvé puis publié manuellement pendant le passage.
  sources.updateCalendarItem(BRAND, "B2", appliquerChangements(sources.calendarItem(BRAND, "B2"), { statut: "approuvé" }));
  await publisher.publishNow(BRAND, "B2");
  await passage;
  assert.equal(sources.calendarItem(BRAND, "B2").statut, "publié");
  assert.equal(publications().length, 2, "B2 publié une seule fois");
});

// ---------- P-2 : identifiants dupliqués ----------

test("P-2 (2) : un contenu publié n'est jamais modifié via un doublon d'identifiant", async () => {
  // Ancien calendrier contenant un doublon : X publié (approuvé) et un faux X « approuvé » sans approbation.
  store.write("calendar", [{ ...approuve(base("X")), statut: "publié", post_id: "post_ancien" }, base("X", { legende: "VERSION NON APPROUVÉE" })], BRAND);
  const avant = JSON.stringify(lire());
  const fait = await publisher.tick(async () => {}, MAINTENANT);
  assert.deepEqual(fait, []);
  assert.equal(JSON.stringify(lire()), avant, "programmateur : rien n'est modifié");
  assert.equal(publications().length, 0);
  for (const [nom, op] of [
    ["modification", () => sources.updateCalendarItem(BRAND, "X", { statut: "en validation" })],
    ["suppression", () => sources.removeCalendarItem(BRAND, "X")],
    ["garde-fou V-04", () => publisher.verifierModification(BRAND, "X", { statut: "brouillon" })],
    ["nouvelle publication", () => publisher.prepareRepublication(BRAND, "X")],
    ["vérification", () => publisher.resolveUncertain(BRAND, "X", { publie: true })],
  ]) assert.throws(op, (e) => e.status === 409 && e.doublon === true, nom);
  await assert.rejects(publisher.publishNow(BRAND, "X"), (e) => e.status === 409, "publication refusée");
  assert.equal(sources.updateCalendarItemIf(BRAND, "X", () => true, { statut: "brouillon" }), null);
  assert.equal(JSON.stringify(lire()), avant, "aucune opération n'a touché un contenu");
});

test("P-2 (3) : identifiants fournis par le client ignorés, aucun doublon possible (store)", () => {
  store.write("calendar", [base("existant")], BRAND);
  const a = store.append("calendar", { id: "existant", sujet: "forgé 1" }, BRAND);
  const b = store.append("calendar", { id: "existant", sujet: "forgé 2" }, BRAND);
  const ids = lire().map((x) => x.id);
  assert.notEqual(a.id, "existant");
  assert.notEqual(b.id, "existant");
  assert.equal(new Set(ids).size, ids.length, "identifiants uniques");
});

test("P-3 : logique de l'éditeur (public/edition.js) — seuls les champs modifiés partent, retours à la ligne compris", () => {
  const ctx = {};
  vm.runInNewContext(fs.readFileSync(path.join(root, "public", "edition.js"), "utf8"), ctx);
  const { champsModifies, contenuModifie } = ctx.JurgenitaEdition;
  // Valeurs initiales telles que le navigateur les présente (déjà normalisées :
  // un <input> perd ses retours à la ligne, un <textarea> passe « \r\n » en « \n »).
  const initial = { date: "2026-12-20", heure: "10:00", plateforme: "Instagram", format: "Photo", sujet: "Sujet surdeux lignes", legende: "Ligne 1\nLigne 2", image_url: "https://img.example/a.jpg" };
  assert.deepEqual({ ...champsModifies(initial, { ...initial, date: "2026-12-21" }) }, { date: "2026-12-21" });
  assert.deepEqual({ ...champsModifies(initial, { ...initial, heure: "08:30" }) }, { heure: "08:30" });
  assert.deepEqual({ ...champsModifies(initial, initial) }, {});
  assert.equal(contenuModifie(initial, { ...initial, date: "2027-01-01" }), false, "date seule : contenu inchangé");
  assert.equal(contenuModifie(initial, { ...initial, legende: "Ligne 1\nLigne 2 !" }), true);
  assert.equal(contenuModifie(initial, { ...initial, image_url: "https://img.example/b.jpg" }), true);
});

// ---------- Routes réelles (serveurs isolés, mode démo) ----------

function demarrer(runtime, nom) {
  const server = lancerServeur(process.execPath, ["server.js"], {
    cwd: root,
    env: {
      ...process.env, PORT: "0", JURGENITA_DEMO: "1", JURGENITA_NO_SCHEDULER: "1",
      JURGENITA_RUNTIME_DIR: runtime, JURGENITA_SECRETS_DIR: path.join(tmp, `secrets-${nom}`), JURGENITA_SECRETS_BACKUP_DIR: path.join(tmp, `sauvegardes-${nom}`),
      META_ACCESS_TOKEN: "", META_IG_USER_ID: "", META_PAGE_ID: "", JURGENITA_ENV_MARQUE: "", TELEGRAM_BOT_TOKEN: "", GOOGLE_CLIENT_ID: "", GOOGLE_CLIENT_SECRET: "",
    },
  });
  const url = new Promise((resolve, reject) => {
    server.stdout.on("data", (c) => { const m = String(c).match(/http:\/\/[\d.]+:(\d+)/); if (m) resolve(`http://127.0.0.1:${m[1]}`); });
    server.on("exit", (code) => reject(new Error(`serveur arrêté (code ${code})`)));
  }).then((b) => connecter(b, path.join(tmp, `secrets-${nom}`))); // Lot 2b-1 : vraie session
  return { server, url };
}
const appel = (url) => async (p, body, marque = "kora") => {
  const res = await realFetch(url + p, { method: body ? "POST" : "GET", headers: { "x-jurgenita": "1", cookie: cookiePour(url), "x-marque": marque, ...(body ? { "content-type": "application/json" } : {}) }, body: body ? JSON.stringify(body) : undefined });
  return { status: res.status, body: await res.json() };
};
// Espace du client (V-07) : jeton dans X-Validation, sans session administrateur.
const clientValidation = (url) => async (jeton, body) => {
  const res = await realFetch(`${url}/api/validation`, { method: body ? "POST" : "GET", headers: { "x-jurgenita": "1", "x-validation": jeton, ...(body ? { "content-type": "application/json" } : {}) }, body: body ? JSON.stringify(body) : undefined });
  return { status: res.status, body: await res.json() };
};
const demain = () => { const d = new Date(Date.now() + 86400000); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`; };

test("P-2 (3) : requêtes API forgées avec un identifiant imposé → identifiants générés, aucun doublon, aucune modification d'un autre contenu", async () => {
  const runtime = path.join(tmp, "runtime-p2");
  const { server, url } = demarrer(runtime, "p2");
  try {
    const call = appel(await url);
    const { body: existant } = await call("/api/calendar", { date: demain(), plateforme: "Facebook", format: "Post", sujet: "Existant", legende: "E" });
    const forges = [];
    for (let i = 0; i < 3; i++) forges.push((await call("/api/calendar", { id: existant.id, date: "2026-01-01", plateforme: "Facebook", format: "Post", sujet: `Forgé ${i}`, statut: "brouillon" })).body);
    for (const f of forges) assert.notEqual(f.id, existant.id, "identifiant fourni ignoré");
    const cal = (await call("/api/data/calendar")).body;
    const ids = cal.map((x) => x.id);
    assert.equal(new Set(ids).size, ids.length, "aucun doublon dans le calendrier");
    assert.equal(cal.find((x) => x.id === existant.id).sujet, "Existant", "le contenu existant n'est pas touché");
  } finally {
    server.kill();
  }
});

test("P-2 : calendrier existant avec doublon → modification, suppression et publication refusées (409) par les routes", async () => {
  const runtime = path.join(tmp, "runtime-doublon");
  fs.mkdirSync(path.join(runtime, "brands", "kora"), { recursive: true });
  const publie = { ...approuve(base("D")), statut: "publié", post_id: "post_d" };
  fs.writeFileSync(path.join(runtime, "brands", "kora", "calendar.json"), JSON.stringify([publie, base("D", { legende: "faux" })]));
  const avant = fs.readFileSync(path.join(runtime, "brands", "kora", "calendar.json"), "utf8");
  const { server, url } = demarrer(runtime, "doublon");
  try {
    const call = appel(await url);
    assert.equal((await call("/api/calendar/update", { id: "D", statut: "en validation" })).status, 409);
    assert.equal((await call("/api/calendar/update", { id: "D", legende: "x" })).status, 409);
    assert.equal((await call("/api/calendar/delete", { id: "D" })).status, 409);
    assert.equal((await call("/api/calendar/publish", { id: "D" })).status, 409);
    assert.equal((await call("/api/calendar/republication", { id: "D" })).status, 409);
    assert.equal(fs.readFileSync(path.join(runtime, "brands", "kora", "calendar.json"), "utf8"), avant, "fichier inchangé");
  } finally {
    server.kill();
  }
});

test("(4) décision client « modifier » avec une empreinte périmée → 409, rien n'est enregistré", async () => {
  const runtime = path.join(tmp, "runtime-modifier");
  const { server, url } = demarrer(runtime, "modifier");
  try {
    const call = appel(await url);
    const lien = (await call("/api/brand/validation-link", {})).body.chemin.split("#")[1];
    const { body: c } = await call("/api/calendar", { date: demain(), plateforme: "Instagram", format: "Photo", sujet: "S", legende: "A", image_url: "https://img.example/a.jpg" });
    await call("/api/calendar/update", { id: c.id, statut: "en validation" });
    const vue = (await clientValidation(await url)(lien)).body.contenus.find((x) => x.id === c.id);
    await call("/api/calendar/update", { id: c.id, legende: "B" });
    const r = await clientValidation(await url)(lien, { id: c.id, version: vue.version, decision: "modifier", commentaire: "Sur l'ancienne version" });
    assert.equal(r.status, 409);
    const x = (await call("/api/data/calendar")).body.find((i) => i.id === c.id);
    assert.equal(x.statut, "en validation");
    assert.equal(x.commentaire_client, undefined, "commentaire non enregistré");
  } finally {
    server.kill();
  }
});

test("(5) l'approbation persiste après un redémarrage du serveur", async () => {
  const runtime = path.join(tmp, "runtime-redemarrage");
  let { server, url } = demarrer(runtime, "r1");
  let id;
  let approbation;
  try {
    const call = appel(await url);
    const lien = (await call("/api/brand/validation-link", {})).body.chemin.split("#")[1];
    ({ body: { id } } = await call("/api/calendar", { date: demain(), plateforme: "Facebook", format: "Post", sujet: "Persistance", legende: "P" }));
    await call("/api/calendar/update", { id, statut: "en validation" });
    const vue = (await clientValidation(await url)(lien)).body.contenus.find((x) => x.id === id);
    assert.equal((await clientValidation(await url)(lien, { id, version: vue.version, decision: "approuver" })).status, 200);
    approbation = (await call("/api/data/calendar")).body.find((x) => x.id === id).approbation;
  } finally {
    server.kill();
    await new Promise((r) => server.once("exit", r));
  }
  ({ server, url } = demarrer(runtime, "r2"));
  try {
    const call = appel(await url);
    const x = (await call("/api/data/calendar")).body.find((i) => i.id === id);
    assert.deepEqual(x.approbation, approbation, "approbation relue à l'identique");
    assert.equal(x.statut, "approuvé");
    assert.equal(approbationValide(x), true);
    assert.match((await call("/api/calendar/publish", { id })).body.erreur, /n'est pas connecté/, "approbation acceptée après redémarrage (seul le compte manque)");
  } finally {
    server.kill();
  }
});

test("(6) date ou heure modifiées seules (route) avec \\n et \\r\\n dans les autres champs → approbation et champs conservés à l'octet près", async () => {
  const runtime = path.join(tmp, "runtime-sauts");
  const contenu = { date: demain(), heure: "10:00", plateforme: "Instagram", format: "Photo\nCarré", sujet: "Sujet\nsur deux lignes", legende: "Ligne 1\r\nLigne 2\nLigne 3", image_url: "https://img.example/a.jpg\n" };
  fs.mkdirSync(path.join(runtime, "brands", "kora"), { recursive: true });
  fs.writeFileSync(path.join(runtime, "brands", "kora", "calendar.json"), JSON.stringify([approuve({ id: "S", statut: "approuvé", ...contenu }, "client")]));
  const { server, url } = demarrer(runtime, "sauts");
  try {
    const call = appel(await url);
    const r1 = await call("/api/calendar/update", { id: "S", date: "2027-02-02" });
    const r2 = await call("/api/calendar/update", { id: "S", heure: "07:15" });
    assert.equal(r2.body.statut, "approuvé");
    const x = JSON.parse(fs.readFileSync(path.join(runtime, "brands", "kora", "calendar.json"), "utf8"))[0];
    for (const champ of ["format", "sujet", "legende", "image_url"]) assert.equal(x[champ], contenu[champ], `${champ} intact`);
    assert.equal(approbationValide(x), true);
    assert.equal(r1.body.approbation.empreinte, empreinte(contenu));
  } finally {
    server.kill();
  }
});

// ---------- Interface réelle dans Chromium (si Playwright est disponible) ----------

let playwright = null;
try { playwright = createRequire(import.meta.url)("playwright"); } catch { /* absent : tests d'interface ignorés */ }

test("(6) et (7) interface : date modifiée avec retours à la ligne → approbation conservée ; refus 409 → éditeur rechargé", { skip: playwright ? false : "Playwright absent sur cette machine" }, async () => {
  const runtime = path.join(tmp, "runtime-ui");
  const j = demain();
  const sauts = { id: "UI1", statut: "approuvé", date: j, heure: "10:00", plateforme: "Instagram", format: "Photo", sujet: "Sujet\nsur deux lignes", legende: "Ligne 1\r\nLigne 2", image_url: "https://img.example/a.jpg" };
  const ancien = { id: "UI2", statut: "approuvé", date: j, heure: "11:00", plateforme: "Facebook", format: "Post", sujet: "Ancien approuvé", legende: "Sans empreinte", image_url: "" };
  fs.mkdirSync(path.join(runtime, "brands", "kora"), { recursive: true });
  fs.writeFileSync(path.join(runtime, "brands", "kora", "calendar.json"), JSON.stringify([approuve(sauts, "client"), ancien]));
  const { server, url } = demarrer(runtime, "ui");
  const navigateur = await playwright.chromium.launch();
  try {
    const base8 = await url;
    const page = await navigateur.newPage();
    // Aucune requête hors de la machine (polices Google comprises).
    await page.route("**/*", (route) => (new URL(route.request().url()).hostname === "127.0.0.1" ? route.continue() : route.abort()));
    await page.addInitScript(() => localStorage.setItem("jurgenita.brand", "kora"));
    const dialogues = [];
    page.on("dialog", (d) => { dialogues.push(d.message()); d.accept(); });
    // Lot 2b-1 : connexion par la vraie page de connexion de l'interface.
    await page.goto(base8);
    await page.waitForURL(`${base8}/connexion.html`);
    await page.fill("#secret", secretAdmin(path.join(tmp, "secrets-ui")));
    await page.click("#valider");
    await page.waitForURL(`${base8}/`);
    await page.click('.nav-btn[data-view="calendrier"]');
    // (6) Changer seulement la date d'un contenu approuvé contenant des retours à la ligne.
    await page.locator(".cal-item", { hasText: "sur deux lignes" }).first().click();
    await page.fill('#cal-editor input[type="date"]', "2027-03-03");
    await page.locator("#cal-editor button", { hasText: "Enregistrer" }).click();
    await page.locator(".toast", { hasText: "Contenu enregistré" }).first().waitFor();
    assert.equal(dialogues.length, 0, "aucun avertissement de retrait d'approbation");
    const disque = () => JSON.parse(fs.readFileSync(path.join(runtime, "brands", "kora", "calendar.json"), "utf8"));
    const s1 = disque().find((x) => x.id === "UI1");
    assert.equal(s1.date, "2027-03-03");
    assert.equal(s1.statut, "approuvé");
    assert.equal(s1.sujet, sauts.sujet, "sujet intact (retour à la ligne conservé)");
    assert.equal(s1.legende, sauts.legende, "légende intacte (\\r\\n conservé)");
    assert.equal(approbationValide(s1), true);
    // (7) « Publier maintenant » sur un ancien contenu sans empreinte → 409, rechargement.
    await page.locator(".cal-item", { hasText: "Ancien approuvé" }).first().click();
    await page.locator("#cal-editor button", { hasText: "Publier maintenant" }).click();
    await page.locator(".toast", { hasText: "Nouvelle approbation nécessaire" }).first().waitFor();
    await page.locator("#cal-editor .statut", { hasText: "en validation" }).first().waitFor();
    assert.equal(await page.locator("#cal-editor button", { hasText: "Publier maintenant" }).count(), 0, "plus de bouton « Publier » sur un ancien statut");
    assert.equal(disque().find((x) => x.id === "UI2").statut, "en validation");
  } finally {
    await navigateur.close();
    server.kill();
  }
});
