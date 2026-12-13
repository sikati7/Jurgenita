// V-12 : réinitialisation, sauvegarde et restauration sûres. Dossiers
// temporaires et données fictives uniquement ; réseau social simulé (aucune
// requête ne sort vers Internet) ; les vraies données ne sont jamais touchées.
import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import { nouvelleApprobation } from "../src/approbation.js";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "jurgenita-v12-"));
const runtimeDir = path.join(tmp, "runtime");
const svDir = path.join(tmp, "runtime-sauvegardes");
Object.assign(process.env, {
  JURGENITA_RUNTIME_DIR: runtimeDir,
  JURGENITA_SECRETS_DIR: path.join(tmp, "secrets"),
  JURGENITA_SECRETS_BACKUP_DIR: path.join(tmp, "sauvegardes-droits"),
  JURGENITA_ENV_MARQUE: "resto-afrik",
  META_ACCESS_TOKEN: "EAAFICTIFV12JETONXXXXXXXXXXXXXXXXXX", META_IG_USER_ID: "ig-fictif", META_PAGE_ID: "page-fictive",
  TIKTOK_ACCESS_TOKEN: "", LINKEDIN_ACCESS_TOKEN: "", GOOGLE_BUSINESS_LOCATION: "",
});
const BRAND = "resto-afrik";
const SEED = JSON.parse(fs.readFileSync(path.join(root, "data", "brands", BRAND, "calendar.json"), "utf8"));
const DEMO_IDS = SEED.filter((x) => x.demo === true).map((x) => x.id);

// Réseau social simulé.
const reseau = { mode: "ok", attente: 0, appels: 0 };
const realFetch = globalThis.fetch;
globalThis.fetch = async (url) => {
  const u = new URL(String(url));
  if (u.hostname !== "graph.facebook.com") throw new Error(`appel réseau inattendu : ${u.hostname}`);
  reseau.appels++;
  await new Promise((r) => setTimeout(r, reseau.attente));
  if (reseau.mode === "refus") return { ok: false, status: 400, json: async () => ({ error: { message: "Refus simulé" } }) };
  return { ok: true, status: 200, json: async () => ({ id: `fb_post_${reseau.appels}` }) };
};

let store, sources, publisher, maintenance, registre, rt;
before(async () => {
  store = await import("../src/store.js");
  sources = await import("../src/sources.js");
  publisher = await import("../src/publisher.js");
  maintenance = await import("../src/maintenance.js");
  registre = await import("../src/registre-publications.js");
  rt = await import("../src/runtime-dir.js");
});
after(() => {
  globalThis.fetch = realFetch;
  fs.rmSync(tmp, { recursive: true, force: true });
});
beforeEach(() => {
  maintenance.__tests.horloge(null);
  maintenance.__tests.panne(null);
  maintenance.__tests.espace(null);
  if (store.enMaintenance()) store.finMaintenance();
  Object.assign(reseau, { mode: "ok", attente: 0, appels: 0 });
  // Dossiers temporaires de ce test seulement.
  fs.rmSync(runtimeDir, { recursive: true, force: true });
  fs.rmSync(svDir, { recursive: true, force: true });
  for (const n of fs.readdirSync(tmp)) if (n.startsWith(".runtime.preparation-")) fs.rmSync(path.join(tmp, n), { recursive: true, force: true });
});

// Identifiants au format de store.append, datés après la mise en service du
// registre (sinon un contenu ramené serait « à historique inconnu »).
const nid = (n) => `c${Date.UTC(2099, 0, 1, 0, 0, n).toString(36)}${n.toString(16).padStart(8, "0")}`;
const ID = { brouillon: nid(1), approuve: nid(2), publie: nid(3), registre: nid(4), x1: nid(5), x2: nid(6), y1: nid(7), z1: nid(8) };
const contenu = (id, extra = {}) => {
  const x = { id, date: "2026-01-01", heure: "10:00", plateforme: "Facebook", format: "Post", sujet: `Sujet ${id}`, legende: `Légende ${id}`, image_url: "", statut: "brouillon", ...extra };
  return x.statut === "approuvé" && !("approbation" in extra) ? { ...x, approbation: nouvelleApprobation(x, "agence") } : x;
};
const cal = () => sources.calendar(BRAND);
const item = (id) => cal().find((x) => x.id === id);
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
async function operation(demande) {
  const p = await maintenance.preparer(demande);
  return { p, r: await maintenance.executer({ ...demande, jeton: p.jeton, phrase: p.phrase }) };
}
async function rejet(promesseOuFn, status, motif) {
  let err;
  try { await (typeof promesseOuFn === "function" ? promesseOuFn() : promesseOuFn); } catch (e) { err = e; }
  assert.ok(err, "une erreur était attendue");
  assert.equal(err.status, status, err.message);
  if (motif) assert.match(err.message, motif);
  return err;
}
// État de travail de départ : démo modifiée, contenu ajouté, marque ajoutée, notes.
function etatDeTravail() {
  const l = SEED.map((x) => (x.id === DEMO_IDS[0] ? { ...x, sujet: "Démo modifiée" } : x));
  l.push(contenu(ID.brouillon));
  l.push(contenu(ID.approuve, { statut: "approuvé" }));
  l.push(contenu(ID.publie, { statut: "publié", post_id: "fb_1" }));
  store.write("calendar", l, BRAND);
  store.write("notes", [{ id: "n1", texte: "Note fictive" }], BRAND);
  store.write("drafts", [{ id: "d1", texte: "Brouillon fictif" }]);
  store.write("profile", { ...store.read("profile", BRAND), nom: "Profil fictif modifié" }, BRAND);
  registre.amorcer(runtimeDir, []); // comme au démarrage du serveur
}

// ---------------------------------------------------------------------------
// Chemins
// ---------------------------------------------------------------------------
test("V-12 chemins : data/, le dépôt, les secrets, la racine et un dossier sans marqueur sont refusés", () => {
  const v = rt.verifierDossierRuntime;
  assert.equal(v(path.join(root, "data")).code, "chemin_protege");
  assert.equal(v(root).code, "chemin_protege");
  assert.equal(v(path.join(tmp, "secrets")).code, "chemin_protege");
  assert.equal(v(path.join(tmp, "secrets", "dedans")).code, "chemin_protege");
  assert.equal(v(path.parse(tmp).root).code, "racine");
  assert.equal(v(os.homedir()).code, "chemin_protege");
  const sansMarqueur = fs.mkdtempSync(path.join(tmp, "perso-"));
  assert.equal(v(sansMarqueur).code, "marqueur_absent");
  fs.writeFileSync(path.join(sansMarqueur, rt.MARQUEUR), "x");
  assert.equal(v(sansMarqueur).ok, true);
});

test("V-12 chemins : lien symbolique refusé, et store.reset refuse un dossier sans marqueur", { skip: process.platform === "win32" && "liens symboliques : droits d'administration requis" }, () => {
  const cible = fs.mkdtempSync(path.join(tmp, "cible-"));
  fs.writeFileSync(path.join(cible, rt.MARQUEUR), "x");
  const lien = path.join(tmp, "lien-runtime");
  fs.symlinkSync(cible, lien);
  assert.equal(rt.verifierDossierRuntime(lien).code, "lien_symbolique");
  // Dossier de travail sans marqueur (créé à la main) : effacement refusé.
  fs.mkdirSync(runtimeDir);
  fs.writeFileSync(path.join(runtimeDir, "drafts.json"), "[]");
  assert.throws(() => store.reset(), (e) => e.status === 409);
  assert.ok(fs.existsSync(path.join(runtimeDir, "drafts.json")));
});

test("V-12 chemins : un nouveau dossier de travail reçoit son marqueur ; un lien ou un fichier sensible dedans bloque tout", { skip: process.platform === "win32" && "liens symboliques : droits d'administration requis" }, async () => {
  etatDeTravail();
  assert.ok(fs.existsSync(path.join(runtimeDir, rt.MARQUEUR)));
  fs.writeFileSync(path.join(runtimeDir, "token.json"), "{}");
  await rejet(() => maintenance.preparer({ operation: "reinitialisation", perimetre: "TOUT" }), 409, /sensible/);
  fs.rmSync(path.join(runtimeDir, "token.json"));
  fs.symlinkSync(path.join(root, "package.json"), path.join(runtimeDir, "lien.json"));
  await rejet(() => maintenance.preparer({ operation: "reinitialisation", perimetre: "TOUT" }), 409, /Lien symbolique/);
  assert.ok(!fs.existsSync(svDir), "aucune sauvegarde tentée");
});

// ---------------------------------------------------------------------------
// Réinitialisation
// ---------------------------------------------------------------------------
test("V-12 DEMO : seuls les contenus de démonstration reviennent à l'origine ; tout le reste est conservé et sauvegardé", async () => {
  etatDeTravail();
  const avant = arbre(runtimeDir);
  const { p, r } = await operation({ operation: "reinitialisation", perimetre: "DEMO" });
  assert.equal(p.phrase, "REINITIALISER DEMO");
  assert.deepEqual(p.apercu.modifies, [`brands/${BRAND}/calendar.json`]);
  assert.equal(item(DEMO_IDS[0]).sujet, SEED.find((x) => x.id === DEMO_IDS[0]).sujet);
  for (const id of [ID.brouillon, ID.approuve, ID.publie]) assert.ok(item(id), id);
  assert.equal(item(ID.approuve).statut, "approuvé");
  assert.equal(store.read("notes", BRAND).length, 1);
  assert.equal(store.read("profile", BRAND).nom, "Profil fictif modifié");
  // Instantané complet et identique de l'état précédent, avec manifeste vérifié.
  assert.ok(r.sauvegarde_creee);
  assert.deepEqual(arbre(path.join(svDir, r.sauvegarde_creee, "donnees")), avant);
  const v = maintenance.verifierSauvegarde(r.sauvegarde_creee);
  assert.equal(v.ok, true);
  assert.equal(v.manifeste.perimetre, "DEMO");
  assert.equal(v.manifeste.fichiers.length, Object.keys(avant).length);
  assert.ok(!store.enMaintenance());
});

test("V-12 TOUT : marques, profils, publications, approbations et registre conservés ; le reste revient à l'origine", async () => {
  etatDeTravail();
  store.write("brands", [...store.read("brands"), { id: "marque-fictive", nom: "Marque fictive" }]);
  // Contenu peut-être publié selon le registre (aucune trace dans le calendrier).
  store.write("calendar", [...cal(), contenu(ID.registre)], BRAND);
  registre.inscrire(runtimeDir, { marque: BRAND, id: ID.registre, type: "tentative" });
  const registreAvant = sha(registre.cheminRegistre(runtimeDir));
  const { p } = await operation({ operation: "reinitialisation", perimetre: "TOUT" });
  assert.equal(p.phrase, "TOUT REINITIALISER");
  assert.ok(!item(ID.brouillon), "brouillon non publié réinitialisé");
  for (const id of [ID.approuve, ID.publie, ID.registre]) assert.ok(item(id), `${id} conservé`);
  const brut = JSON.parse(fs.readFileSync(path.join(runtimeDir, "brands", BRAND, "calendar.json"), "utf8"));
  for (const id of DEMO_IDS) assert.deepEqual(brut.find((x) => x.id === id), SEED.find((x) => x.id === id), `${id} remis à l'origine`);
  assert.deepEqual(store.read("notes", BRAND), JSON.parse(fs.readFileSync(path.join(root, "data", "brands", BRAND, "notes.json"), "utf8")));
  assert.ok(store.read("brands").some((b) => b.id === "marque-fictive"));
  assert.equal(store.read("profile", BRAND).nom, "Profil fictif modifié");
  assert.equal(sha(registre.cheminRegistre(runtimeDir)), registreAvant);
});

test("V-12 : rien à réinitialiser → 409, aucune sauvegarde", async () => {
  await rejet(() => maintenance.preparer({ operation: "reinitialisation", perimetre: "DEMO" }), 409, /Rien à réinitialiser/);
  store.write("drafts", []);
  await rejet(() => maintenance.preparer({ operation: "reinitialisation", perimetre: "DEMO" }), 409, /Rien à réinitialiser/);
  assert.ok(!fs.existsSync(svDir));
});

// ---------------------------------------------------------------------------
// Confirmation
// ---------------------------------------------------------------------------
test("V-12 confirmation : phrase incorrecte refusée et jeton consommé ; jeton réutilisé refusé", async () => {
  etatDeTravail();
  const avant = arbre(runtimeDir);
  const d = { operation: "reinitialisation", perimetre: "TOUT" };
  const p = await maintenance.preparer(d);
  assert.match(p.jeton, /^[A-Za-z0-9_-]{43}$/);
  await rejet(maintenance.executer({ ...d, jeton: p.jeton, phrase: "tout reinitialiser" }), 400, /exactement/);
  await rejet(maintenance.executer({ ...d, jeton: p.jeton, phrase: p.phrase }), 409, /invalide ou déjà utilisé/);
  await rejet(maintenance.executer({ ...d, jeton: "inconnu", phrase: p.phrase }), 409);
  assert.deepEqual(arbre(runtimeDir), avant);
  const p2 = await maintenance.preparer(d);
  await maintenance.executer({ ...d, jeton: p2.jeton, phrase: p2.phrase });
  await rejet(maintenance.executer({ ...d, jeton: p2.jeton, phrase: p2.phrase }), 409, /déjà utilisé/);
});

test("V-12 confirmation : jeton expiré (2 minutes) refusé", async () => {
  etatDeTravail();
  let t = Date.parse("2026-06-01T10:00:00Z");
  maintenance.__tests.horloge(() => t);
  const d = { operation: "reinitialisation", perimetre: "DEMO" };
  const p = await maintenance.preparer(d);
  t += 2 * 60_000 + 1;
  await rejet(maintenance.executer({ ...d, jeton: p.jeton, phrase: p.phrase }), 409, /expiré/);
  assert.ok(!fs.existsSync(svDir) || !(await maintenance.listerSauvegardes()).sauvegardes.length);
});

test("V-12 confirmation : jeton lié au périmètre ; aperçu périmé (données changées) refusé", async () => {
  etatDeTravail();
  const p = await maintenance.preparer({ operation: "reinitialisation", perimetre: "DEMO" });
  await rejet(maintenance.executer({ operation: "reinitialisation", perimetre: "TOUT", jeton: p.jeton, phrase: "TOUT REINITIALISER" }), 409, /autre opération/);
  const p2 = await maintenance.preparer({ operation: "reinitialisation", perimetre: "TOUT" });
  store.write("notes", [{ id: "n2", texte: "Ajout après l'aperçu" }], BRAND);
  const avant = arbre(runtimeDir);
  await rejet(maintenance.executer({ operation: "reinitialisation", perimetre: "TOUT", jeton: p2.jeton, phrase: p2.phrase }), 409, /changé depuis l'aperçu/);
  assert.deepEqual(arbre(runtimeDir), avant);
  assert.ok(!store.enMaintenance(), "verrou de maintenance libéré après l'erreur");
});

test("V-12 confirmation : le jeton n'apparaît dans aucun journal", async () => {
  etatDeTravail();
  const lignes = [];
  const orig = { log: console.log, warn: console.warn, error: console.error };
  for (const k of Object.keys(orig)) console[k] = (...a) => lignes.push(a.join(" "));
  let jeton;
  try {
    const d = { operation: "reinitialisation", perimetre: "DEMO" };
    const p = await maintenance.preparer(d);
    jeton = p.jeton;
    await maintenance.executer({ ...d, jeton, phrase: "faux" }).catch((e) => console.error(e.message));
    const p2 = await maintenance.preparer(d);
    await maintenance.executer({ ...d, jeton: p2.jeton, phrase: p2.phrase });
  } finally { Object.assign(console, orig); }
  assert.ok(!lignes.join("\n").includes(jeton));
  assert.ok(!fs.readdirSync(svDir, { recursive: true }).some((n) => String(n).includes(jeton.slice(0, 12))));
});

// ---------------------------------------------------------------------------
// Restauration
// ---------------------------------------------------------------------------
test("V-12 restauration : retour à l'état sauvegardé, après sauvegarde de l'état actuel", async () => {
  etatDeTravail();
  const avant = arbre(runtimeDir);
  const { r } = await operation({ operation: "reinitialisation", perimetre: "TOUT" });
  assert.ok(!item(ID.brouillon));
  const liste = (await maintenance.listerSauvegardes());
  assert.equal(liste.sauvegardes[0].integrite, "intacte");
  assert.equal(liste.sauvegardes[0].phrase, `RESTAURER ${r.sauvegarde_creee}`);
  const { p, r: r2 } = await operation({ operation: "restauration", sauvegarde: r.sauvegarde_creee });
  assert.equal(p.phrase, `RESTAURER ${r.sauvegarde_creee}`);
  assert.ok(item(ID.brouillon), "contenu non publié restauré");
  assert.equal(item(ID.approuve).statut, "approuvé", "même approbation, même empreinte : conservée");
  assert.equal(store.read("notes", BRAND)[0].texte, "Note fictive");
  assert.ok(r2.sauvegarde_creee && r2.sauvegarde_creee !== r.sauvegarde_creee, "état actuel sauvegardé avant restauration");
  assert.equal(maintenance.verifierSauvegarde(r2.sauvegarde_creee).manifeste.operation, "restauration");
  assert.deepEqual(arbre(runtimeDir), avant, "état identique à celui sauvegardé");
});

test("V-12 restauration (C-1) : un contenu publié depuis la sauvegarde reste publié ; un contenu publié puis supprimé ne revient pas", async () => {
  store.write("calendar", [contenu(ID.x1, { statut: "approuvé" }), contenu(ID.x2, { statut: "approuvé" })], BRAND);
  store.write("drafts", [{ id: "d", texte: "Brouillon fictif" }]);
  const { r } = await operation({ operation: "reinitialisation", perimetre: "TOUT" }); // sauvegarde : x1, x2 approuvés
  await publisher.publishNow(BRAND, ID.x1);
  await publisher.publishNow(BRAND, ID.x2);
  assert.equal(item(ID.x1).statut, "publié");
  store.write("calendar", cal().filter((x) => x.id !== ID.x2), BRAND); // x2 supprimé du calendrier après publication
  const appels = reseau.appels;
  const { r: r2 } = await operation({ operation: "restauration", sauvegarde: r.sauvegarde_creee });
  assert.equal(item(ID.x1).statut, "publié", "la publication actuelle prime");
  assert.ok(item(ID.x1).post_id);
  assert.ok(!item(ID.x2), "déjà publié (registre) : jamais ramené au statut approuvé");
  assert.equal(r2.details.contenus_deja_publies_non_ramenes, 1);
  // Aucune republication automatique.
  await publisher.tick(async () => {}, new Date("2026-06-01T12:00:00Z"));
  assert.equal(reseau.appels, appels);
});

test("V-12 restauration (V-08) : un contenu approuvé ramené par la sauvegarde perd son approbation", async () => {
  store.write("calendar", [contenu(ID.y1, { statut: "approuvé" })], BRAND);
  store.write("drafts", [{ id: "d", texte: "Brouillon fictif" }]);
  const id = (await operation({ operation: "reinitialisation", perimetre: "TOUT" })).r.sauvegarde_creee; // sauvegarde : y1 approuvé
  store.write("calendar", [], BRAND); // y1 supprimé (jamais publié)
  await operation({ operation: "restauration", sauvegarde: id });
  assert.equal(item(ID.y1).statut, "brouillon", "approbation d'agence retirée → brouillon");
  assert.equal(item(ID.y1).approbation, null);
  await rejet(publisher.publishNow(BRAND, ID.y1), 400);
  assert.equal(reseau.appels, 0);
});

// Sauvegarde fabriquée à la main (manifeste valide) : un contenu « publication en cours ».
async function sauvegardeFabriquee(id, calendrier) {
  await maintenance.__tests.assurerCle();
  const d = path.join(svDir, id, "donnees", "brands", BRAND);
  fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(d, "calendar.json"), JSON.stringify(calendrier));
  fs.writeFileSync(path.join(svDir, id, "donnees", rt.MARQUEUR), "x");
  const fichiers = [`brands/${BRAND}/calendar.json`, rt.MARQUEUR].sort().map((c) => {
    const buf = fs.readFileSync(path.join(svDir, id, "donnees", ...c.split("/")));
    return { chemin: c, taille: buf.length, sha256: createHash("sha256").update(buf).digest("hex") };
  });
  const m = { v: 2, id, cree: "2026-01-01T00:00:00.000Z", operation: "reinitialisation", perimetre: "TOUT", source: null, dossier: runtimeDir, fichiers };
  m.signature = maintenance.__tests.signer(m);
  fs.writeFileSync(path.join(svDir, id, "manifest.json"), JSON.stringify(m));
}

test("V-12 restauration (V-04) : « publication en cours » dans une sauvegarde revient « à vérifier », jamais republié", async () => {
  store.write("drafts", []);
  fs.mkdirSync(svDir, { recursive: true, mode: 0o700 });
  const id = "20260101T000000Z-0000abcd";
  await sauvegardeFabriquee(id, [contenu(ID.z1, { statut: "publication en cours", approbation: null })]);
  assert.equal(maintenance.verifierSauvegarde(id).ok, true);
  await operation({ operation: "restauration", sauvegarde: id });
  assert.equal(item(ID.z1).statut, "à vérifier");
  await publisher.tick(async () => {}, new Date("2026-06-01T12:00:00Z"));
  assert.equal(reseau.appels, 0);
});

test("V-12 restauration : sauvegarde altérée (fichier ou manifeste) signalée et refusée", async () => {
  etatDeTravail();
  const { r } = await operation({ operation: "reinitialisation", perimetre: "TOUT" });
  const id = r.sauvegarde_creee;
  const f = path.join(svDir, id, "donnees", "brands", BRAND, "calendar.json");
  const original = fs.readFileSync(f);
  fs.writeFileSync(f, "[]");
  assert.equal((await maintenance.listerSauvegardes()).sauvegardes.find((s) => s.id === id).integrite, "alteree");
  await rejet(() => maintenance.preparer({ operation: "restauration", sauvegarde: id }), 409, /altéré/);
  fs.writeFileSync(f, original);
  assert.equal(maintenance.verifierSauvegarde(id).ok, true);
  const mf = path.join(svDir, id, "manifest.json");
  const m = JSON.parse(fs.readFileSync(mf, "utf8"));
  m.fichiers[0].sha256 = "0".repeat(64);
  fs.writeFileSync(mf, JSON.stringify(m));
  await rejet(() => maintenance.preparer({ operation: "restauration", sauvegarde: id }), 409, /manifeste altéré/);
  await rejet(() => maintenance.preparer({ operation: "restauration", sauvegarde: "../runtime" }), 400);
});

// ---------------------------------------------------------------------------
// Concurrence et interruptions
// ---------------------------------------------------------------------------
test("V-12 concurrence : publication en cours, verrou actif ou contenu « à vérifier » → 409", async () => {
  store.write("calendar", [contenu("c1", { statut: "approuvé" })], BRAND);
  store.write("drafts", [{ id: "d", texte: "x" }]);
  reseau.attente = 80;
  const pub = publisher.publishNow(BRAND, "c1");
  assert.ok(publisher.verrousActifs() > 0);
  await rejet(() => maintenance.preparer({ operation: "reinitialisation", perimetre: "TOUT" }), 409, /publication est en cours/);
  await pub;
  store.write("calendar", [contenu("c2", { statut: "à vérifier" })], BRAND);
  await rejet(() => maintenance.preparer({ operation: "reinitialisation", perimetre: "TOUT" }), 409, /à vérifier/);
  store.write("calendar", [contenu("c3", { statut: "publication en cours" })], BRAND);
  await rejet(() => maintenance.preparer({ operation: "reinitialisation", perimetre: "TOUT" }), 409, /publication en cours/);
  assert.ok(item("c3"), "aucune trace de publication supprimée");
});

test("V-12 concurrence : pendant la maintenance, écritures, publications, vérifications et programmateur sont suspendus", async () => {
  store.write("calendar", [contenu("c1", { statut: "approuvé" }), contenu("c2", { statut: "à vérifier" })], BRAND);
  store.debutMaintenance("test");
  try {
    assert.throws(() => store.write("notes", [], BRAND), (e) => e.status === 409);
    await rejet(publisher.publishNow(BRAND, "c1"), 409);
    assert.throws(() => publisher.resolveUncertain(BRAND, "c2", { publie: false }), (e) => e.status === 409);
    assert.deepEqual(await publisher.tick(async () => {}, new Date("2026-06-01T12:00:00Z")), []);
    assert.throws(() => store.debutMaintenance("autre"), (e) => e.status === 409);
    await rejet(() => maintenance.preparer({ operation: "reinitialisation", perimetre: "TOUT" }), 409, /déjà en cours/);
  } finally { store.finMaintenance(); }
  assert.equal(reseau.appels, 0);
  assert.equal(item("c1").statut, "approuvé");
});

test("V-12 interruption après le déplacement : reprise sans perte, sauvegarde finalisée", async () => {
  etatDeTravail();
  const avant = arbre(runtimeDir);
  const d = { operation: "reinitialisation", perimetre: "TOUT" };
  const p = await maintenance.preparer(d);
  maintenance.__tests.panne("apres-deplacement");
  await rejet(maintenance.executer({ ...d, jeton: p.jeton, phrase: p.phrase }), 500, /Panne simulée/);
  assert.ok(!fs.existsSync(runtimeDir), "arrêt entre les deux renommages");
  assert.ok(store.enMaintenance(), "écritures bloquées jusqu'à la reprise");
  // « Redémarrage ».
  const reprise = await maintenance.reprendreOperationsInterrompues();
  store.finMaintenance();
  assert.equal(reprise.erreurs.length, 0, reprise.erreurs.join());
  assert.ok(fs.existsSync(path.join(runtimeDir, rt.MARQUEUR)));
  assert.ok(!item(ID.brouillon));
  const s = (await maintenance.listerSauvegardes()).sauvegardes;
  assert.equal(s.length, 1);
  assert.equal(s[0].integrite, "intacte");
  assert.deepEqual(arbre(path.join(svDir, s[0].id, "donnees")), avant);
  assert.ok(!fs.readdirSync(svDir).some((n) => n.startsWith(".operation-")), "journal retiré");
});

test("V-12 interruption pendant la préparation : données inchangées, état préparé mis de côté (jamais supprimé)", async () => {
  etatDeTravail();
  const avant = arbre(runtimeDir);
  const d = { operation: "reinitialisation", perimetre: "TOUT" };
  const p = await maintenance.preparer(d);
  maintenance.__tests.panne("preparation");
  await rejet(maintenance.executer({ ...d, jeton: p.jeton, phrase: p.phrase }), 500);
  const reprise = await maintenance.reprendreOperationsInterrompues();
  store.finMaintenance();
  assert.equal(reprise.erreurs.length, 0);
  assert.deepEqual(arbre(runtimeDir), avant);
  assert.ok(fs.readdirSync(svDir).some((n) => n.endsWith("-abandonne")));
  assert.equal((await maintenance.listerSauvegardes()).sauvegardes.length, 0);
});

test("V-12 espace disque insuffisant → refus, rien n'est modifié ni supprimé", async () => {
  etatDeTravail();
  const avant = arbre(runtimeDir);
  maintenance.__tests.espace(() => 1000);
  await rejet(operation({ operation: "reinitialisation", perimetre: "TOUT" }), 409, /Espace disque insuffisant/);
  assert.deepEqual(arbre(runtimeDir), avant);
  assert.ok(!store.enMaintenance());
});

// ---------------------------------------------------------------------------
// Protection des sauvegardes (2b.4)
// ---------------------------------------------------------------------------
test("V-12 protection : sauvegardes réservées au compte (700/600)", { skip: process.platform === "win32" && "droits POSIX : vérifiés par les tests Windows de la 2b.4" }, async () => {
  etatDeTravail();
  fs.chmodSync(path.join(runtimeDir, "drafts.json"), 0o644);
  const { r } = await operation({ operation: "reinitialisation", perimetre: "TOUT" });
  const mode = (p) => fs.statSync(p).mode & 0o777;
  assert.equal(mode(svDir), 0o700);
  assert.equal(mode(path.join(svDir, r.sauvegarde_creee)), 0o700);
  assert.equal(mode(path.join(svDir, r.sauvegarde_creee, "manifest.json")), 0o600);
  assert.equal(mode(path.join(svDir, r.sauvegarde_creee, "donnees", "drafts.json")), 0o600);
});

test("V-12 protection : dossier des sauvegardes non protégeable (lien) → refus, rien n'est modifié", { skip: process.platform === "win32" && "liens symboliques : droits d'administration requis" }, async () => {
  etatDeTravail();
  const avant = arbre(runtimeDir);
  const ailleurs = fs.mkdtempSync(path.join(tmp, "ailleurs-"));
  fs.symlinkSync(ailleurs, svDir);
  await rejet(operation({ operation: "reinitialisation", perimetre: "TOUT" }), 409, /ne peut pas être protégé/);
  assert.deepEqual(arbre(runtimeDir), avant);
  assert.deepEqual(fs.readdirSync(ailleurs), []);
  fs.rmSync(svDir);
});

// ---------------------------------------------------------------------------
// Registre des publications
// ---------------------------------------------------------------------------
test("V-12 registre : tentative inscrite avant l'appel, puis le résultat ; un refus clair est noté « non publié »", async () => {
  store.write("calendar", [contenu("r1", { statut: "approuvé" }), contenu("r2", { statut: "approuvé" })], BRAND);
  await publisher.publishNow(BRAND, "r1");
  reseau.mode = "refus";
  await assert.rejects(publisher.publishNow(BRAND, "r2"), /Refus simulé/);
  assert.equal(item("r2").statut, "échec");
  const reg = registre.lire(runtimeDir);
  assert.equal(registre.dejaPublie(reg, BRAND, "r1"), true);
  assert.equal(reg.get(`${BRAND}\0r1`).evenements, 2);
  assert.equal(registre.dejaPublie(reg, BRAND, "r2"), false);
  // Ligne tronquée (arrêt pendant l'écriture) : ignorée.
  fs.appendFileSync(registre.cheminRegistre(runtimeDir), '{"v":1,"marque":"resto');
  assert.equal(registre.dejaPublie(registre.lire(runtimeDir), BRAND, "r1"), true);
});
