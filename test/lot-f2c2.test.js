// F2c-2 : publication programmée dans le fuseau de la marque (src/temps.js),
// aucune heure de remplacement (D-d), refus d'approuver ou d'envoyer au client
// sans date et heure valides (Q1), rapport de migration (D-c).
// Données fictives uniquement, dossiers temporaires, réseau social simulé :
// aucun appel externe.
import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { fileURLToPath, pathToFileURL } from "node:url";
import { lancerServeur, ouvrirSession, requete } from "./aide-session.js";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "jurgenita-f2c2-"));
const runtimeDir = path.join(tmp, "runtime");
Object.assign(process.env, {
  JURGENITA_RUNTIME_DIR: runtimeDir,
  JURGENITA_SECRETS_DIR: path.join(tmp, "secrets"),
  JURGENITA_SECRETS_BACKUP_DIR: path.join(tmp, "sauvegardes"),
  // Accès fictifs, associés explicitement à resto-afrik (V-03).
  JURGENITA_ENV_MARQUE: "resto-afrik",
  META_ACCESS_TOKEN: "EAAFICTIFF2C2JETONXXXXXXXXXXXXXXXXX", META_IG_USER_ID: "ig-fictif", META_PAGE_ID: "page-fictive",
  TIKTOK_ACCESS_TOKEN: "", LINKEDIN_ACCESS_TOKEN: "", GOOGLE_BUSINESS_LOCATION: "",
});
const BRAND = "resto-afrik";
const AUTRE = "kora";

// ---------- Réseau social simulé ----------
const reseau = { appels: [], attente: 0 };
let n = 0;
const realFetch = globalThis.fetch;
globalThis.fetch = async (url, options = {}) => {
  const u = new URL(String(url));
  if (u.hostname !== "graph.facebook.com") throw new Error(`appel réseau inattendu : ${u.hostname}`);
  reseau.appels.push({ chemin: u.pathname, body: options.body ? String(options.body) : "" });
  await new Promise((r) => setTimeout(r, reseau.attente));
  return { ok: true, status: 200, json: async () => ({ id: `fb_post_${++n}` }) };
};
const publications = () => reseau.appels.filter((a) => /\/(media_publish|feed|photos)$/.test(a.chemin));

let store;
let sources;
let publisher;
let A;
let temps;
before(async () => {
  store = await import("../src/store.js");
  sources = await import("../src/sources.js");
  publisher = await import("../src/publisher.js");
  A = await import("../src/approbation.js");
  temps = await import("../src/temps.js");
});
after(() => {
  globalThis.fetch = realFetch;
  fs.rmSync(tmp, { recursive: true, force: true });
});

const Z = (s) => new Date(s);
const MN = 60_000;
const contenu = (id, extra = {}) => {
  const x = { id, date: "2026-12-10", heure: "18:00", plateforme: "Facebook", format: "Post", sujet: `Sujet ${id}`, legende: `Légende ${id}`, image_url: "", statut: "approuvé", ...extra };
  return x.statut === "approuvé" && !("approbation" in extra) ? { ...x, approbation: A.nouvelleApprobation(x, "agence") } : x;
};
const fichierMarque = (marque, nom) => path.join(runtimeDir, "brands", marque, `${nom}.json`);
const etat = (id, marque = BRAND) => sources.calendar(marque).find((x) => x.id === id);
const messages = [];
const notifier = async (m) => { messages.push(m); };

beforeEach(() => {
  reseau.appels = [];
  reseau.attente = 0;
  messages.length = 0;
  if (store.enMaintenance()) store.finMaintenance();
  publisher._reinitialiserSignalementsPourTests();
  store.write("calendar", [], BRAND);
  store.write("calendar", [], AUTRE);
  store.write("profile", { marque: "Resto fictif", fuseau: "Africa/Douala" }, BRAND);
  store.write("profile", { marque: "Kora fictive" }, AUTRE);
  fs.rmSync(path.join(runtimeDir, ".registre-publications.jsonl"), { force: true });
});

// ---------------------------------------------------------------------------
// U1 — fuseau de la marque, indépendant du fuseau du serveur
// ---------------------------------------------------------------------------
const CAS_FUSEAUX = [
  ["Africa/Douala", "2026-12-10", "18:00", "2026-12-10T17:00:00Z"],
  ["Europe/Paris", "2026-07-01", "18:00", "2026-07-01T16:00:00Z"],
  ["Europe/Paris", "2026-12-01", "18:00", "2026-12-01T17:00:00Z"],
  ["America/New_York", "2026-07-01", "18:00", "2026-07-01T22:00:00Z"],
  ["Asia/Kathmandu", "2026-07-01", "18:00", "2026-07-01T12:15:00Z"],
];

test("F2c-2 U1 : heure due dans le fuseau de la marque (Douala, Paris été/hiver, New York, Katmandou) ; même résultat quel que soit TZ", () => {
  for (const [fuseau, date, heure, attendu] of CAS_FUSEAUX) {
    const p = A.programmation({ date, heure }, fuseau);
    assert.equal(p.ok, true, fuseau);
    assert.equal(new Date(p.instant).toISOString(), new Date(attendu).toISOString(), `${fuseau} ${date} ${heure}`);
  }
  // Sous-processus : TZ du serveur différent, résultat identique.
  const script = `import { programmation } from ${JSON.stringify(pathToFileURL(path.join(root, "src", "approbation.js")).href)};
const cas = ${JSON.stringify(CAS_FUSEAUX)};
console.log(JSON.stringify(cas.map(([f, d, h]) => programmation({ date: d, heure: h }, f))));`;
  const sorties = ["UTC", "Europe/Paris", "America/New_York", "Asia/Tokyo"].map((tz) => {
    const r = spawnSync(process.execPath, ["--input-type=module", "-e", script], { env: { ...process.env, TZ: tz, NODE_OPTIONS: "" }, encoding: "utf8" });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout;
  });
  assert.equal(new Set(sorties).size, 1, "résultat indépendant de TZ");
  assert.deepEqual(JSON.parse(sorties[0]).map((p) => new Date(p.instant).toISOString()), CAS_FUSEAUX.map((c) => new Date(c[3]).toISOString()));
});

// ---------------------------------------------------------------------------
// U2 — une minute avant / à l'heure / une seule publication
// ---------------------------------------------------------------------------
test("F2c-2 U2 : une minute avant rien ne part ; à l'heure exacte publication ; une seule publication sur plusieurs passages", async () => {
  // Un identifiant par cas : le registre des publications (V-12) refuse de republier un identifiant déjà publié.
  for (const [i, [fuseau, date, heure, attendu]] of CAS_FUSEAUX.entries()) {
    const id = `u2-${i}`;
    publisher._reinitialiserSignalementsPourTests();
    reseau.appels = [];
    store.write("profile", { marque: "Resto fictif", fuseau }, BRAND);
    store.write("calendar", [contenu(id, { date, heure })], BRAND);
    const t = Z(attendu).getTime();
    await publisher.tick(notifier, new Date(t - MN));
    assert.equal(publications().length, 0, `${fuseau} : rien une minute avant`);
    assert.equal(etat(id).statut, "approuvé");
    await publisher.tick(notifier, new Date(t));
    assert.equal(publications().length, 1, `${fuseau} : publié à l'heure`);
    assert.equal(etat(id).statut, "publié");
    await publisher.tick(notifier, new Date(t + MN));
    await publisher.tick(notifier, new Date(t + 60 * MN));
    assert.equal(publications().length, 1, `${fuseau} : une seule publication`);
  }
});

// ---------------------------------------------------------------------------
// U3 — heure inexistante
// ---------------------------------------------------------------------------
test("F2c-2 U3 : heure inexistante (Paris, 29 mars 2026 02:30) → instant ajusté (03:00), message « horaire ajusté »", async () => {
  store.write("profile", { marque: "Resto fictif", fuseau: "Europe/Paris" }, BRAND);
  store.write("calendar", [contenu("c1", { date: "2026-03-29", heure: "02:30" })], BRAND);
  await publisher.tick(notifier, Z("2026-03-29T00:59:00Z"));
  assert.equal(publications().length, 0);
  await publisher.tick(notifier, Z("2026-03-29T01:00:00Z"));
  assert.equal(publications().length, 1);
  const m = messages.find((x) => x.startsWith("✅"));
  assert.ok(m, messages.join("\n"));
  assert.ok(m.endsWith("\n\nL'heure programmée de 02:30 n'existe pas ce jour-là. L'horaire a été ajusté à 03:00."), m);
  assert.ok(!/publié à 03:00/.test(m), "ne prétend pas l'instant effectif de la publication");
  // Contenu de démonstration : même ligne dans le rappel « à publier manuellement ».
  publisher._reinitialiserSignalementsPourTests();
  messages.length = 0;
  store.write("calendar", [contenu("d1", { demo: true, date: "2026-03-29", heure: "02:30" })], BRAND);
  await publisher.tick(notifier, Z("2026-03-29T01:00:00Z"));
  assert.equal(etat("d1").statut, "à publier manuellement");
  assert.ok(messages.some((x) => x.startsWith("⏰") && x.endsWith("L'horaire a été ajusté à 03:00.")), messages.join("\n"));
});

// ---------------------------------------------------------------------------
// U4 — heure répétée
// ---------------------------------------------------------------------------
test("F2c-2 U4 : heure répétée (Paris, 25 octobre 2026 02:30) → première occurrence, une seule publication, aucun message d'ajustement", async () => {
  store.write("profile", { marque: "Resto fictif", fuseau: "Europe/Paris" }, BRAND);
  store.write("calendar", [contenu("c1", { date: "2026-10-25", heure: "02:30" })], BRAND);
  await publisher.tick(notifier, Z("2026-10-25T00:29:00Z"));
  assert.equal(publications().length, 0);
  await publisher.tick(notifier, Z("2026-10-25T00:30:00Z"));
  assert.equal(publications().length, 1, "première occurrence");
  await publisher.tick(notifier, Z("2026-10-25T01:30:00Z"));
  assert.equal(publications().length, 1, "jamais une seconde fois à la seconde occurrence");
  assert.ok(!messages.some((x) => /ajusté/.test(x)));
});

// ---------------------------------------------------------------------------
// U5 — contenus non programmables : jamais publiés, rien d'écrit, un seul signalement
// ---------------------------------------------------------------------------
test("F2c-2 U5 : date absente, heure absente, date/heure invalides, hors domaine → jamais publiés, fichier inchangé, un seul signalement par cause", async () => {
  const cas = [
    ["h0", { heure: "" }, "HEURE_ABSENTE"],
    ["d0", { date: "" }, "DATE_ABSENTE"],
    ["d1", { date: "2026-02-30" }, "DATE_HEURE_INVALIDE"],
    ["d2", { heure: "25:00" }, "DATE_HEURE_INVALIDE"],
    ["d3", { date: "2150-01-01", heure: "10:00" }, "HORS_DOMAINE"],
  ];
  // Écrits directement (données antérieures à F2c-2) : l'API les refuse désormais.
  fs.writeFileSync(fichierMarque(BRAND, "calendar"), JSON.stringify(cas.map(([id, extra]) => contenu(id, extra))));
  const avant = fs.readFileSync(fichierMarque(BRAND, "calendar"));
  const resultats = [];
  for (const t of ["2026-06-01T09:00:00Z", "2026-06-01T09:01:00Z", "2099-06-01T00:00:00Z"]) {
    resultats.push(await publisher.tick(notifier, Z(t)));
  }
  assert.equal(publications().length, 0, "jamais publiés");
  assert.deepEqual(fs.readFileSync(fichierMarque(BRAND, "calendar")), avant, "fichier identique octet pour octet (statuts et données inchangés)");
  assert.deepEqual(resultats[0].map((r) => [r.id, r.probleme, r.statut]).sort(), cas.map(([id, , code]) => [id, code, "approuvé"]).sort());
  assert.deepEqual(resultats[1], [], "aucun nouveau signalement au passage suivant");
  assert.deepEqual(resultats[2], []);
  for (const [id] of cas) assert.equal(messages.filter((m) => m.includes(`« Sujet ${id} »`)).length, 1, `un seul message pour ${id}`);
  assert.ok(messages.every((m) => /ne sera pas publié/.test(m) && /fuseau Africa\/Douala/.test(m)));
});

// ---------------------------------------------------------------------------
// U6 — fuseau incohérent (ErreurTemps) : sous-processus, Intl falsifié pour un fuseau
// ---------------------------------------------------------------------------
test("F2c-2 U6 : FUSEAU_INCOHERENT (décalage simulé instable) → jamais publié, signalé, statut inchangé", () => {
  const d = fs.mkdtempSync(path.join(tmp, "u6-"));
  const script = `
const Base = Intl.DateTimeFormat;
// Pour Asia/Tokyo uniquement : l'heure lue avance d'une heure une heure sur deux (incohérent).
class Faux extends Base {
  constructor(l, o) { super(l, o); this.tz = o?.timeZone; this.base = new Base(l, o); }
  formatToParts(t) {
    if (this.tz !== "Asia/Tokyo") return super.formatToParts(t);
    const ms = typeof t === "number" ? t : t.getTime();
    return this.base.formatToParts(ms + (Math.floor(ms / 3600000) % 2 ? 3600000 : 0));
  }
}
Intl.DateTimeFormat = Faux;
const store = await import(${JSON.stringify(pathToFileURL(path.join(root, "src", "store.js")).href)});
const A = await import(${JSON.stringify(pathToFileURL(path.join(root, "src", "approbation.js")).href)});
const publisher = await import(${JSON.stringify(pathToFileURL(path.join(root, "src", "publisher.js")).href)});
const appels = [];
globalThis.fetch = async (u) => { appels.push(String(u)); return { ok: true, status: 200, json: async () => ({ id: "x" }) }; };
const x = { id: "t1", date: "2026-06-01", heure: "10:00", plateforme: "Facebook", format: "Post", sujet: "Tokyo", legende: "L", image_url: "", statut: "approuvé" };
store.write("calendar", [{ ...x, approbation: A.nouvelleApprobation(x, "agence") }], "resto-afrik");
store.write("calendar", [], "kora");
store.write("profile", { fuseau: "Asia/Tokyo" }, "resto-afrik");
store.write("profile", {}, "kora");
const msgs = [];
const r1 = await publisher.tick(async (m) => { msgs.push(m); }, new Date("2026-06-02T00:00:00Z"));
const r2 = await publisher.tick(async (m) => { msgs.push(m); }, new Date("2026-06-02T00:01:00Z"));
console.log(JSON.stringify({ code: A.programmation(x, "Asia/Tokyo").code, r1, r2, appels, msgs, statut: store.read("calendar", "resto-afrik")[0].statut }));
`;
  const r = spawnSync(process.execPath, ["--input-type=module", "-e", script], {
    encoding: "utf8",
    env: { ...process.env, NODE_OPTIONS: "", JURGENITA_RUNTIME_DIR: path.join(d, "rt"), JURGENITA_SECRETS_DIR: path.join(d, "s"), JURGENITA_SECRETS_BACKUP_DIR: path.join(d, "sb") },
  });
  assert.equal(r.status, 0, r.stderr);
  const res = JSON.parse(r.stdout.trim().split("\n").pop());
  assert.equal(res.code, "FUSEAU_INCOHERENT");
  assert.deepEqual(res.appels, [], "aucun appel au réseau social");
  assert.equal(res.statut, "approuvé", "statut inchangé");
  assert.deepEqual(res.r1, [{ marque: "resto-afrik", id: "t1", statut: "approuvé", probleme: "FUSEAU_INCOHERENT" }]);
  assert.deepEqual(res.r2, []);
  assert.equal(res.msgs.length, 1);
  assert.match(res.msgs[0], /heure incalculable de façon sûre dans ce fuseau \(fuseau Asia\/Tokyo\)/);
});

// ---------------------------------------------------------------------------
// U7 — fuseau du profil ; profil illisible
// ---------------------------------------------------------------------------
test("F2c-2 U7 : profil lisible sans fuseau valide → Africa/Douala ; profil illisible → marque bloquée (jamais Douala), autres marques traitées, reprise après réparation", async () => {
  for (const [i, profil] of [{ marque: "R" }, { marque: "R", fuseau: "" }, { marque: "R", fuseau: "Not/AZone" }, { marque: "R", fuseau: 42 }].entries()) {
    publisher._reinitialiserSignalementsPourTests();
    reseau.appels = [];
    store.write("profile", profil, BRAND);
    store.write("calendar", [contenu(`u7-${i}`, { date: "2026-12-10", heure: "18:00" })], BRAND);
    await publisher.tick(notifier, Z("2026-12-10T16:59:00Z"));
    assert.equal(publications().length, 0, JSON.stringify(profil));
    await publisher.tick(notifier, Z("2026-12-10T17:00:00Z"));
    assert.equal(publications().length, 1, `Douala : ${JSON.stringify(profil)}`);
  }

  for (const [i, illisible] of ["{ pas du json", "[]", "null"].entries()) {
    publisher._reinitialiserSignalementsPourTests();
    reseau.appels = [];
    messages.length = 0;
    store.write("calendar", [contenu(`u7-illisible-${i}`, { date: "2026-12-10", heure: "18:00" })], BRAND);
    store.write("calendar", [contenu("k1", { demo: true, date: "2026-12-10", heure: "18:00" })], AUTRE);
    fs.writeFileSync(fichierMarque(BRAND, "profile"), illisible);
    const avant = fs.readFileSync(fichierMarque(BRAND, "calendar"));
    // Bien après l'heure dans tous les fuseaux : jamais de repli sur Douala.
    const r1 = await publisher.tick(notifier, Z("2026-12-11T12:00:00Z"));
    const r2 = await publisher.tick(notifier, Z("2026-12-11T12:01:00Z"));
    assert.equal(publications().length, 0, `rien n'est publié (${illisible})`);
    assert.deepEqual(fs.readFileSync(fichierMarque(BRAND, "calendar")), avant);
    assert.equal(etat("k1", AUTRE).statut, "à publier manuellement", "l'autre marque est traitée");
    assert.deepEqual(r1.filter((x) => x.marque === BRAND), [{ marque: BRAND, statut: null, probleme: "PROFIL_ILLISIBLE" }]);
    assert.deepEqual(r2.filter((x) => x.marque === BRAND), [], "signalé une seule fois");
    assert.equal(messages.filter((m) => /profil illisible/.test(m)).length, 1);
    // Réparation : reprise au passage suivant, clé oubliée.
    store.write("profile", { marque: "R", fuseau: "Europe/Paris" }, BRAND);
    await publisher.tick(notifier, Z("2026-12-11T12:02:00Z"));
    assert.equal(publications().length, 1, "publié après réparation");
    assert.ok(![...publisher._signalementsPourTests().keys()].some((k) => k.includes("PROFIL_ILLISIBLE")), "clé purgée");
  }
});

// ---------------------------------------------------------------------------
// Serveur de test (U8, U9, U10, U12)
// ---------------------------------------------------------------------------
const H = { "x-jurgenita": "1" };
function lancer(nom, envSup = {}) {
  const d = path.join(tmp, nom);
  fs.mkdirSync(d, { recursive: true });
  const s = { d, secrets: path.join(d, "s"), runtime: path.join(d, "rt") };
  const env = {
    ...process.env, PORT: "0", JURGENITA_DEMO: "1", JURGENITA_NO_SCHEDULER: "1", HOST: "",
    JURGENITA_RUNTIME_DIR: s.runtime, JURGENITA_SECRETS_DIR: s.secrets, JURGENITA_SECRETS_BACKUP_DIR: path.join(d, "sd"),
    META_ACCESS_TOKEN: "", META_IG_USER_ID: "", META_PAGE_ID: "", JURGENITA_ENV_MARQUE: "", TELEGRAM_BOT_TOKEN: "", GOOGLE_CLIENT_ID: "", GOOGLE_CLIENT_SECRET: "",
    TIKTOK_ACCESS_TOKEN: "", LINKEDIN_ACCESS_TOKEN: "", ANTHROPIC_API_KEY: "",
    JURGENITA_URL_PUBLIQUE: "", JURGENITA_PROXY_DE_CONFIANCE: "", JURGENITA_ALLOWED_HOSTS: "", JURGENITA_PROXY_PORT: "", JURGENITA_PROXY_HOST: "",
    JURGENITA_MARQUEUR_ADMIN: "", JURGENITA_VALIDATION_JOURS: "", NODE_OPTIONS: "",
    ...envSup,
  };
  s.demarrer = () => {
    const proc = lancerServeur(process.execPath, ["server.js"], { cwd: root, env });
    s.sortie = "";
    s.fin = new Promise((r) => proc.on("exit", (code) => r(code)));
    s.pret = new Promise((resolve, reject) => {
      proc.stdout.on("data", (c) => { s.sortie += c; const m = s.sortie.match(/en ligne — http:\/\/[\d.]+:(\d+)/); if (m) resolve(`http://127.0.0.1:${m[1]}`); });
      proc.stderr.on("data", (c) => { s.sortie += c; });
      s.fin.then((code) => reject(new Error(`arrêt (code ${code}) : ${s.sortie}`)));
    });
    s.pret.catch(() => {});
    s.arreter = () => { if (proc.exitCode === null) proc.kill(); return s.fin; };
    return s.pret;
  };
  s.fichier = (marque, nom) => path.join(s.runtime, "brands", marque, `${nom}.json`);
  return s;
}
async function outils(base, s) {
  const cookie = await ouvrirSession(base, s.secrets);
  const admin = (methode, chemin, corps, marque = AUTRE) => requete(base, methode, chemin, { headers: { ...H, cookie, "x-marque": marque }, corps });
  const client = (jeton, corps) => requete(base, corps === undefined ? "GET" : "POST", "/api/validation", { headers: { ...H, "x-validation": jeton }, corps });
  const generer = async () => {
    const r = await admin("POST", "/api/brand/validation-link", {});
    assert.equal(r.status, 200, r.texte);
    return r.json.chemin.split("#")[1];
  };
  const item = async (id) => (await admin("GET", "/api/data/calendar")).json.find((c) => c.id === id);
  const creer = async (extra = {}) => {
    const c = await admin("POST", "/api/calendar", { date: "2027-02-10", heure: "10:00", plateforme: "Facebook", format: "Post", sujet: "S", legende: "L", image_url: "", ...extra });
    assert.equal(c.status, 200, c.texte);
    return c.json.id;
  };
  return { admin, client, generer, item, creer };
}
const lire = (f) => fs.readFileSync(f, "utf8");
const ajouter = (s, marque, items) => {
  const f = s.fichier(marque, "calendar");
  fs.writeFileSync(f, JSON.stringify([...JSON.parse(lire(f)), ...items]));
};

test("F2c-2 U8 : refus d'approuver ou d'envoyer au client sans date et heure valides (agence 400, client 409), rien n'est écrit ; profil illisible → refus", async () => {
  const s = lancer("u8");
  const base = await s.demarrer();
  try {
    const o = await outils(base, s);
    const cal = s.fichier(AUTRE, "calendar");
    const refuse = async (corps, attendu = 400) => {
      const avant = lire(cal);
      const r = await o.admin("POST", "/api/calendar/update", corps);
      assert.equal(r.status, attendu, `${JSON.stringify(corps)} : ${r.texte}`);
      assert.equal(lire(cal), avant, "rien n'est écrit");
      return r;
    };
    // Agence : approbation ou envoi au client, sans heure, sans date, date invalide, hors domaine.
    for (const manque of [{ heure: "" }, { date: "" }, { date: "2150-03-01" }]) {
      const id = await o.creer(manque);
      for (const statut of ["approuvé", "en validation"]) {
        const r = await refuse({ id, statut });
        assert.match(r.json.erreur, /Rien n'a été modifié/);
      }
    }
    // Contenu approuvé : vider la date ou l'heure, ou date invalide → refus.
    const ok = await o.creer();
    assert.equal((await o.admin("POST", "/api/calendar/update", { id: ok, statut: "approuvé" })).status, 200);
    for (const ch of [{ date: "" }, { heure: "" }, { date: "2150-01-01" }]) await refuse({ id: ok, ...ch });
    assert.equal((await o.item(ok)).statut, "approuvé");
    // En validation : vider la date → refus.
    const ev = await o.creer();
    assert.equal((await o.admin("POST", "/api/calendar/update", { id: ev, statut: "en validation" })).status, 200);
    await refuse({ id: ev, date: "" });

    // Q1 / V-08 : une modification qui RETIRE l'approbation d'un ancien contenu sans heure → refus de toute la modification.
    const ancien = { id: "ancien-sans-heure", date: "2027-02-11", heure: "", plateforme: "Facebook", format: "Post", sujet: "Ancien", legende: "L", image_url: "", statut: "approuvé" };
    ajouter(s, AUTRE, [{ ...ancien, approbation: A.nouvelleApprobation(ancien, "client") }]);
    const r = await refuse({ id: ancien.id, legende: "Nouvelle légende" });
    assert.match(r.json.erreur, /retire l'approbation/);
    // … mais la même modification AVEC une heure valide passe, et retire bien l'approbation.
    const r2 = await o.admin("POST", "/api/calendar/update", { id: ancien.id, legende: "Nouvelle légende", heure: "11:00" });
    assert.equal(r2.status, 200, r2.texte);
    assert.equal((await o.item(ancien.id)).statut, "en validation");
    assert.equal((await o.item(ancien.id)).approbation, null);

    // Client : approbation d'un ancien contenu en validation sans date → 409, rien d'écrit.
    const sansDate = { id: "client-sans-date", date: "", heure: "10:00", plateforme: "Facebook", format: "Post", sujet: "Client", legende: "L", image_url: "", statut: "en validation" };
    ajouter(s, AUTRE, [sansDate]);
    const jeton = await o.generer();
    const avant = lire(cal);
    const d = await o.client(jeton, { id: sansDate.id, decision: "approuver", version: A.empreinte(sansDate) });
    assert.equal(d.status, 409, d.texte);
    assert.match(d.json.erreur, /date et son heure de publication/);
    assert.equal(lire(cal), avant);
    // Une demande de modification reste possible.
    assert.equal((await o.client(jeton, { id: sansDate.id, decision: "modifier", version: A.empreinte(sansDate), commentaire: "Ajoutez la date" })).status, 200);

    // Profil illisible : approbation refusée (409), rien d'écrit, jamais Douala par défaut.
    const p = await o.creer();
    fs.writeFileSync(s.fichier(AUTRE, "profile"), "{ illisible");
    await refuse({ id: p, statut: "approuvé" }, 409);
  } finally { await s.arreter(); }
});

test("F2c-2 U9 : V-08 intact — empreinte et CHAMPS_PUBLIABLES inchangés ; déplacer la date garde l'approbation ; modification valide → approbation retirée", async () => {
  assert.deepEqual(A.CHAMPS_PUBLIABLES, ["plateforme", "format", "sujet", "legende", "image_url"]);
  // Valeur de référence calculée sur main (55a941e), avant F2c-2.
  assert.equal(A.empreinte({ plateforme: "Facebook", format: "Post", sujet: "S", legende: "L", image_url: "" }), "160bc14114eb584bffd73957b9207b9408c69eaa4f6dbdbb40bfc23601e218d5");
  assert.equal(A.empreinte({ plateforme: "Facebook", format: "Post", sujet: "S", legende: "L", image_url: "", date: "2027-01-01", heure: "10:00" }), A.empreinte({ plateforme: "Facebook", format: "Post", sujet: "S", legende: "L", image_url: "", date: "", heure: "" }), "date et heure hors empreinte");
  const s = lancer("u9");
  const base = await s.demarrer();
  try {
    const o = await outils(base, s);
    const id = await o.creer();
    assert.equal((await o.admin("POST", "/api/calendar/update", { id, statut: "approuvé" })).status, 200);
    const approuve = await o.item(id);
    const r = await o.admin("POST", "/api/calendar/update", { id, date: "2027-03-01", heure: "07:45" });
    assert.equal(r.status, 200, r.texte);
    const apres = await o.item(id);
    assert.equal(apres.statut, "approuvé");
    assert.deepEqual(apres.approbation, approuve.approbation, "approbation conservée");
    // Modification d'un champ publiable, programmation valide → approbation retirée (agence → brouillon).
    const r2 = await o.admin("POST", "/api/calendar/update", { id, sujet: "Autre sujet" });
    assert.equal(r2.status, 200, r2.texte);
    const fin = await o.item(id);
    assert.equal(fin.statut, "brouillon");
    assert.equal(fin.approbation, null, "jamais une approbation devenue invalide");
  } finally { await s.arreter(); }
});

// ---------------------------------------------------------------------------
// U10, U11 — rapport de démarrage et script de prévisualisation
// ---------------------------------------------------------------------------
const DONNEES_RAPPORT = {
  [BRAND]: {
    profil: { marque: "Resto fictif", fuseau: "Europe/Paris" },
    calendrier: [
      { id: "a", date: "2027-03-10", heure: "18:00", plateforme: "Facebook", sujet: "Change", statut: "approuvé" },
      { id: "b", date: "2027-03-10", heure: "", plateforme: "Facebook", sujet: "Sans heure", statut: "approuvé" },
      { id: "c", date: "", heure: "10:00", plateforme: "Facebook", sujet: "Sans date", statut: "approuvé" },
      { id: "e", date: "2027-13-01", heure: "10:00", plateforme: "Facebook", sujet: "Mois 13", statut: "approuvé" },
      { id: "f", date: "2027-02-30", heure: "10:00", plateforme: "Facebook", sujet: "30 février", statut: "approuvé" },
      { id: "g", date: "2026-01-01", heure: "10:00", plateforme: "Facebook", sujet: "Passé", statut: "approuvé" },
      { id: "h", date: "2027-03-10", heure: "18:00", plateforme: "Facebook", sujet: "Brouillon", statut: "brouillon" },
      { id: "i", date: "2027-03-10", heure: "", plateforme: "Facebook", sujet: "Démo", statut: "approuvé", demo: true },
    ],
  },
  [AUTRE]: {
    profil: { marque: "Kora fictive" },
    calendrier: [{ id: "k", date: "2027-03-10", heure: "18:00", plateforme: "Instagram", sujet: "Kora", statut: "approuvé" }],
  },
};
const LIGNES_ATTENDUES = [
  "INSTANT_CHANGE : Resto-Afrik — « Change » (Facebook, programmé 2027-03-10 18:00)\n      avant : 2027-03-10 23:00 UTC [heure du serveur, fuseau America/New_York]\n      après : 2027-03-10 18:00 [fuseau de la marque Europe/Paris] = 2027-03-10 17:00 UTC",
  "DEVIENT_NON_PUBLIABLE : Resto-Afrik — « Sans heure » (Facebook, programmé 2027-03-10 sans heure)\n      avant : 2027-03-10 14:00 UTC [heure du serveur, fuseau America/New_York]\n      après : jamais publié : heure absente [fuseau de la marque Europe/Paris]",
  "DATE_HEURE_ABSENTE_OU_INVALIDE : Resto-Afrik — « Sans date » (Facebook, programmé sans date 10:00)\n      avant : jamais publié\n      après : jamais publié : date absente [fuseau de la marque Europe/Paris]",
  "DATE_HEURE_ABSENTE_OU_INVALIDE : Resto-Afrik — « Mois 13 » (Facebook, programmé 2027-13-01 10:00)\n      avant : jamais publié\n      après : jamais publié : date ou heure invalide [fuseau de la marque Europe/Paris]",
  "DEVIENT_NON_PUBLIABLE : Resto-Afrik — « 30 février » (Facebook, programmé 2027-02-30 10:00)\n      avant : 2027-03-02 15:00 UTC [heure du serveur, fuseau America/New_York]\n      après : jamais publié : date ou heure invalide [fuseau de la marque Europe/Paris]",
  "INSTANT_CHANGE : Maison Kora — « Kora » (Instagram, programmé 2027-03-10 18:00)\n      avant : 2027-03-10 23:00 UTC [heure du serveur, fuseau America/New_York]\n      après : 2027-03-10 18:00 [fuseau de la marque Africa/Douala] = 2027-03-10 17:00 UTC",
];
const ENTETE_ATTENDU = "Programmation (F2c-2) : 6 contenu(s) approuvé(s) concerné(s) — instant modifié : 2, devient non publiable : 2, date ou heure absente ou invalide : 2. Aucun statut n'a été modifié.";

const empreintesDossier = (dir) => {
  const res = {};
  const parcourir = (d) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) parcourir(p);
      else res[path.relative(dir, p)] = createHash("sha256").update(fs.readFileSync(p)).digest("hex");
    }
  };
  parcourir(dir);
  return res;
};

let serveurRapport;
test("F2c-2 U10 : rapport au démarrage — quatre catégories exactes, avant l'ouverture et avant le programmateur, aucun fichier modifié", async () => {
  const s = lancer("u10", { TZ: "America/New_York" });
  await s.demarrer();
  await s.arreter();
  for (const [marque, d] of Object.entries(DONNEES_RAPPORT)) {
    fs.mkdirSync(path.dirname(s.fichier(marque, "profile")), { recursive: true });
    fs.writeFileSync(s.fichier(marque, "profile"), JSON.stringify(d.profil));
    fs.writeFileSync(s.fichier(marque, "calendar"), JSON.stringify(d.calendrier));
  }
  const avant = { cal: lire(s.fichier(BRAND, "calendar")), kora: lire(s.fichier(AUTRE, "calendar")) };
  await s.demarrer();
  try {
    const sortie = s.sortie;
    const debut = sortie.indexOf("⚠ Programmation (F2c-2)");
    assert.ok(debut >= 0, sortie);
    assert.ok(debut < sortie.indexOf("en ligne"), "rapport avant l'ouverture du serveur");
    assert.ok(sortie.includes(`  ⚠ ${ENTETE_ATTENDU}\n`), sortie);
    for (const l of LIGNES_ATTENDUES) assert.ok(sortie.includes(`    ${l}\n`), `ligne attendue :\n${l}\n---\n${sortie}`);
    for (const absent of ["« Passé »", "« Brouillon »", "« Démo »"]) assert.ok(!sortie.includes(absent), absent);
    assert.equal(lire(s.fichier(BRAND, "calendar")), avant.cal, "aucun statut ni fichier modifié");
    assert.equal(lire(s.fichier(AUTRE, "calendar")), avant.kora);
    serveurRapport = s;
  } finally { await s.arreter(); }
  // Ordre dans le code : rapport, puis ouverture, puis programmateur (aucun contenu ne part avant le rapport).
  const src = lire(path.join(root, "server.js"));
  const iRapport = src.indexOf("approbation.rapportProgrammation(");
  const iEcoute = src.indexOf("server.listen(");
  const iProg = src.indexOf("const programmateur = creerProgrammateur(");
  assert.ok(iRapport > 0 && iEcoute > iRapport && iProg > iRapport, "rapport avant l'écoute et avant le programmateur");
});

test("F2c-2 U11 : script de prévisualisation — lecture seule, sans réseau ni secret, mêmes lignes que le rapport de démarrage", () => {
  assert.ok(serveurRapport, "U10 exécuté");
  const s = serveurRapport;
  const avant = empreintesDossier(s.d);
  const espion = `
import fs from "node:fs"; import net from "node:net"; import tls from "node:tls"; import cp from "node:child_process"; import { syncBuiltinESMExports } from "node:module";
const ecrire = fs.writeFileSync; const ev = []; const lectures = [];
const piege = (obj, nom, etiquette) => { const o = obj[nom]; if (typeof o !== "function") return; obj[nom] = function (...a) { ev.push(etiquette + nom); return o.apply(this, a); }; };
const lecture = (obj, nom) => { const o = obj[nom]; obj[nom] = function (p, ...r) { lectures.push(String(p)); return o.call(this, p, ...r); }; };
const C = fs.constants; const ECRIT = C.O_WRONLY | C.O_RDWR | C.O_CREAT | C.O_TRUNC | C.O_APPEND;
const ouverture = (obj, nom, etiquette) => { const o = obj[nom]; obj[nom] = function (p, flags, ...r) {
  const e = typeof flags === "number" ? (flags & ECRIT) !== 0 : flags !== undefined && flags !== null && /[wa+]/.test(String(flags));
  if (e) ev.push(etiquette + nom + " (écriture)"); else lectures.push(String(p));
  return o.call(this, p, flags, ...r); }; };
ouverture(fs, "openSync", "fs."); ouverture(fs, "open", "fs."); ouverture(fs.promises, "open", "fs.promises.");
lecture(fs, "readFileSync"); lecture(fs, "readdirSync"); lecture(fs, "existsSync"); lecture(fs, "statSync");
for (const n of ["writeFileSync","writeFile","appendFileSync","appendFile","mkdirSync","mkdir","rmSync","rm","unlinkSync","unlink","renameSync","rename","createWriteStream","copyFileSync","symlinkSync","truncateSync","mkdtempSync","chmodSync","chmod"]) piege(fs, n, "fs.");
for (const n of ["writeFile","appendFile","mkdir","rm","unlink","rename","copyFile","mkdtemp","chmod"]) piege(fs.promises, n, "fs.promises.");
for (const n of ["connect","createConnection"]) piege(net, n, "net.");
piege(net.Socket.prototype, "connect", "socket.");
piege(tls, "connect", "tls.");
for (const n of ["spawn","spawnSync","exec","execSync","execFile","execFileSync","fork"]) piege(cp, n, "child_process.");
globalThis.fetch = async () => { ev.push("fetch"); throw new Error("réseau interdit"); };
syncBuiltinESMExports();
process.on("exit", () => { ecrire(process.env.F2C2_RAPPORT, JSON.stringify({ ev, lectures })); });
`;
  const rapport = path.join(tmp, "u11-rapport.json");
  const r = spawnSync(process.execPath, ["--import", `data:text/javascript,${encodeURIComponent(espion)}`, path.join(root, "scripts", "liste-programmation.mjs")], {
    cwd: root, encoding: "utf8", timeout: 10_000,
    env: { ...process.env, NODE_OPTIONS: "", TZ: "America/New_York", F2C2_RAPPORT: rapport, JURGENITA_RUNTIME_DIR: s.runtime, JURGENITA_SECRETS_DIR: s.secrets, JURGENITA_SECRETS_BACKUP_DIR: path.join(s.d, "sd") },
  });
  assert.equal(r.status, 1, `code 1 : contenus concernés\n${r.stdout}${r.stderr}`);
  assert.equal(r.stderr, "");
  const res = JSON.parse(fs.readFileSync(rapport, "utf8"));
  assert.deepEqual(res.ev, [], "aucune écriture, connexion, processus ni appel réseau");
  // Lectures : sources du programme (src/, node_modules/zod) et données des marques, jamais les secrets.
  for (const brut of res.lectures) {
    const p = brut.startsWith("file:") ? fileURLToPath(brut) : path.resolve(brut);
    assert.ok(!p.startsWith(s.secrets) && !p.startsWith(path.join(s.d, "sd")), `secret lu : ${p}`);
    const relRt = path.relative(s.runtime, p).split(path.sep).join("/");
    const relRoot = path.relative(root, p).split(path.sep).join("/");
    const autorise = /^(brands\.json|brands\/[a-z0-9-]+\/(calendar|profile)\.json)$/.test(relRt)
      || /^(src\/[a-z0-9-]+\.js|scripts\/liste-programmation\.mjs|node_modules\/zod\/[A-Za-z0-9_./-]+\.js|data\/brands\.json|data\/brands\/[a-z0-9-]+\/(calendar|profile)\.json)$/.test(relRoot);
    assert.ok(autorise, `lecture inattendue : ${p}`);
  }
  // Lectures réellement observées (l'espion n'est pas vide) : calendrier et profil de chaque marque.
  for (const m of [BRAND, AUTRE]) for (const nom of ["calendar", "profile"]) assert.ok(res.lectures.includes(s.fichier(m, nom)), `${m}/${nom} lu`);
  assert.ok(r.stdout.includes("fuseau de ce processus (TZ) = America/New_York"), r.stdout);
  assert.ok(r.stdout.includes(`${ENTETE_ATTENDU}\n`), r.stdout);
  for (const l of LIGNES_ATTENDUES) {
    assert.ok(r.stdout.includes(`    ${l}\n`), l);
    assert.ok(s.sortie.includes(`    ${l}\n`), "même ligne que le rapport de démarrage");
  }
  assert.deepEqual(empreintesDossier(s.d), avant, "aucun fichier modifié");
});

// ---------------------------------------------------------------------------
// U12 — plus de 09:00 ; 18:00 à la création ; déduplication et purge ; Telegram en échec
// ---------------------------------------------------------------------------
test("F2c-2 U12 : aucun « 09:00 » dans le programmateur ni le serveur ; 18:00 à la création ; clé complète de déduplication ; purge ; échec Telegram réessayé sans bloquer", async () => {
  for (const f of ["src/publisher.js", "server.js"]) assert.ok(!lire(path.join(root, f)).includes("09:00"), f);
  assert.match(lire(path.join(root, "server.js")), /"POST \/api\/calendar": \(body, brand\) => store\.append\("calendar", \{ statut: "idée", heure: "18:00",/);
  // En production, un envoi Telegram en échec est signalé au programmateur (false), jamais compté comme délivré.
  assert.match(lire(path.join(root, "server.js")), /try \{ await telegram\.send\(text\); return true; \} catch \(err\) \{ console\.error\("\[telegram\]", err\.message\); return false; \}/);

  const ecrire = (extra) => fs.writeFileSync(fichierMarque(BRAND, "calendar"), JSON.stringify([contenu("c1", extra)]));
  const nb = () => messages.filter((m) => m.includes("« Sujet c1 »")).length;
  const T = (i) => Z(`2026-06-01T10:${String(i).padStart(2, "0")}:00Z`);
  ecrire({ heure: "" });
  await publisher.tick(notifier, T(0));
  await publisher.tick(notifier, T(1));
  assert.equal(nb(), 1, "même clé : un seul signalement");
  ecrire({ heure: "25:00" }); // nouvelle cause (et nouvelle heure)
  await publisher.tick(notifier, T(2));
  assert.equal(nb(), 2, "nouvelle cause : nouveau signalement");
  store.write("profile", { marque: "R", fuseau: "Europe/Paris" }, BRAND); // nouveau fuseau effectif
  await publisher.tick(notifier, T(3));
  assert.equal(nb(), 3, "nouveau fuseau : nouveau signalement");
  assert.equal(publisher._signalementsPourTests().size, 1, "anciennes clés purgées");
  const [cle] = publisher._signalementsPourTests().keys();
  assert.deepEqual(JSON.parse(cle), [BRAND, "c1", "2026-12-10", "25:00", "Europe/Paris", "DATE_HEURE_INVALIDE"]);
  ecrire({ heure: "18:00", date: "2027-01-01" }); // corrigé
  await publisher.tick(notifier, T(4));
  assert.equal(publisher._signalementsPourTests().size, 0, "contenu corrigé : clé oubliée");
  ecrire({ heure: "" });
  await publisher.tick(notifier, T(5));
  assert.equal(nb(), 4, "le problème réapparaît : signalé de nouveau");
  store.write("calendar", [], BRAND); // contenu supprimé
  await publisher.tick(notifier, T(6));
  assert.equal(publisher._signalementsPourTests().size, 0, "contenu supprimé : clé oubliée");

  // Telegram en échec : console une fois, envoi réessayé au passage suivant, autres marques traitées.
  publisher._reinitialiserSignalementsPourTests();
  ecrire({ heure: "" });
  store.write("calendar", [contenu("k1", { demo: true, date: "2026-01-01", heure: "10:00" })], AUTRE);
  const envois = [];
  let echec = true;
  const capricieux = async (m) => { envois.push(m); if (echec && /ne sera pas publié/.test(m)) throw new Error("Telegram indisponible (simulé)"); };
  const avertissements = [];
  const warn = console.warn;
  console.warn = (m) => avertissements.push(String(m));
  try {
    await publisher.tick(capricieux, T(10));
    assert.equal(etat("k1", AUTRE).statut, "à publier manuellement", "l'autre marque est traitée malgré l'échec");
    await publisher.tick(capricieux, T(11));
    echec = false;
    await publisher.tick(capricieux, T(12));
    await publisher.tick(capricieux, T(13));
  } finally { console.warn = warn; }
  assert.equal(envois.filter((m) => /« Sujet c1 »/.test(m)).length, 3, "2 échecs puis 1 succès, puis plus rien");
  assert.equal(avertissements.filter((m) => /« Sujet c1 »/.test(m)).length, 1, "console : une seule fois");
  // Notification qui renvoie false : non délivrée, réessayée.
  publisher._reinitialiserSignalementsPourTests();
  let appels = 0;
  await publisher.tick(async () => { appels++; return false; }, T(20));
  await publisher.tick(async () => { appels++; return true; }, T(21));
  await publisher.tick(async () => { appels++; return true; }, T(22));
  assert.equal(appels, 2);
});

// ---------------------------------------------------------------------------
// U13 — non-régression V-12, V-04, V-08 avec le nouveau calcul
// ---------------------------------------------------------------------------
test("F2c-2 U13 : V-12 (rien en maintenance), V-04 (une seule publication pour deux passages simultanés), V-08 (approbation périmée → renvoyé, jamais publié)", async () => {
  store.write("calendar", [contenu("c1")], BRAND);
  // V-12
  store.debutMaintenance("test-f2c2");
  try {
    assert.deepEqual(await publisher.tick(notifier, Z("2026-12-11T00:00:00Z")), []);
    assert.equal(publications().length, 0);
  } finally { store.finMaintenance(); }
  // V-04 : deux passages simultanés
  reseau.attente = 50;
  await Promise.all([publisher.tick(notifier, Z("2026-12-11T00:00:00Z")), publisher.tick(notifier, Z("2026-12-11T00:00:00Z"))]);
  assert.equal(publications().length, 1);
  assert.equal(etat("c1").statut, "publié");
  // V-08 : approbation d'une autre version → jamais publié, renvoyé (agence → brouillon).
  reseau.appels = [];
  const x = contenu("c2");
  store.write("calendar", [{ ...x, legende: "Modifiée après approbation" }], BRAND);
  await publisher.tick(notifier, Z("2026-12-11T00:00:00Z"));
  assert.equal(publications().length, 0);
  assert.equal(etat("c2").statut, "brouillon");
  assert.ok(messages.some((m) => /son approbation ne correspond pas au contenu actuel/.test(m)));
});
