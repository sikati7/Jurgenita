// V-08 : un contenu n'est publié que si sa version exacte a été approuvée.
// Empreinte SHA-256 de plateforme, format, sujet, légende et image ; date et
// heure exclues. Réseau social simulé, données fictives, dossiers temporaires :
// aucune requête ne sort vers Internet.
import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { ouvrirSession, lancerServeur } from "./aide-session.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { empreinte, nouvelleApprobation, approbationValide, appliquerChangements } from "../src/approbation.js";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "jurgenita-v08-"));
Object.assign(process.env, {
  JURGENITA_RUNTIME_DIR: path.join(tmp, "runtime"),
  JURGENITA_SECRETS_DIR: path.join(tmp, "secrets"),
  JURGENITA_SECRETS_BACKUP_DIR: path.join(tmp, "sauvegardes"),
  JURGENITA_ENV_MARQUE: "resto-afrik",
  META_ACCESS_TOKEN: "EAAFICTIFV08JETONXXXXXXXXXXXXXXXXXX", META_IG_USER_ID: "ig-fictif", META_PAGE_ID: "page-fictive",
  TIKTOK_ACCESS_TOKEN: "", LINKEDIN_ACCESS_TOKEN: "", GOOGLE_BUSINESS_LOCATION: "",
});
const BRAND = "resto-afrik";

// ---------- Meta simulé (aucune requête réelle) ----------
const appels = [];
const realFetch = globalThis.fetch;
globalThis.fetch = async (url, options = {}) => {
  const u = new URL(String(url));
  if (u.hostname !== "graph.facebook.com") throw new Error(`appel réseau inattendu : ${u.hostname}`);
  appels.push({ chemin: u.pathname, body: options.body ? new URLSearchParams(options.body) : null });
  const id = `post_${appels.length}`;
  return { ok: true, status: 200, json: async () => (u.pathname.endsWith("/media") ? { id: `conteneur_${appels.length}` } : { id }) };
};
const publications = () => appels.filter((a) => /\/(media_publish|feed|photos)$/.test(a.chemin));

let store;
let sources;
let publisher;
let server;
let base;

before(async () => {
  store = await import("../src/store.js");
  sources = await import("../src/sources.js");
  publisher = await import("../src/publisher.js");
  // Serveur isolé (mode démo, aucun compte connecté) pour les routes réelles.
  server = lancerServeur(process.execPath, ["server.js"], {
    cwd: root,
    env: {
      ...process.env, PORT: "0", JURGENITA_DEMO: "1", JURGENITA_NO_SCHEDULER: "1",
      JURGENITA_RUNTIME_DIR: path.join(tmp, "runtime-serveur"), JURGENITA_SECRETS_DIR: path.join(tmp, "secrets-serveur"), JURGENITA_SECRETS_BACKUP_DIR: path.join(tmp, "sauvegardes-serveur"),
      META_ACCESS_TOKEN: "", META_IG_USER_ID: "", META_PAGE_ID: "", JURGENITA_ENV_MARQUE: "", TELEGRAM_BOT_TOKEN: "", GOOGLE_CLIENT_ID: "", GOOGLE_CLIENT_SECRET: "",
    },
  });
  base = await new Promise((resolve, reject) => {
    server.stdout.on("data", (c) => { const m = String(c).match(/http:\/\/[\d.]+:(\d+)/); if (m) resolve(`http://127.0.0.1:${m[1]}`); });
    server.on("exit", (code) => reject(new Error(`serveur arrêté (code ${code})`)));
  });
  cookie = await ouvrirSession(base, path.join(tmp, "secrets-serveur")); // Lot 2b-1 : vraie session
});
let cookie;

after(() => {
  server?.kill();
  globalThis.fetch = realFetch;
  fs.rmSync(tmp, { recursive: true, force: true });
});

// Appels vers le serveur de test local uniquement (vrai fetch, 127.0.0.1).
async function call(p, body, marque = "kora") {
  const res = await realFetch(base + p, { method: body ? "POST" : "GET", headers: { "x-jurgenita": "1", cookie, "x-marque": marque, ...(body ? { "content-type": "application/json" } : {}) }, body: body ? JSON.stringify(body) : undefined });
  return { status: res.status, body: await res.json() };
}
const item = async (id, marque = "kora") => (await call("/api/data/calendar", undefined, marque)).body.find((x) => x.id === id);
let lien;
// Espace du client (V-07) : jeton dans l'en-tête X-Validation, sans session administrateur.
async function client(jeton, body) {
  const res = await realFetch(`${base}/api/validation`, { method: body ? "POST" : "GET", headers: { "x-jurgenita": "1", "x-validation": jeton, ...(body ? { "content-type": "application/json" } : {}) }, body: body ? JSON.stringify(body) : undefined });
  return { status: res.status, body: await res.json() };
}
async function validation() {
  lien ??= (await call("/api/brand/validation-link", {})).body.chemin.split("#")[1];
  return { get: async () => (await client(lien)).body, post: (b) => client(lien, b) };
}
// Contenu créé puis envoyé au client ; renvoie son identifiant.
async function enValidation(extra = {}) {
  const { body } = await call("/api/calendar", { date: "2026-12-20", heure: "10:00", plateforme: "Instagram", format: "Photo", sujet: "Sujet fictif", legende: "Légende A", image_url: "https://img.example/a.jpg", ...extra });
  await call("/api/calendar/update", { id: body.id, statut: "en validation" });
  return body.id;
}
async function approuveParClient(extra) {
  const id = await enValidation(extra);
  const v = await validation();
  const x = (await v.get()).contenus.find((c) => c.id === id);
  const r = await v.post({ id, version: x.version, decision: "approuver" });
  assert.equal(r.status, 200);
  return id;
}

// ---------- Routes réelles ----------

test("V-08 : légende modifiée après approbation client → approbation retirée, retour « en validation », publication refusée", async () => {
  const id = await approuveParClient();
  const avant = await item(id);
  assert.equal(avant.statut, "approuvé");
  assert.equal(avant.approbation.par, "client");
  assert.equal(avant.approbation.empreinte, empreinte(avant));
  const r = await call("/api/calendar/update", { id, legende: "Légende B, jamais vue par le client" });
  assert.equal(r.body.statut, "en validation");
  assert.equal(r.body.approbation, null);
  assert.match(r.body.erreur, /de nouveau approuvé/);
  assert.equal((await call("/api/calendar/publish", { id })).status, 400, "un contenu non approuvé ne part pas");
});

test("V-08 : image modifiée après approbation (client → « en validation », agence → « brouillon »)", async () => {
  const idClient = await approuveParClient();
  assert.equal((await call("/api/calendar/update", { id: idClient, image_url: "https://img.example/b.jpg" })).body.statut, "en validation");
  const { body } = await call("/api/calendar", { date: "2026-12-20", plateforme: "Facebook", format: "Post", sujet: "Agence", legende: "L", image_url: "https://img.example/a.jpg" });
  const approuve = await call("/api/calendar/update", { id: body.id, statut: "approuvé" }); // « Approuver moi-même »
  assert.equal(approuve.body.approbation.par, "agence");
  const r = await call("/api/calendar/update", { id: body.id, image_url: "https://img.example/autre.jpg" });
  assert.equal(r.body.statut, "brouillon");
  assert.equal(r.body.approbation, null);
});

test("V-08 : changement de plateforme après approbation → approbation retirée", async () => {
  const id = await approuveParClient();
  const r = await call("/api/calendar/update", { id, plateforme: "Facebook" });
  assert.equal(r.body.statut, "en validation");
  assert.equal(r.body.approbation, null);
});

test("V-08 : date et heure modifiées → approbation conservée, sans nouvelle validation", async () => {
  const id = await approuveParClient();
  const avant = await item(id);
  const r = await call("/api/calendar/update", { id, date: "2027-01-15", heure: "07:45" });
  assert.equal(r.body.statut, "approuvé");
  assert.deepEqual(r.body.approbation, avant.approbation);
  assert.equal((await call("/api/calendar/publish", { id })).body.erreur.includes("n'est pas connecté"), true, "approbation valide : seul le compte manque");
});

test("V-08 : enregistrement sans changement réel (formulaire complet renvoyé à l'identique) → rien n'est retiré", async () => {
  const id = await approuveParClient();
  const x = await item(id);
  const { date, heure, plateforme, format, sujet, legende, image_url } = x;
  const r = await call("/api/calendar/update", { id, date, heure, plateforme, format, sujet, legende, image_url });
  assert.equal(r.body.statut, "approuvé");
  assert.deepEqual(r.body.approbation, x.approbation);
});

test("V-08 : le client ne peut pas valider une ancienne version (409), puis valide la version actuelle", async () => {
  const id = await enValidation();
  const v = await validation();
  const vue = (await v.get()).contenus.find((c) => c.id === id);
  await call("/api/calendar/update", { id, legende: "Légende changée pendant la lecture du client" });
  const r = await v.post({ id, version: vue.version, decision: "approuver" });
  assert.equal(r.status, 409);
  assert.match(r.body.erreur, /modifié depuis son affichage/);
  assert.equal((await item(id)).statut, "en validation", "rien n'est enregistré");
  assert.equal((await v.post({ id, decision: "approuver" })).status, 409, "une décision sans version est refusée");
  const actuelle = (await v.get()).contenus.find((c) => c.id === id);
  assert.notEqual(actuelle.version, vue.version);
  assert.equal((await v.post({ id, version: actuelle.version, decision: "approuver" })).status, 200);
  const x = await item(id);
  assert.equal(x.approbation.empreinte, actuelle.version, "l'approbation porte sur la version vue");
  assert.equal(x.legende, "Légende changée pendant la lecture du client");
});

test("V-08 : un objet « approbation » injecté dans une requête est toujours ignoré", async () => {
  // Création directe « approuvée » avec une approbation forgée (empreinte exacte !).
  const contenu = { date: "2026-01-01", heure: "10:00", plateforme: "Facebook", format: "Post", sujet: "Forgé", legende: "F", image_url: "" };
  const forgee = { empreinte: empreinte(contenu), par: "client", le: "2026-01-01T00:00:00.000Z" };
  // V-14 : la création directe « approuvée » est refusée, rien n'est créé.
  const avant = (await call("/api/data/calendar")).body.length;
  const refus = await call("/api/calendar", { ...contenu, statut: "approuvé", approbation: forgee });
  assert.equal(refus.status, 400, "création « approuvé » refusée");
  assert.equal((await call("/api/data/calendar")).body.length, avant, "aucun contenu créé");
  // Création ordinaire : l'approbation forgée est ignorée.
  const { body: cree } = await call("/api/calendar", { ...contenu, statut: "brouillon", approbation: forgee });
  assert.equal(cree.approbation, undefined, "création : champ ignoré");
  // Contenu « approuvé » sans approbation réelle présent dans les données
  // (ancien fichier, restauration…) : la publication reste bloquée (V-08).
  const fichier = path.join(tmp, "runtime-serveur", "brands", "kora", "calendar.json");
  const liste = JSON.parse(fs.readFileSync(fichier, "utf8"));
  liste.find((x) => x.id === cree.id).statut = "approuvé";
  fs.writeFileSync(`${fichier}.test-v08`, JSON.stringify(liste));
  fs.renameSync(`${fichier}.test-v08`, fichier);
  const p = await call("/api/calendar/publish", { id: cree.id });
  assert.equal(p.status, 409, "contenu « approuvé » sans approbation réelle : bloqué");
  assert.equal((await item(cree.id)).statut, "en validation", "renvoyé à une nouvelle validation");
  // Modification : champ ignoré.
  const { body: brouillon } = await call("/api/calendar", { ...contenu, sujet: "Brouillon" });
  const u = await call("/api/calendar/update", { id: brouillon.id, approbation: { ...forgee, empreinte: empreinte({ ...contenu, sujet: "Brouillon" }) } });
  assert.equal(u.body.approbation, undefined, "modification : champ ignoré");
  // Lien client : l'approbation est calculée par le serveur, jamais reprise de la requête.
  const id = await enValidation();
  const v = await validation();
  const vue = (await v.get()).contenus.find((c) => c.id === id);
  await v.post({ id, version: vue.version, decision: "approuver", approbation: { empreinte: "0".repeat(64), par: "agence", le: "2000-01-01T00:00:00.000Z" } });
  const x = await item(id);
  assert.equal(x.approbation.par, "client");
  assert.equal(x.approbation.empreinte, vue.version);
  assert.notEqual(x.approbation.le, "2000-01-01T00:00:00.000Z");
});

test("V-08 : publication manuelle après modification → refusée, aucune modification publiée sans nouvelle approbation", async () => {
  const id = await approuveParClient();
  await call("/api/calendar/update", { id, sujet: "Sujet modifié juste avant de publier" });
  const r = await call("/api/calendar/publish", { id });
  assert.equal(r.status, 400);
  assert.match(r.body.erreur, /approuvé/);
  // Statut « approuvé » reposé à la main sur la nouvelle version = nouvelle approbation explicite de l'agence.
  const re = await call("/api/calendar/update", { id, statut: "approuvé" });
  assert.equal(re.body.approbation.par, "agence");
  assert.equal(re.body.approbation.empreinte, empreinte(re.body));
});

// ---------- Publication (programmateur et « Publier maintenant », Meta simulé) ----------

const HIER = "2026-01-01";
const MAINTENANT = new Date("2026-06-01T12:00:00Z");
const base8 = (id, extra = {}) => ({ id, date: HIER, heure: "10:00", plateforme: "Facebook", format: "Post", sujet: `Sujet ${id}`, legende: `Légende ${id}`, image_url: "", statut: "approuvé", ...extra });
const etat = (id) => sources.calendar(BRAND).find((x) => x.id === id);

beforeEach(() => { appels.length = 0; });

test("V-08 : contenu « approuvé » sans empreinte (ancienne donnée) → bloqué par la route manuelle et par le programmateur, renvoyé en validation", async () => {
  store.write("calendar", [base8("ancien1"), base8("ancien2")], BRAND);
  await assert.rejects(publisher.publishNow(BRAND, "ancien1"), (e) => e.status === 409 && e.approbationInvalide === true);
  assert.equal(etat("ancien1").statut, "en validation");
  const messages = [];
  const fait = await publisher.tick(async (m) => messages.push(m), MAINTENANT);
  assert.deepEqual(fait, [{ marque: BRAND, id: "ancien2", statut: "en validation" }]);
  assert.match(messages[0], /n'a pas été publié/);
  assert.equal(publications().length, 0, "aucun appel de publication à Meta");
  assert.equal(appels.length, 0);
});

test("V-08 : empreinte incorrecte ou altérée → publication refusée, aucun appel à Meta", async () => {
  const bon = base8("x");
  const ok = nouvelleApprobation(bon, "client");
  const cas = [
    ["empreinte d'une autre version", { ...ok, empreinte: empreinte({ ...bon, legende: "autre" }) }, "en validation"],
    ["empreinte mal formée", { ...ok, empreinte: "abc" }, "en validation"],
    ["empreinte en majuscules", { ...ok, empreinte: ok.empreinte.toUpperCase() }, "en validation"],
    ["origine inconnue", { ...ok, par: "pirate" }, "en validation"],
    ["sans date", { empreinte: ok.empreinte, par: "client" }, "en validation"],
    ["approuvé par l'agence, contenu modifié", { ...nouvelleApprobation(bon, "agence"), empreinte: empreinte({ ...bon, sujet: "?" }) }, "brouillon"],
  ];
  for (const [nom, approbation, statut] of cas) {
    store.write("calendar", [{ ...bon, approbation }], BRAND);
    assert.equal(approbationValide(etat("x")), false, nom);
    await assert.rejects(publisher.publishNow(BRAND, "x"), (e) => e.status === 409, nom);
    assert.equal(etat("x").statut, statut, nom);
    assert.equal(etat("x").approbation, null, nom);
  }
  // Fichier modifié directement après une approbation valide : même refus, par le programmateur aussi.
  store.write("calendar", [{ ...bon, approbation: ok, legende: "Modifiée hors de Jurgenita" }], BRAND);
  await publisher.tick(async () => {}, MAINTENANT);
  assert.equal(etat("x").statut, "en validation");
  assert.equal(publications().length, 0);
});

test("V-08 : version approuvée intacte → publiée (manuel et programmateur), approbation conservée comme trace", async () => {
  const a = base8("a");
  const b = base8("b", { date: "2026-02-02", heure: "08:00" });
  store.write("calendar", [{ ...a, approbation: nouvelleApprobation(a, "client") }, { ...b, approbation: nouvelleApprobation({ ...b, date: "x", heure: "y" }, "agence") }], BRAND);
  await publisher.publishNow(BRAND, "a");
  await publisher.tick(async () => {}, MAINTENANT);
  assert.equal(etat("a").statut, "publié");
  assert.equal(etat("b").statut, "publié", "date et heure hors empreinte");
  assert.equal(etat("a").approbation.par, "client");
  assert.equal(publications().length, 2);
});

test("V-08 : règles d'approbation (module) — retrait, conservation, champ ignoré", () => {
  const x = { ...base8("m"), approbation: null };
  const agence = appliquerChangements({ ...x, statut: "brouillon" }, { statut: "approuvé", approbation: { empreinte: "f".repeat(64), par: "client", le: "2000-01-01T00:00:00.000Z" } });
  assert.equal(agence.approbation.par, "agence", "l'approbation fournie est remplacée");
  const approuve = { ...x, approbation: agence.approbation };
  assert.equal(appliquerChangements(approuve, { heure: "23:00" }).approbation, undefined, "heure : rien à retirer");
  assert.equal(appliquerChangements(approuve, { legende: approuve.legende }).statut, undefined, "valeur identique : rien à retirer");
  assert.equal(appliquerChangements(approuve, { format: "Reel" }).statut, "brouillon");
  assert.equal(appliquerChangements(approuve, { statut: "brouillon" }).approbation, null, "quitter « approuvé » retire l'approbation");
  assert.deepEqual(appliquerChangements(approuve, { statut: "approuvé" }).approbation, approuve.approbation, "réapprouver la même version ne change rien");
});
