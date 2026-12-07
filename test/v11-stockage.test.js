// V-11 — fiabilité du stockage des données de travail.
// Dossiers temporaires, données fictives, aucun appel externe, aucune donnée
// réelle : le dossier des données est un dossier temporaire dédié.
import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { connecter, cookiePour, lancerServeur } from "./aide-session.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "jurgenita-v11-"));
const runtimeDir = path.join(tmp, "runtime");
const svDir = path.join(tmp, "runtime-sauvegardes");
Object.assign(process.env, {
  JURGENITA_RUNTIME_DIR: runtimeDir,
  JURGENITA_SECRETS_DIR: path.join(tmp, "secrets"),
  JURGENITA_SECRETS_BACKUP_DIR: path.join(tmp, "sauvegardes-droits"),
  META_ACCESS_TOKEN: "", TIKTOK_ACCESS_TOKEN: "", LINKEDIN_ACCESS_TOKEN: "", GOOGLE_BUSINESS_LOCATION: "",
});
const BRAND = "resto-afrik";
const SECRET = "DONNEE_PRIVEE_FICTIVE_V11";
const TEMP_SUFFIX = ".tmp-jurgenita";

const realFetch = globalThis.fetch;
globalThis.fetch = async (url) => { throw new Error(`appel réseau inattendu : ${new URL(String(url)).hostname}`); };

let store, maintenance, registre;
before(async () => {
  store = await import("../src/store.js");
  maintenance = await import("../src/maintenance.js");
  registre = await import("../src/registre-publications.js");
});
after(() => {
  globalThis.fetch = realFetch;
  fs.rmSync(tmp, { recursive: true, force: true });
});
beforeEach(() => {
  if (store.enMaintenance()) store.finMaintenance();
  fs.rmSync(runtimeDir, { recursive: true, force: true });
  fs.rmSync(svDir, { recursive: true, force: true });
});

const calendrier = () => path.join(runtimeDir, "brands", BRAND, "calendar.json");
const sha = (abs) => createHash("sha256").update(fs.readFileSync(abs)).digest("hex");
const temporaires = (dossier) => fs.readdirSync(dossier).filter((n) => n.endsWith(TEMP_SUFFIX));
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
async function rejet(fn, status, motif) {
  let err;
  try { await fn(); } catch (e) { err = e; }
  assert.ok(err, "une erreur était attendue");
  assert.equal(err.status, status, err.message);
  if (motif) assert.match(err.message, motif);
  return err;
}
const contenu = (n) => ({ id: `c-v11-${n}`, date: "2026-01-01", heure: "10:00", plateforme: "Facebook", format: "Post", sujet: `Sujet fictif ${n}`, legende: "", image_url: "", statut: "brouillon" });
// Données de travail fictives, registre initialisé comme au démarrage.
function etatDeTravail() {
  store.write("calendar", [...store.read("calendar", BRAND), contenu(1)], BRAND);
  store.write("notes", [{ id: "n1", texte: "Note fictive" }], BRAND);
  registre.amorcer(runtimeDir, []);
}
// Remplace temporairement une fonction de node:fs (même objet que celui de store.js).
function panne(nom, quand) {
  const original = fs[nom];
  fs[nom] = function (...args) {
    if (quand(...args)) throw Object.assign(new Error(`Panne simulée (${nom})`), { code: "EIO" });
    return original.apply(this, args);
  };
  return () => { fs[nom] = original; };
}

// ---------------------------------------------------------------------------
// Écriture atomique
// ---------------------------------------------------------------------------
test("V-11 écriture : contenu complet, aucun fichier temporaire laissé", () => {
  store.write("calendar", [contenu(1)], BRAND);
  store.write("calendar", [contenu(1), contenu(2)], BRAND);
  assert.deepEqual(store.read("calendar", BRAND).map((x) => x.id), ["c-v11-1", "c-v11-2"]);
  assert.deepEqual(temporaires(path.dirname(calendrier())), []);
  assert.ok(fs.readFileSync(calendrier(), "utf8").endsWith("\n"), "format inchangé (JSON indenté + retour à la ligne)");
});

for (const [etape, nom] of [["l'écriture", "writeSync"], ["le vidage sur le disque (fsync)", "fsyncSync"], ["le remplacement (rename)", "renameSync"]]) {
  test(`V-11 écriture interrompue pendant ${etape} : l'ancien fichier reste intact, aucun temporaire`, () => {
    store.write("calendar", [contenu(1)], BRAND);
    const avant = fs.readFileSync(calendrier());
    const retablir = panne(nom, () => true);
    try {
      assert.throws(() => store.write("calendar", [contenu(1), contenu(2)], BRAND), /Panne simulée/);
    } finally { retablir(); }
    assert.deepEqual(fs.readFileSync(calendrier()), avant, "ancien fichier intact");
    assert.deepEqual(store.read("calendar", BRAND).map((x) => x.id), ["c-v11-1"]);
    assert.deepEqual(temporaires(path.dirname(calendrier())), [], "temporaire de l'écriture échouée retiré");
  });
}

test("V-11 arrêt brutal : un temporaire orphelin (tronqué) est ignoré à la lecture et n'est jamais supprimé", () => {
  store.write("calendar", [contenu(1)], BRAND);
  const orphelin = path.join(path.dirname(calendrier()), `.calendar.json.0123456789ab${TEMP_SUFFIX}`);
  fs.writeFileSync(orphelin, '[{"id": "c-v11-2", "sujet": "tronq');
  assert.deepEqual(store.read("calendar", BRAND).map((x) => x.id), ["c-v11-1"]);
  store.write("calendar", [contenu(1), contenu(3)], BRAND);
  assert.deepEqual(store.read("calendar", BRAND).map((x) => x.id), ["c-v11-1", "c-v11-3"]);
  assert.ok(fs.existsSync(orphelin), "orphelin laissé en place");
});

// ---------------------------------------------------------------------------
// Fichier corrompu
// ---------------------------------------------------------------------------
test("V-11 fichier corrompu : lecture 409 sans aucun extrait ; jamais les données d'origine à sa place ; rien n'est écrasé", () => {
  store.write("calendar", [contenu(1)], BRAND);
  fs.writeFileSync(calendrier(), `[{"id": "c-v11-1", "sujet": "${SECRET}"`);
  const avant = fs.readFileSync(calendrier());
  assert.throws(() => store.read("calendar", BRAND), (e) => {
    assert.equal(e.status, 409);
    assert.match(e.message, /Fichier de données corrompu : brands\/resto-afrik\/calendar\.json \(JSON invalide/);
    assert.ok(!e.message.includes(SECRET), "aucun extrait du contenu");
    return true;
  });
  assert.throws(() => store.append("calendar", contenu(2), BRAND), (e) => e.status === 409);
  assert.throws(() => store.update("calendar", "c-v11-1", { sujet: "x" }, BRAND), (e) => e.status === 409);
  assert.throws(() => store.remove("calendar", "c-v11-1", BRAND), (e) => e.status === 409);
  assert.deepEqual(fs.readFileSync(calendrier()), avant, "fichier corrompu jamais écrasé");
  assert.deepEqual(temporaires(path.dirname(calendrier())), []);
});

test("V-11 fichier vide (écriture d'avant V-11 interrompue) : 409 « fichier vide »", () => {
  store.write("notes", [], BRAND);
  fs.writeFileSync(path.join(runtimeDir, "brands", BRAND, "notes.json"), "");
  assert.throws(() => store.read("notes", BRAND), (e) => e.status === 409 && /fichier vide, 0 octets/.test(e.message));
});

// ---------------------------------------------------------------------------
// Maintenance V-12 : lecture stricte
// ---------------------------------------------------------------------------
test("V-11 maintenance : calendrier corrompu → DEMO et TOUT refusés (409), rien n'est déplacé ni sauvegardé", async () => {
  etatDeTravail();
  fs.writeFileSync(calendrier(), `[{"id": "c-v11-1", "sujet": "${SECRET}"`);
  const avant = arbre(runtimeDir);
  for (const perimetre of ["DEMO", "TOUT"]) {
    const err = await rejet(() => maintenance.preparer({ operation: "reinitialisation", perimetre }), 409, /corrompu : brands\/resto-afrik\/calendar\.json.*rien n'a été modifié/);
    assert.ok(!err.message.includes(SECRET));
  }
  assert.deepEqual(arbre(runtimeDir), avant, "données inchangées");
  assert.ok(!fs.existsSync(svDir) || !fs.readdirSync(svDir).some((n) => /^\d{8}T/.test(n)), "aucune sauvegarde créée");
  assert.ok(!store.enMaintenance());
});

test("V-11 maintenance : liste des marques corrompue → refus (409), rien n'est modifié", async () => {
  etatDeTravail();
  fs.writeFileSync(path.join(runtimeDir, "brands.json"), `[{"id": "${SECRET}"`);
  const avant = arbre(runtimeDir);
  await rejet(() => maintenance.preparer({ operation: "reinitialisation", perimetre: "TOUT" }), 409, /brands\.json/);
  assert.deepEqual(arbre(runtimeDir), avant);
});

test("V-11 restauration : calendrier actuel corrompu → refus (409), jamais compté comme vide", async () => {
  etatDeTravail();
  const p = await maintenance.preparer({ operation: "reinitialisation", perimetre: "TOUT" });
  const r = await maintenance.executer({ operation: "reinitialisation", perimetre: "TOUT", jeton: p.jeton, phrase: p.phrase });
  fs.writeFileSync(calendrier(), '[{"id": "c-v11-9", "statut": "publié", "post_id": "fb_fictif"');
  const avant = arbre(runtimeDir);
  await rejet(() => maintenance.preparer({ operation: "restauration", sauvegarde: r.sauvegarde_creee }), 409, /corrompu : brands\/resto-afrik\/calendar\.json/);
  assert.deepEqual(arbre(runtimeDir), avant, "données inchangées");
});

test("V-11 démarrage : calendrier corrompu → initialisation du registre reportée (rien d'inscrit), puis faite une fois réparé", async () => {
  store.write("calendar", [contenu(1)], BRAND);
  const sain = fs.readFileSync(calendrier());
  fs.writeFileSync(calendrier(), "{");
  const d = await maintenance.demarrer();
  assert.equal(d.ok, true);
  assert.ok(d.messages.some((m) => /registre des publications reportée.*calendar\.json/.test(m)), d.messages.join(" | "));
  assert.equal(registre.lire(runtimeDir).epoque, null, "époque non fixée");
  fs.writeFileSync(calendrier(), sain);
  const d2 = await maintenance.demarrer();
  assert.equal(d2.ok, true);
  assert.ok(registre.lire(runtimeDir).epoque, "registre initialisé après réparation");
});

// ---------------------------------------------------------------------------
// Temporaires orphelins : exclus des sauvegardes et des restaurations
// ---------------------------------------------------------------------------
test("V-11 temporaires orphelins : ni sauvegardés ni restaurés, jamais supprimés", async () => {
  etatDeTravail();
  const nom = `.calendar.json.abcdef012345${TEMP_SUFFIX}`;
  fs.writeFileSync(path.join(path.dirname(calendrier()), nom), "[{tronqué");
  const p = await maintenance.preparer({ operation: "reinitialisation", perimetre: "TOUT" });
  const r = await maintenance.executer({ operation: "reinitialisation", perimetre: "TOUT", jeton: p.jeton, phrase: p.phrase });
  const v = maintenance.verifierSauvegarde(r.sauvegarde_creee);
  assert.equal(v.ok, true, v.motif);
  assert.ok(!v.manifeste.fichiers.some((f) => f.chemin.endsWith(TEMP_SUFFIX)), "absent du manifeste");
  assert.ok(fs.existsSync(path.join(svDir, r.sauvegarde_creee, "donnees", "brands", BRAND, nom)), "laissé tel quel avec l'ancien état (jamais supprimé)");
  assert.deepEqual(temporaires(path.dirname(calendrier())), [], "absent du nouvel état");
  const p2 = await maintenance.preparer({ operation: "restauration", sauvegarde: r.sauvegarde_creee });
  await maintenance.executer({ operation: "restauration", sauvegarde: r.sauvegarde_creee, jeton: p2.jeton, phrase: p2.phrase });
  assert.deepEqual(temporaires(path.dirname(calendrier())), [], "non ramené par la restauration");
  assert.ok(store.read("calendar", BRAND).some((x) => x.id === "c-v11-1"));
});

// ---------------------------------------------------------------------------
// Écritures concurrentes (serveur réel, dossier temporaire)
// ---------------------------------------------------------------------------
function lancer(runtime) {
  const proc = lancerServeur(process.execPath, ["server.js"], {
    cwd: root,
    env: {
      ...process.env, PORT: "0", JURGENITA_DEMO: "1", JURGENITA_RUNTIME_DIR: runtime,
      JURGENITA_SECRETS_DIR: path.join(path.dirname(runtime), "secrets-serveur"), JURGENITA_SECRETS_BACKUP_DIR: path.join(path.dirname(runtime), "sd-serveur"),
      JURGENITA_NO_SCHEDULER: "1", GOOGLE_CLIENT_ID: "", GOOGLE_CLIENT_SECRET: "", META_ACCESS_TOKEN: "", TELEGRAM_BOT_TOKEN: "",
      TIKTOK_ACCESS_TOKEN: "", LINKEDIN_ACCESS_TOKEN: "", GOOGLE_BUSINESS_LOCATION: "", ANTHROPIC_API_KEY: "",
    },
  });
  let sortie = "";
  const pret = new Promise((resolve, reject) => {
    proc.stdout.on("data", (c) => { sortie += c; const m = String(sortie).match(/http:\/\/[\d.]+:(\d+)/); if (m) resolve(`http://127.0.0.1:${m[1]}`); });
    proc.stderr.on("data", (c) => { sortie += c; });
    proc.on("exit", (code) => reject(Object.assign(new Error(`arrêt (code ${code}) : ${sortie}`), { code })));
  }).then((b) => connecter(b, path.join(path.dirname(runtime), "secrets-serveur"))); // Lot 2b-1 : vraie session
  return { proc, pret };
}
const arreter = (proc) => new Promise((r) => { if (proc.exitCode !== null || proc.signalCode !== null) return r(); proc.on("exit", r); proc.kill(); });

test("V-11 concurrence : 50 ajouts HTTP simultanés → 50 contenus, identifiants uniques, aucune perte ; fichier corrompu → 409", async () => {
  const base = fs.mkdtempSync(path.join(tmp, "srv-"));
  const rt = path.join(base, "runtime");
  const { proc, pret } = lancer(rt);
  try {
    const url = await pret;
    const avant = (await (await realFetch(`${url}/api/data/calendar?marque=${BRAND}`, { headers: { "x-jurgenita": "1", cookie: cookiePour(url) } })).json()).length;
    const reponses = await Promise.all(Array.from({ length: 50 }, (_, i) => realFetch(`${url}/api/calendar?marque=${BRAND}`, {
      method: "POST", headers: { "x-jurgenita": "1", cookie: cookiePour(url), "content-type": "application/json" }, body: JSON.stringify({ sujet: `Concurrent fictif ${i}`, plateforme: "Facebook", date: "2026-02-01" }),
    })));
    assert.deepEqual(reponses.map((r) => r.status), Array(50).fill(200));
    const crees = await Promise.all(reponses.map((r) => r.json()));
    assert.equal(new Set(crees.map((c) => c.id)).size, 50, "identifiants uniques");
    const liste = await (await realFetch(`${url}/api/data/calendar?marque=${BRAND}`, { headers: { "x-jurgenita": "1", cookie: cookiePour(url) } })).json();
    assert.equal(liste.length, avant + 50, "aucun ajout perdu");
    for (let i = 0; i < 50; i++) assert.equal(liste.filter((x) => x.sujet === `Concurrent fictif ${i}`).length, 1);
    const fichier = path.join(rt, "brands", BRAND, "calendar.json");
    assert.equal(JSON.parse(fs.readFileSync(fichier, "utf8")).length, avant + 50, "fichier sur disque complet et valide");
    assert.deepEqual(temporaires(path.dirname(fichier)), []);
    // Corruption pendant que le serveur tourne : 409 explicite, sans extrait, rien d'écrasé.
    fs.writeFileSync(fichier, `[{"sujet": "${SECRET}"`);
    const lecture = await realFetch(`${url}/api/data/calendar?marque=${BRAND}`, { headers: { "x-jurgenita": "1", cookie: cookiePour(url) } });
    assert.equal(lecture.status, 409);
    const corps = await lecture.text();
    assert.match(corps, /corrompu/);
    assert.ok(!corps.includes(SECRET));
    const ajout = await realFetch(`${url}/api/calendar?marque=${BRAND}`, { method: "POST", headers: { "x-jurgenita": "1", cookie: cookiePour(url), "content-type": "application/json" }, body: "{}" });
    assert.equal(ajout.status, 409);
    assert.equal(fs.readFileSync(fichier, "utf8"), `[{"sujet": "${SECRET}"`);
  } finally { await arreter(proc); }
});
