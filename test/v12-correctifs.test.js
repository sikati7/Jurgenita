// V-12 — régressions des anomalies A01-A18 de l'audit correctif.
// Dossiers temporaires, données fictives, identifiants de publication factices,
// réseau social simulé : aucune donnée réelle, aucun appel externe.
import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { connecter, cookiePour, lancerServeur } from "./aide-session.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import { nouvelleApprobation } from "../src/approbation.js";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "jurgenita-v12c-"));
const runtimeDir = path.join(tmp, "runtime");
const svDir = path.join(tmp, "runtime-sauvegardes");
const secretsDir = path.join(tmp, "secrets");
Object.assign(process.env, {
  JURGENITA_RUNTIME_DIR: runtimeDir,
  JURGENITA_SECRETS_DIR: secretsDir,
  JURGENITA_SECRETS_BACKUP_DIR: path.join(tmp, "sauvegardes-droits"),
  JURGENITA_ENV_MARQUE: "resto-afrik",
  META_ACCESS_TOKEN: "EAAFICTIFV12CJETONXXXXXXXXXXXXXXXXX", META_IG_USER_ID: "ig-fictif", META_PAGE_ID: "page-fictive",
  TIKTOK_ACCESS_TOKEN: "", LINKEDIN_ACCESS_TOKEN: "", GOOGLE_BUSINESS_LOCATION: "",
});
const BRAND = "resto-afrik";
const POSIX = process.platform !== "win32";

const reseau = { appels: 0, mode: "ok" };
const realFetch = globalThis.fetch;
globalThis.fetch = async (url) => {
  const u = new URL(String(url));
  if (u.hostname !== "graph.facebook.com") throw new Error(`appel réseau inattendu : ${u.hostname}`);
  reseau.appels++;
  if (reseau.mode === "refus") return { ok: false, status: 400, json: async () => ({ error: { message: "Refus simulé" } }) };
  return { ok: true, status: 200, json: async () => ({ id: `fb_post_factice_${reseau.appels}` }) };
};

let store, sources, publisher, maintenance, registre, brands, instance;
before(async () => {
  store = await import("../src/store.js");
  sources = await import("../src/sources.js");
  publisher = await import("../src/publisher.js");
  maintenance = await import("../src/maintenance.js");
  registre = await import("../src/registre-publications.js");
  brands = await import("../src/brands.js");
  instance = await import("../src/instance.js");
});
after(() => {
  globalThis.fetch = realFetch;
  fs.rmSync(tmp, { recursive: true, force: true });
});
beforeEach(() => {
  maintenance.__tests.panne(null);
  maintenance.__tests.echecProtection(null);
  if (store.enMaintenance()) store.finMaintenance();
  Object.assign(reseau, { appels: 0, mode: "ok" });
  fs.rmSync(runtimeDir, { recursive: true, force: true });
  fs.rmSync(svDir, { recursive: true, force: true });
});

const nid = (n) => `c${Date.UTC(2099, 0, 1, 0, 0, n).toString(36)}${n.toString(16).padStart(8, "0")}`;
const contenu = (id, extra = {}) => {
  const x = { id, date: "2026-01-01", heure: "10:00", plateforme: "Facebook", format: "Post", sujet: `Sujet ${id}`, legende: `Légende ${id}`, image_url: "", statut: "brouillon", ...extra };
  return x.statut === "approuvé" && !("approbation" in extra) ? { ...x, approbation: nouvelleApprobation(x, "agence") } : x;
};
const item = (id) => sources.calendar(BRAND).find((x) => x.id === id);
const sha = (abs) => createHash("sha256").update(fs.readFileSync(abs)).digest("hex");
function arbre(dossier) {
  const out = {};
  const marcher = (rel) => {
    for (const e of fs.readdirSync(path.join(dossier, rel), { withFileTypes: true })) {
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) marcher(r); else out[r] = sha(path.join(dossier, r));
    }
  };
  if (fs.existsSync(dossier)) marcher("");
  return out;
}
async function operation(d) {
  const p = await maintenance.preparer(d);
  return { p, r: await maintenance.executer({ ...d, jeton: p.jeton, phrase: p.phrase }) };
}
async function rejet(fn, status, motif) {
  let err;
  try { await (typeof fn === "function" ? fn() : fn); } catch (e) { err = e; }
  assert.ok(err, "une erreur était attendue");
  assert.equal(err.status, status, err.message);
  if (motif) assert.match(err.message, motif);
  return err;
}
function etatDeTravail(calendrier = [contenu(nid(1)), contenu(nid(2), { statut: "approuvé" })]) {
  store.write("calendar", calendrier, BRAND);
  store.write("notes", [{ id: "n1", texte: "Note fictive" }], BRAND);
  store.write("drafts", [{ id: "d1", texte: "Brouillon fictif" }]);
  registre.amorcer(runtimeDir, []);
}
const journal = (j) => fs.writeFileSync(path.join(svDir, `.operation-${j.id}.json`), JSON.stringify(j));
const journalDe = (id, extra) => ({ v: 2, id, cree: "2026-01-01T00:00:00.000Z", operation: "reinitialisation", perimetre: "TOUT", source: null, runtime: runtimeDir, staging: path.join(svDir, `.preparation-${id}`), destination: path.join(svDir, id), runtime_existait: true, fichiers: [], etape: "deplacement", ...extra });

// ---------------------------------------------------------------------------
// Maintenance / sauvegardes
// ---------------------------------------------------------------------------
test("A01 : protection impossible APRÈS le déplacement → retour en arrière complet, rien n'est perdu", async () => {
  etatDeTravail();
  const avant = arbre(runtimeDir);
  maintenance.__tests.echecProtection(2);
  await rejet(operation({ operation: "reinitialisation", perimetre: "TOUT" }), 409, /annulée.*restées en place/);
  assert.deepEqual(arbre(runtimeDir), avant, "données remises en place à l'identique");
  const noms = fs.readdirSync(svDir);
  assert.ok(!noms.some((n) => /^\d{8}T/.test(n) && !n.endsWith("-abandonne")), "aucune sauvegarde partielle");
  assert.ok(noms.some((n) => n.endsWith("-abandonne")), "état préparé mis de côté (jamais supprimé)");
  assert.ok(!noms.some((n) => n.startsWith(".operation-")), "journal clos");
  assert.ok(!store.enMaintenance());
});

test("A01 : protection impossible AVANT → refus, rien n'est déplacé", async () => {
  etatDeTravail();
  const avant = arbre(runtimeDir);
  maintenance.__tests.echecProtection(1);
  await rejet(operation({ operation: "reinitialisation", perimetre: "TOUT" }), 409, /ne peut pas être protégé/);
  assert.deepEqual(arbre(runtimeDir), avant);
});

test("A01 : état de protection affiché ; sauvegardes exposées signalées, refus, puis reprotection explicite", { skip: !POSIX && "droits POSIX" }, async () => {
  etatDeTravail();
  const { r } = await operation({ operation: "reinitialisation", perimetre: "TOUT" });
  assert.equal((await maintenance.listerSauvegardes()).protection.ok, true);
  const f = path.join(svDir, r.sauvegarde_creee, "donnees", "drafts.json");
  fs.chmodSync(f, 0o644);
  const l = await maintenance.listerSauvegardes();
  assert.equal(l.protection.ok, false);
  await maintenance.reproteger();
  assert.equal(fs.statSync(f).mode & 0o777, 0o600);
  assert.equal((await maintenance.listerSauvegardes()).protection.ok, true);
});

test("A02 : l'état préparé naît dans le dossier protégé des sauvegardes ; un abandon y reste protégé", { skip: !POSIX && "droits POSIX" }, async () => {
  etatDeTravail();
  maintenance.__tests.panne("preparation");
  const p = await maintenance.preparer({ operation: "reinitialisation", perimetre: "TOUT" });
  await rejet(maintenance.executer({ operation: "reinitialisation", perimetre: "TOUT", jeton: p.jeton, phrase: p.phrase }), 500);
  const staging = fs.readdirSync(svDir).find((n) => n.startsWith(".preparation-"));
  assert.ok(staging, "état préparé dans le dossier des sauvegardes");
  assert.ok(!fs.readdirSync(tmp).some((n) => n.includes("preparation")), "rien à côté du dossier des données");
  const reprise = await maintenance.reprendreOperationsInterrompues();
  store.finMaintenance();
  assert.deepEqual(reprise.erreurs, []);
  const ab = fs.readdirSync(svDir).find((n) => n.endsWith("-abandonne"));
  assert.equal(fs.statSync(path.join(svDir, ab)).mode & 0o777, 0o700);
});

test("A09 : journal resté à « preparation » alors que l'état actuel a déjà été déplacé → reprise d'après le disque", async () => {
  etatDeTravail();
  await maintenance.__tests.assurerCle();
  const avant = arbre(runtimeDir);
  const id = "20260101T000000Z-aaaabbbb";
  const j = journalDe(id, { etape: "preparation", fichiers: Object.entries(avant).map(([chemin, h]) => ({ chemin, taille: fs.statSync(path.join(runtimeDir, chemin)).size, sha256: h })) });
  fs.mkdirSync(j.staging, { recursive: true });
  fs.writeFileSync(path.join(j.staging, ".jurgenita-runtime"), "x");
  fs.mkdirSync(j.destination);
  fs.renameSync(runtimeDir, path.join(j.destination, "donnees"));
  journal(j);
  const r = await maintenance.reprendreOperationsInterrompues();
  assert.deepEqual(r.erreurs, []);
  assert.match(r.reprises[0], /terminée après interruption/);
  assert.ok(fs.existsSync(path.join(runtimeDir, ".jurgenita-runtime")), "nouvel état en place");
  assert.equal(maintenance.verifierSauvegarde(id).ok, true, "sauvegarde finalisée et vérifiable");
  assert.deepEqual(arbre(path.join(j.destination, "donnees")), avant);
});

test("A09 : état actuel déplacé mais état préparé introuvable → données précédentes remises en place", async () => {
  etatDeTravail();
  const avant = arbre(runtimeDir);
  const id = "20260101T000000Z-aaaacccc";
  const j = journalDe(id);
  fs.mkdirSync(j.destination, { recursive: true });
  fs.renameSync(runtimeDir, path.join(j.destination, "donnees"));
  journal(j);
  const r = await maintenance.reprendreOperationsInterrompues();
  assert.deepEqual(r.erreurs, []);
  assert.deepEqual(arbre(runtimeDir), avant);
  assert.ok(!fs.existsSync(j.destination), "dossier vide retiré");
});

test("A10 : journal aux chemins altérés → refusé, aucun renommage", async () => {
  fs.mkdirSync(svDir, { recursive: true });
  const ailleurs = path.join(tmp, "ailleurs");
  fs.mkdirSync(ailleurs, { recursive: true });
  fs.writeFileSync(path.join(ailleurs, "f"), "x");
  const id = "20260101T000000Z-ccccdddd";
  journal(journalDe(id, { runtime: path.join(tmp, "cible-arbitraire"), staging: ailleurs }));
  const r = await maintenance.reprendreOperationsInterrompues();
  assert.match(r.erreurs[0], /journal invalide/);
  assert.ok(fs.existsSync(path.join(ailleurs, "f")));
  assert.ok(!fs.existsSync(path.join(tmp, "cible-arbitraire")));
  fs.writeFileSync(path.join(svDir, `.operation-${id}.json`), "{corrompu");
  assert.match((await maintenance.reprendreOperationsInterrompues()).erreurs[0], /journal invalide/);
  fs.rmSync(ailleurs, { recursive: true });
});

test("A12 : dossier de sauvegarde vide laissé par un arrêt → retiré à la reprise ; sans manifeste → « incomplète »", async () => {
  etatDeTravail();
  const id = "20260101T000000Z-11112222";
  const j = journalDe(id);
  fs.mkdirSync(j.staging, { recursive: true });
  fs.mkdirSync(j.destination);
  journal(j);
  const r = await maintenance.reprendreOperationsInterrompues();
  assert.deepEqual(r.erreurs, []);
  assert.ok(!fs.existsSync(j.destination));
  fs.mkdirSync(path.join(svDir, "20260101T000000Z-33334444", "donnees"), { recursive: true });
  const s = (await maintenance.listerSauvegardes()).sauvegardes.find((x) => x.id === "20260101T000000Z-33334444");
  assert.equal(s.integrite, "incomplete");
  assert.match(maintenance.detecterIncoherences()[0], /sans manifeste/);
});

test("A16 : manifeste refait sans la clé (empreinte simple) → refusé ; clé absente → intégrité invérifiable", async () => {
  etatDeTravail();
  const { r } = await operation({ operation: "reinitialisation", perimetre: "TOUT" });
  const id = r.sauvegarde_creee;
  const mf = path.join(svDir, id, "manifest.json");
  const m = JSON.parse(fs.readFileSync(mf, "utf8"));
  const f = path.join(svDir, id, "donnees", "drafts.json");
  fs.writeFileSync(f, "[]\n");
  const entree = m.fichiers.find((x) => x.chemin === "drafts.json");
  entree.sha256 = sha(f);
  entree.taille = fs.statSync(f).size;
  m.signature = createHash("sha256").update(JSON.stringify({ ...m, signature: undefined })).digest("hex");
  fs.writeFileSync(mf, JSON.stringify(m));
  assert.match(maintenance.verifierSauvegarde(id).motif, /signature invalide/);
  const cle = path.join(secretsDir, "cle-sauvegardes-donnees");
  const k = fs.readFileSync(cle);
  fs.rmSync(cle);
  assert.match(maintenance.verifierSauvegarde(id).motif, /clé de signature absente/);
  fs.writeFileSync(cle, k, { mode: 0o600 });
});

test("A14 : même empreinte mais date différente → l'approbation est retirée, aucune publication avancée", async () => {
  const p1 = nid(10);
  etatDeTravail([contenu(p1, { statut: "approuvé", date: "2026-01-01" })]);
  const { r } = await operation({ operation: "reinitialisation", perimetre: "TOUT" });
  store.write("calendar", sources.calendar(BRAND).filter((x) => !x.demo).map((x) => (x.id === p1 ? { ...x, date: "2027-12-31" } : x)), BRAND);
  await operation({ operation: "restauration", sauvegarde: r.sauvegarde_creee });
  assert.notEqual(item(p1).statut, "approuvé");
  await publisher.tick(async () => {}, new Date("2026-06-01T12:00:00Z"));
  assert.equal(reseau.appels, 0);
});

test("A17 : TOUT nomme dans l'aperçu les contenus soumis au client", async () => {
  etatDeTravail([contenu(nid(11), { statut: "en validation", sujet: "Visuel client" }), contenu(nid(12), { statut: "modifs demandées", sujet: "Retouche client" })]);
  const p = await maintenance.preparer({ operation: "reinitialisation", perimetre: "TOUT" });
  const l = p.apercu.details.contenus_en_validation_retires.join(" | ");
  assert.match(l, /Visuel client/);
  assert.match(l, /Retouche client/);
});

test("A18 : une restauration qui ramène une marque supprimée depuis la nomme dans l'aperçu", async () => {
  etatDeTravail();
  store.write("brands", [...store.read("brands"), { id: "marque-fictive", nom: "Marque fictive" }]);
  const { r } = await operation({ operation: "reinitialisation", perimetre: "TOUT" });
  store.write("brands", store.read("brands").filter((b) => b.id !== "marque-fictive"));
  const p = await maintenance.preparer({ operation: "restauration", sauvegarde: r.sauvegarde_creee });
  assert.deepEqual(p.apercu.details.marques_ramenees, ["Marque fictive (marque-fictive)"]);
});

// ---------------------------------------------------------------------------
// Registre / publications
// ---------------------------------------------------------------------------
test("A03 : fragment laissé par un arrêt → l'événement suivant reste lisible", () => {
  fs.mkdirSync(runtimeDir, { recursive: true });
  fs.writeFileSync(registre.cheminRegistre(runtimeDir), '{"v":1,"marque":"resto-afrik","id":"A","ty');
  registre.inscrire(runtimeDir, { marque: BRAND, id: "B", type: "tentative" });
  const reg = registre.lire(runtimeDir);
  assert.equal(registre.dejaPublie(reg, BRAND, "B"), true);
  assert.equal(reg.illisibles, 1);
});

test("A03 : registre illisible → publication refusée (fail-closed)", { skip: (!POSIX || process.getuid?.() === 0) && "droits POSIX non applicables (root ou Windows)" }, async () => {
  store.write("calendar", [contenu(nid(20), { statut: "approuvé" })], BRAND);
  fs.writeFileSync(registre.cheminRegistre(runtimeDir), "");
  fs.chmodSync(registre.cheminRegistre(runtimeDir), 0o000);
  await rejet(publisher.publishNow(BRAND, nid(20)), 409, /illisible/);
  fs.chmodSync(registre.cheminRegistre(runtimeDir), 0o600);
  assert.equal(reseau.appels, 0);
});

test("A04/A08 : une publication n'est jamais effacée par un refus ultérieur ; tentative, destination et identifiant externe inscrits", async () => {
  const x = nid(21);
  store.write("calendar", [contenu(x, { statut: "approuvé" })], BRAND);
  registre.amorcer(runtimeDir, []);
  await publisher.publishNow(BRAND, x);
  publisher.prepareRepublication(BRAND, x);
  const brouillon = item(x);
  store.write("calendar", [{ ...brouillon, statut: "approuvé", approbation: nouvelleApprobation(brouillon, "agence") }], BRAND);
  reseau.mode = "refus";
  await assert.rejects(publisher.publishNow(BRAND, x), /Refus simulé/);
  const r = registre.lire(runtimeDir).get(`${BRAND}\0${x}`);
  assert.equal(r.publications, 1);
  assert.equal(registre.dejaPublie(registre.lire(runtimeDir), BRAND, x), true);
  const lignes = fs.readFileSync(registre.cheminRegistre(runtimeDir), "utf8").trim().split("\n").map((l) => JSON.parse(l)).filter((e) => e.id === x);
  const t = lignes.find((e) => e.type === "tentative");
  assert.ok(t.tentative && t.destination, "numéro de tentative et destination");
  assert.equal(lignes.find((e) => e.type === "publie").tentative, t.tentative);
  assert.match(lignes.find((e) => e.type === "publie").post_id, /^fb_post_factice_/);
});

test("A05 : publishNow refuse un contenu déjà publié selon le registre ; nouvelle publication seulement par la procédure explicite", async () => {
  const q = nid(22);
  store.write("calendar", [contenu(q, { statut: "approuvé" })], BRAND);
  registre.amorcer(runtimeDir, []);
  registre.inscrire(runtimeDir, { marque: BRAND, id: q, type: "publie", post_id: "fb_ancien_factice" });
  await rejet(publisher.publishNow(BRAND, q), 409, /déjà été publié/);
  assert.equal(reseau.appels, 0);
  // Procédure explicite : l'historique couvre la publication inscrite.
  store.write("calendar", [contenu(q, { statut: "approuvé", publications_precedentes: [{ post_id: "fb_ancien_factice" }] })], BRAND);
  await publisher.publishNow(BRAND, q);
  assert.equal(reseau.appels, 1);
  // Tentative sans résultat connu → refus.
  const t = nid(23);
  store.write("calendar", [contenu(t, { statut: "approuvé" })], BRAND);
  registre.inscrire(runtimeDir, { marque: BRAND, id: t, type: "tentative" });
  await rejet(publisher.publishNow(BRAND, t), 409, /résultat connu/);
});

test("A06 : amorçage des publications antérieures ; un ancien contenu supprimé puis restauré revient « à vérifier », non publiable", async () => {
  // Avant V-12 : contenus aux identifiants anciens, publications sans registre.
  store.write("calendar", [contenu("ancien-approuve", { statut: "approuvé" }), contenu("ancien-publie", { statut: "publié", post_id: "fb_hist_factice" }), contenu(nid(24))], BRAND);
  store.write("drafts", [{ id: "d", texte: "x" }]);
  const { r } = await operation({ operation: "reinitialisation", perimetre: "TOUT" });
  const reg = registre.lire(runtimeDir);
  assert.ok(reg.epoque, "époque du registre fixée");
  assert.equal(registre.dejaPublie(reg, BRAND, "ancien-publie"), true, "publication historique inscrite");
  assert.equal(registre.amorcer(runtimeDir, []).fait, false, "amorçage unique");
  // Publication hors registre (avant V-12) puis suppression du calendrier.
  store.write("calendar", sources.calendar(BRAND).filter((x) => !x.demo && x.id !== "ancien-approuve" && x.id !== "ancien-publie"), BRAND);
  const { r: r2 } = await operation({ operation: "restauration", sauvegarde: r.sauvegarde_creee });
  assert.equal(item("ancien-approuve").statut, "à vérifier", "historique inconnu : jamais considéré inédit");
  assert.equal(item("ancien-approuve").approbation, null);
  assert.ok(!item("ancien-publie"), "publication connue : jamais ramenée");
  assert.equal(r2.details.contenus_historique_inconnu, 1);
  await rejet(publisher.publishNow(BRAND, "ancien-approuve"), 409);
  assert.equal(reseau.appels, 0);
  // Contenu créé après la mise en service : restauré normalement.
  assert.ok(item(nid(24)));
  assert.equal(item(nid(24)).statut, "brouillon");
});

test("A07 : le registre de la sauvegarde est fusionné, jamais écrasé", async () => {
  etatDeTravail();
  registre.inscrire(runtimeDir, { marque: BRAND, id: "R1", type: "publie", post_id: "fb_r1_factice" });
  const { r } = await operation({ operation: "reinitialisation", perimetre: "TOUT" });
  fs.writeFileSync(registre.cheminRegistre(runtimeDir), "");
  registre.amorcer(runtimeDir, []);
  registre.inscrire(runtimeDir, { marque: BRAND, id: "R2", type: "tentative" });
  await operation({ operation: "restauration", sauvegarde: r.sauvegarde_creee });
  const reg = registre.lire(runtimeDir);
  assert.equal(registre.dejaPublie(reg, BRAND, "R1"), true);
  assert.equal(registre.dejaPublie(reg, BRAND, "R2"), true);
});

test("A07 : le registre est en lecture seule pendant une maintenance", () => {
  store.debutMaintenance("test");
  try {
    assert.throws(() => registre.inscrire(runtimeDir, { marque: BRAND, id: "Z", type: "tentative" }), (e) => e.status === 409);
  } finally { store.finMaintenance(); }
});

// ---------------------------------------------------------------------------
// Concurrence / marques / instance
// ---------------------------------------------------------------------------
test("A13 : pendant la maintenance, aucune modification de marque (accès intacts)", async () => {
  const b = brands.create({ nom: "Marque Audit" });
  await brands.saveConfig(b.id, { meta: { pageId: "page-factice" } });
  const accesAvant = fs.readdirSync(path.join(secretsDir, "brands")).filter((n) => n.includes(b.id));
  assert.ok(accesAvant.length, "fichier d'accès fictif créé");
  store.debutMaintenance("test");
  try {
    await rejet(brands.remove(b.id), 409);
    await rejet(() => brands.create({ nom: "Autre" }), 409);
    await rejet(brands.saveConfig(b.id, { meta: { pageId: "x" } }), 409);
  } finally { store.finMaintenance(); }
  assert.deepEqual(fs.readdirSync(path.join(secretsDir, "brands")).filter((n) => n.includes(b.id)), accesAvant);
  assert.ok(brands.list().some((x) => x.id === b.id));
  await brands.remove(b.id);
});

test("A15 : une seule instance par dossier de données ; verrou d'une instance arrêtée repris", () => {
  const dossier = path.join(tmp, "instance", "runtime");
  const v = instance.acquerir(dossier);
  assert.throws(() => instance.acquerir(dossier), (e) => e.code === "INSTANCE_ACTIVE");
  v.liberer();
  assert.ok(!fs.existsSync(instance.cheminVerrou(dossier)));
  fs.writeFileSync(instance.cheminVerrou(dossier), JSON.stringify({ pid: 2 ** 22 + 12345, hote: os.hostname(), depuis: "2026-01-01" }));
  const v2 = instance.acquerir(dossier);
  v2.liberer();
});

// ---------------------------------------------------------------------------
// Serveur : démarrage dégradé (A11), seconde instance (A15)
// ---------------------------------------------------------------------------
// Arrêt normal explicite, indépendant du système : un canal IPC reçoit
// « arreter » et appelle process.exit(0), qui exécute le nettoyage du serveur
// (gestionnaire « exit »). Sous Windows, child.kill() termine le processus
// sans exécuter ce nettoyage : il ne sert qu'à simuler un arrêt brutal.
const ARRET_IPC = `data:text/javascript,${encodeURIComponent('process.on("message", (m) => { if (m === "arreter") process.exit(0); });')}`;
function lancer(runtime, extraEnv = {}) {
  const proc = lancerServeur(process.execPath, ["--import", ARRET_IPC, "server.js"], {
    cwd: root,
    stdio: ["pipe", "pipe", "pipe", "ipc"],
    env: {
      ...process.env, PORT: "0", JURGENITA_DEMO: "1", JURGENITA_RUNTIME_DIR: runtime,
      JURGENITA_SECRETS_DIR: path.join(path.dirname(runtime), "secrets-serveur"), JURGENITA_SECRETS_BACKUP_DIR: path.join(path.dirname(runtime), "sd-serveur"),
      JURGENITA_NO_SCHEDULER: "1", GOOGLE_CLIENT_ID: "", GOOGLE_CLIENT_SECRET: "", META_ACCESS_TOKEN: "", TELEGRAM_BOT_TOKEN: "",
      TIKTOK_ACCESS_TOKEN: "", LINKEDIN_ACCESS_TOKEN: "", GOOGLE_BUSINESS_LOCATION: "", ANTHROPIC_API_KEY: "", ...extraEnv,
    },
  });
  let sortie = "";
  const pret = new Promise((resolve, reject) => {
    proc.stdout.on("data", (c) => { sortie += c; const m = String(sortie).match(/http:\/\/[\d.]+:(\d+)/); if (m) resolve(`http://127.0.0.1:${m[1]}`); });
    proc.stderr.on("data", (c) => { sortie += c; });
    proc.on("exit", (code) => reject(Object.assign(new Error(`arrêt (code ${code})`), { code, sortie })));
  }).then((b) => connecter(b, path.join(path.dirname(runtime), "secrets-serveur"))); // Lot 2b-1 : vraie session
  return { proc, pret };
}
const arreter = (proc) => new Promise((r) => { if (proc.exitCode !== null) return r(); proc.on("exit", r); proc.kill(); });
// Arrêt normal demandé par IPC ; résout avec le code de sortie.
const arreterNormalement = (proc) => new Promise((r) => {
  if (proc.exitCode !== null) return r(proc.exitCode);
  proc.on("exit", (code) => r(code));
  proc.send("arreter");
});
// Arrêt brutal (aucun nettoyage, sur tous les systèmes).
const tuer = (proc) => new Promise((r) => { if (proc.exitCode !== null || proc.signalCode !== null) return r(); proc.on("exit", () => r()); proc.kill("SIGKILL"); });

test("A11 : journal corrompu au démarrage → données indisponibles (503), jamais les données d'origine", async () => {
  const base = fs.mkdtempSync(path.join(tmp, "srv-"));
  const rt = path.join(base, "runtime");
  const sv = path.join(base, "runtime-sauvegardes");
  fs.mkdirSync(sv, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(sv, ".operation-20260101T000000Z-eeeeffff.json"), "{corrompu");
  const { proc, pret } = lancer(rt);
  try {
    const url = await pret;
    const s = await (await realFetch(`${url}/api/status`, { headers: { "x-jurgenita": "1", cookie: cookiePour(url) } })).json();
    assert.match(s.indisponible, /journal invalide/);
    const d = await realFetch(`${url}/api/data/calendar`, { headers: { "x-jurgenita": "1", cookie: cookiePour(url) } });
    assert.equal(d.status, 503);
    const w = await realFetch(`${url}/api/calendar`, { method: "POST", headers: { "x-jurgenita": "1", cookie: cookiePour(url), "content-type": "application/json" }, body: "{}" });
    assert.equal(w.status, 503);
  } finally { await arreter(proc); }
});

test("A11 : état préparé orphelin (sans journal) → données indisponibles", async () => {
  const base = fs.mkdtempSync(path.join(tmp, "srv-"));
  const rt = path.join(base, "runtime");
  fs.mkdirSync(path.join(base, "runtime-sauvegardes", ".preparation-20260101T000000Z-12121212"), { recursive: true });
  const { proc, pret } = lancer(rt);
  try {
    const url = await pret;
    assert.match((await (await realFetch(`${url}/api/status`, { headers: { "x-jurgenita": "1", cookie: cookiePour(url) } })).json()).indisponible, /orphelin/);
  } finally { await arreter(proc); }
});

test("A15 : un second serveur sur le même dossier de données refuse de démarrer", async () => {
  const base = fs.mkdtempSync(path.join(tmp, "srv-"));
  const rt = path.join(base, "runtime");
  const a = lancer(rt);
  try {
    await a.pret;
    const b = lancer(rt);
    const err = await b.pret.then(() => null, (e) => e);
    assert.ok(err, "le second serveur ne doit pas démarrer");
    assert.equal(err.code, 1);
    assert.match(err.sortie, /autre instance/);
    assert.ok(fs.existsSync(instance.cheminVerrou(rt)), "le verrou de la première instance est intact");
    assert.equal(await arreterNormalement(a.proc), 0, "arrêt normal");
  } finally { await arreter(a.proc); }
  assert.ok(!fs.existsSync(instance.cheminVerrou(rt)), "verrou libéré à l'arrêt normal");
});

test("A15 : verrou laissé par un serveur arrêté brutalement → repris au démarrage suivant", async () => {
  const base = fs.mkdtempSync(path.join(tmp, "srv-"));
  const rt = path.join(base, "runtime");
  const a = lancer(rt);
  let c;
  try {
    await a.pret;
    await tuer(a.proc);
    const f = instance.cheminVerrou(rt);
    assert.ok(fs.existsSync(f), "arrêt brutal : le verrou est resté");
    assert.equal(JSON.parse(fs.readFileSync(f, "utf8")).pid, a.proc.pid);
    c = lancer(rt);
    await c.pret;
    assert.equal(JSON.parse(fs.readFileSync(f, "utf8")).pid, c.proc.pid, "verrou repris par la nouvelle instance");
    const d = lancer(rt);
    const err = await d.pret.then(() => null, (e) => e);
    assert.ok(err, "une seconde instance active reste refusée");
    assert.equal(err.code, 1);
    assert.match(err.sortie, /autre instance/);
    assert.equal(await arreterNormalement(c.proc), 0);
    assert.ok(!fs.existsSync(f), "verrou libéré à l'arrêt normal");
  } finally { await tuer(a.proc); if (c) await arreter(c.proc); }
});
