// V-04 : un même contenu n'est jamais publié deux fois, que la demande vienne
// du programmateur ou du bouton « Publier maintenant » (même fonction, même
// verrou, même état durable). Réseaux sociaux simulés, données fictives,
// dossiers temporaires : aucune requête ne sort vers Internet.
import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { ouvrirSession, lancerServeur } from "./aide-session.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { nouvelleApprobation, appliquerChangements } from "../src/approbation.js";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "jurgenita-v04-"));
const runtimeDir = path.join(tmp, "runtime");
Object.assign(process.env, {
  JURGENITA_RUNTIME_DIR: runtimeDir,
  JURGENITA_SECRETS_DIR: path.join(tmp, "secrets"),
  JURGENITA_SECRETS_BACKUP_DIR: path.join(tmp, "sauvegardes"),
  // Accès fictifs, associés explicitement à resto-afrik (V-03).
  JURGENITA_ENV_MARQUE: "resto-afrik",
  META_ACCESS_TOKEN: "EAAFICTIFV04JETONXXXXXXXXXXXXXXXXXX", META_IG_USER_ID: "ig-fictif", META_PAGE_ID: "page-fictive",
  TIKTOK_ACCESS_TOKEN: "", LINKEDIN_ACCESS_TOKEN: "", GOOGLE_BUSINESS_LOCATION: "",
});
const BRAND = "resto-afrik";

// ---------- Réseau social simulé ----------
// `mode` : "ok" | "refus" (400 clair) | "reseau" (aucune réponse) | "delai"
// (délai dépassé) | "serveur" (500) | "illisible". `attente` : durée de l'appel.
const reseau = { mode: "ok", attente: 0, appels: [] };
let n = 0;
const realFetch = globalThis.fetch;
const reponse = (status, data) => ({ ok: status < 400, status, json: async () => data });
globalThis.fetch = async (url, options = {}) => {
  const u = new URL(String(url));
  if (u.hostname !== "graph.facebook.com") throw new Error(`appel réseau inattendu : ${u.hostname}`);
  reseau.appels.push({ chemin: u.pathname, body: options.body ? new URLSearchParams(options.body) : null });
  await new Promise((r) => setTimeout(r, reseau.attente));
  if (reseau.mode === "reseau") throw new TypeError("fetch failed");
  if (reseau.mode === "delai") throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
  if (reseau.mode === "serveur") return reponse(500, { error: { message: "Erreur interne simulée" } });
  if (reseau.mode === "illisible") return { ok: true, status: 200, json: async () => { throw new SyntaxError("Unexpected token"); } };
  if (reseau.mode === "refus") return reponse(400, { error: { message: "Permissions insuffisantes (simulé)" } });
  if (u.pathname.endsWith("/media")) return reponse(200, { id: `conteneur_${++n}` });
  if (u.pathname.endsWith("/media_publish")) return reponse(200, { id: `ig_post_${++n}` });
  if (u.pathname.endsWith("/feed")) return reponse(200, { id: `fb_post_${++n}` });
  if (u.pathname.endsWith("/photos")) return reponse(200, { id: `photo_${n}`, post_id: `fb_photo_post_${++n}` });
  return reponse(404, { error: { message: "inconnu" } });
};
// Appels qui publient réellement (Instagram : media_publish ; Facebook : feed, photos).
const publications = () => reseau.appels.filter((a) => /\/(media_publish|feed|photos)$/.test(a.chemin));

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

const HIER = "2026-01-01";
// Un contenu « approuvé » porte une approbation liée à sa version exacte (V-08).
const contenu = (id, plateforme = "Facebook", extra = {}) => {
  const x = { id, date: HIER, heure: "10:00", plateforme, format: "Post", sujet: `Sujet ${id}`, legende: `Légende ${id}`, image_url: plateforme === "Instagram" ? "https://img.example/fictive.jpg" : "", statut: "approuvé", ...extra };
  return x.statut === "approuvé" && !("approbation" in extra) ? { ...x, approbation: nouvelleApprobation(x, "agence") } : x;
};
const etat = (id) => sources.calendar(BRAND).find((x) => x.id === id);
const MAINTENANT = new Date("2026-06-01T12:00:00Z");

beforeEach(() => {
  Object.assign(reseau, { mode: "ok", attente: 0, appels: [] });
  store.write("calendar", [], BRAND);
  // Les tests réutilisent les mêmes identifiants : registre des publications
  // (V-12) remis à zéro dans ce dossier temporaire, comme le calendrier.
  fs.rmSync(path.join(runtimeDir, ".registre-publications.jsonl"), { force: true });
});

test("V-04 (1) : deux demandes manuelles simultanées → une seule publication, la seconde refusée (409)", async () => {
  store.write("calendar", [contenu("c1")], BRAND);
  reseau.attente = 50;
  const r = await Promise.allSettled([publisher.publishNow(BRAND, "c1"), publisher.publishNow(BRAND, "c1")]);
  assert.equal(publications().length, 1);
  assert.deepEqual(r.map((x) => x.status).sort(), ["fulfilled", "rejected"]);
  assert.equal(r.find((x) => x.status === "rejected").reason.status, 409);
  assert.equal(etat("c1").statut, "publié");
});

test("V-04 (2) : deux passages simultanés du programmateur → une seule publication", async () => {
  store.write("calendar", [contenu("c1")], BRAND);
  reseau.attente = 50;
  const messages = [];
  await Promise.all([publisher.tick(async (m) => messages.push(m), MAINTENANT), publisher.tick(async (m) => messages.push(m), MAINTENANT)]);
  assert.equal(publications().length, 1);
  assert.equal(etat("c1").statut, "publié");
  assert.equal(messages.filter((m) => /publié sur/.test(m)).length, 1, "une seule notification de publication");
});

test("V-04 (3) : demande manuelle pendant une publication programmée (et l'inverse) → même verrou, une seule publication", async () => {
  store.write("calendar", [contenu("c1"), contenu("c2")], BRAND);
  reseau.attente = 80;
  const passage = publisher.tick(async () => {}, MAINTENANT);
  await new Promise((r) => setTimeout(r, 10)); // le programmateur a pris c1 et attend Meta
  const dest = publisher.destination({ pageId: "page-fictive" }, "Facebook");
  assert.equal(publisher.verrouille(BRAND, "c1", dest), true, "verrou pris par le programmateur");
  assert.equal(etat("c1").statut, "publication en cours", "état durable écrit avant l'appel");
  await assert.rejects(publisher.publishNow(BRAND, "c1"), (e) => e.status === 409, "le bouton manuel respecte le verrou du programmateur");
  await passage;
  // Sens inverse : publication manuelle en cours, le programmateur passe.
  store.write("calendar", [contenu("c3")], BRAND);
  reseau.appels.length = 0;
  const manuelle = publisher.publishNow(BRAND, "c3");
  const fait = await publisher.tick(async () => {}, MAINTENANT);
  await manuelle;
  assert.deepEqual(fait, [], "le programmateur ignore un contenu déjà pris");
  assert.equal(publications().length, 1);
  assert.equal(etat("c3").statut, "publié");
});

test("V-04 (4) : le même contenu vers deux destinations différentes → deux verrous indépendants, une publication chacune", async () => {
  // Verrou : clé (marque, contenu, destination).
  const a = publisher.acquerirVerrou(BRAND, "x", "instagram:ig-fictif");
  const b = publisher.acquerirVerrou(BRAND, "x", "facebook:page-fictive");
  assert.throws(() => publisher.acquerirVerrou(BRAND, "x", "instagram:ig-fictif"), (e) => e.status === 409);
  a.liberer(); b.liberer();
  assert.equal(publisher.verrouille(BRAND, "x", "instagram:ig-fictif"), false);
  // De bout en bout : même texte, une déclinaison par réseau.
  store.write("calendar", [contenu("ig", "Instagram", { legende: "Même texte" }), contenu("fb", "Facebook", { legende: "Même texte" })], BRAND);
  reseau.attente = 30;
  await Promise.all([publisher.publishNow(BRAND, "ig"), publisher.publishNow(BRAND, "fb")]);
  assert.equal(publications().filter((p) => p.chemin.endsWith("/media_publish")).length, 1);
  assert.equal(publications().filter((p) => p.chemin.endsWith("/feed")).length, 1);
  assert.equal(etat("ig").statut, "publié");
  assert.equal(etat("fb").statut, "publié");
});

test("V-04 (5) : deux contenus différents publiés simultanément → les deux partent, une fois chacun", async () => {
  store.write("calendar", [contenu("c1"), contenu("c2")], BRAND);
  reseau.attente = 30;
  await Promise.all([publisher.publishNow(BRAND, "c1"), publisher.publishNow(BRAND, "c2")]);
  const textes = publications().map((p) => p.body.get("message")).sort();
  assert.deepEqual(textes, ["Légende c1", "Légende c2"]);
});

test("V-04 (6) : refus clair de la plateforme → « échec », verrou libéré, pas de nouvelle tentative automatique", async () => {
  store.write("calendar", [contenu("c1")], BRAND);
  reseau.mode = "refus";
  await assert.rejects(publisher.publishNow(BRAND, "c1"), /Permissions insuffisantes/);
  assert.equal(etat("c1").statut, "échec");
  assert.match(etat("c1").erreur, /Permissions insuffisantes/);
  assert.equal(publisher.verrouille(BRAND, "c1", "facebook:page-fictive"), false);
  reseau.mode = "ok";
  await publisher.tick(async () => {}, MAINTENANT);
  assert.equal(publications().length, 1, "le programmateur ne relance pas un échec");
  assert.ok(!JSON.stringify(etat("c1")).includes("EAAFICTIFV04"), "aucun jeton dans l'état enregistré");
});

test("V-04 (7) : arrêt pendant une publication → au redémarrage « à vérifier », jamais republiée", async () => {
  // État laissé par un processus arrêté en plein appel : « publication en cours », aucun verrou actif.
  store.write("calendar", [contenu("c1", "Facebook", { statut: "publication en cours", publication: { destination: "facebook:page-fictive", tentative: "t-ancienne", debut: "2026-01-01T10:00:00.000Z" } })], BRAND);
  const messages = [];
  await publisher.tick(async (m) => messages.push(m), MAINTENANT);
  assert.equal(etat("c1").statut, "à vérifier");
  assert.match(etat("c1").erreur, /interrompue/);
  assert.equal(publications().length, 0, "aucune nouvelle publication automatique");
  assert.match(messages[0], /interrompue/);
  await publisher.tick(async () => {}, MAINTENANT);
  await assert.rejects(publisher.publishNow(BRAND, "c1"), (e) => e.status === 409);
  assert.equal(publications().length, 0);
});

test("V-04 (8) : résultat incertain (délai dépassé, réseau coupé, erreur 5xx, réponse illisible) → « à vérifier », aucune relance", async () => {
  for (const mode of ["delai", "reseau", "serveur", "illisible"]) {
    store.write("calendar", [contenu("c1")], BRAND);
    fs.rmSync(path.join(runtimeDir, ".registre-publications.jsonl"), { force: true }); // même identifiant à chaque tour
    reseau.mode = mode;
    reseau.appels.length = 0;
    await assert.rejects(publisher.publishNow(BRAND, "c1"), (e) => e.incertain === true, mode);
    assert.equal(etat("c1").statut, "à vérifier", mode);
    assert.match(etat("c1").erreur, /incertain/, mode);
    assert.ok(!etat("c1").erreur.includes("EAAFICTIFV04"), `${mode} : aucun jeton dans le message`);
    reseau.mode = "ok";
    await publisher.tick(async () => {}, MAINTENANT);
    await assert.rejects(publisher.publishNow(BRAND, "c1"), (e) => e.status === 409, `${mode} : aucune relance manuelle directe`);
    assert.equal(publications().length, 1, `${mode} : la seule tentative reste la première`);
  }
  // Procédure explicite après vérification sur le réseau social.
  assert.equal(publisher.resolveUncertain(BRAND, "c1", { publie: true, post_id: "fb_verifie_1" }).statut, "publié");
  assert.equal(etat("c1").post_id, "fb_verifie_1");
  store.write("calendar", [contenu("c2", "Facebook", { statut: "à vérifier" })], BRAND);
  assert.equal(publisher.resolveUncertain(BRAND, "c2", { publie: false }).statut, "échec");
  assert.throws(() => publisher.resolveUncertain(BRAND, "c2", { publie: true }), (e) => e.status === 409);
});

test("V-04 (9) : l'identifiant externe est conservé après une publication réussie (Instagram et Facebook)", async () => {
  store.write("calendar", [contenu("ig", "Instagram"), contenu("fb", "Facebook")], BRAND);
  await publisher.publishNow(BRAND, "ig");
  await publisher.publishNow(BRAND, "fb");
  assert.match(etat("ig").post_id, /^ig_post_/);
  assert.match(etat("fb").post_id, /^fb_post_/);
  assert.ok(etat("ig").publie_le);
  assert.equal(etat("ig").publication, null, "état intermédiaire effacé");
  // Relu depuis le disque (persistance réelle, pas un cache).
  const disque = JSON.parse(fs.readFileSync(path.join(runtimeDir, "brands", BRAND, "calendar.json"), "utf8"));
  assert.match(disque.find((x) => x.id === "ig").post_id, /^ig_post_/);
});

test("V-04 (10) : un contenu publié ne repart jamais sans procédure explicite de nouvelle publication", async () => {
  store.write("calendar", [contenu("c1")], BRAND);
  await publisher.publishNow(BRAND, "c1");
  const premier = etat("c1").post_id;
  await assert.rejects(publisher.publishNow(BRAND, "c1"), (e) => e.status === 409);
  await publisher.tick(async () => {}, MAINTENANT);
  assert.throws(() => publisher.verifierModification(BRAND, "c1", { statut: "approuvé" }), (e) => e.status === 409, "pas de retour direct à « approuvé »");
  assert.equal(publications().length, 1);
  // Procédure explicite : retour en brouillon, historique conservé, nouvelle validation nécessaire.
  const r = publisher.prepareRepublication(BRAND, "c1");
  assert.equal(r.statut, "brouillon");
  assert.equal(r.publications_precedentes[0].post_id, premier);
  await assert.rejects(publisher.publishNow(BRAND, "c1"), (e) => e.status === 400, "un brouillon n'est pas publié");
  sources.updateCalendarItem(BRAND, "c1", appliquerChangements(etat("c1"), { statut: "approuvé" })); // nouvelle approbation explicite
  await publisher.publishNow(BRAND, "c1");
  assert.equal(publications().length, 2, "seconde publication volontaire seulement après la procédure");
});

test("V-04 : statuts de publication jamais posés ni contournés à la main", () => {
  store.write("calendar", [contenu("c1", "Facebook", { statut: "brouillon" }), contenu("c2", "Facebook", { statut: "publication en cours" })], BRAND);
  for (const s of ["publication en cours", "à vérifier"]) {
    assert.throws(() => publisher.verifierModification(BRAND, "c1", { statut: s }), (e) => e.status === 400, s);
  }
  assert.throws(() => publisher.verifierModification(BRAND, "c2", { legende: "x" }), (e) => e.status === 409, "pas de modification pendant la publication");
  assert.throws(() => publisher.verifierModification(BRAND, "c2"), (e) => e.status === 409, "pas de suppression pendant la publication");
  assert.doesNotThrow(() => publisher.verifierModification(BRAND, "c1", { statut: "approuvé" }));
});

// ---------- Chemin HTTP réel (serveur isolé, sans réseau social) ----------
test("V-04 (HTTP) : redémarrage avec une publication interrompue, route manuelle et procédures respectent le même état", async () => {
  const rt = path.join(tmp, "runtime-serveur");
  fs.mkdirSync(path.join(rt, "brands", BRAND), { recursive: true });
  fs.writeFileSync(path.join(rt, "brands", BRAND, "calendar.json"), JSON.stringify([
    contenu("interrompu", "Facebook", { statut: "publication en cours", publication: { destination: "facebook:page-fictive", tentative: "t1", debut: "2026-01-01T10:00:00.000Z" } }),
    contenu("publie", "Facebook", { statut: "publié", post_id: "fb_ancien" }),
  ]));
  const server = lancerServeur(process.execPath, ["server.js"], {
    cwd: root,
    env: {
      ...process.env, PORT: "0", JURGENITA_DEMO: "1", JURGENITA_NO_SCHEDULER: "1",
      JURGENITA_RUNTIME_DIR: rt, JURGENITA_SECRETS_DIR: path.join(tmp, "secrets-serveur"), JURGENITA_SECRETS_BACKUP_DIR: path.join(tmp, "sauvegardes-serveur"),
      META_ACCESS_TOKEN: "", TELEGRAM_BOT_TOKEN: "", GOOGLE_CLIENT_ID: "", GOOGLE_CLIENT_SECRET: "", JURGENITA_ENV_MARQUE: "",
    },
  });
  let sortie = "";
  try {
    const base = await new Promise((resolve, reject) => {
      server.stdout.on("data", (c) => { sortie += c; const m = String(c).match(/http:\/\/[\d.]+:(\d+)/); if (m) resolve(`http://127.0.0.1:${m[1]}`); });
      server.stderr.on("data", (c) => { sortie += c; });
      server.on("exit", (code) => reject(new Error(`serveur arrêté (code ${code})`)));
    });
    const cookie = await ouvrirSession(base, path.join(tmp, "secrets-serveur")); // Lot 2b-1 : vraie session
    const call = async (p, body) => {
      // Vrai fetch, uniquement vers le serveur de test local (127.0.0.1).
      const res = await realFetch(base + p, { method: body ? "POST" : "GET", headers: { "x-jurgenita": "1", cookie, "x-marque": BRAND, ...(body ? { "content-type": "application/json" } : {}) }, body: body ? JSON.stringify(body) : undefined });
      return { status: res.status, body: await res.json() };
    };
    const cal = (await call("/api/data/calendar")).body;
    assert.equal(cal.find((x) => x.id === "interrompu").statut, "à vérifier", "repris au démarrage");
    assert.match(sortie, /publication interrompue/);
    assert.equal((await call("/api/calendar/publish", { id: "interrompu" })).status, 409, "route manuelle refusée");
    assert.equal((await call("/api/calendar/update", { id: "interrompu", statut: "approuvé" })).status, 409);
    assert.equal((await call("/api/calendar/publish", { id: "publie" })).status, 409, "déjà publié");
    assert.equal((await call("/api/calendar/update", { id: "publie", statut: "approuvé" })).status, 409);
    assert.equal((await call("/api/calendar/update", { id: "publie", statut: "à vérifier" })).status, 409);
    const v = await call("/api/calendar/verification", { id: "interrompu", publie: false });
    assert.equal(v.body.statut, "échec");
    const r = await call("/api/calendar/republication", { id: "publie" });
    assert.equal(r.body.statut, "brouillon");
    assert.equal(r.body.publications_precedentes[0].post_id, "fb_ancien");
  } finally {
    server.kill();
  }
});
