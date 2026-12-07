// V-14 — validation stricte des entrées : calendrier, profil, références Meta
// et Google, couleurs des marques.
// Serveur réel sur des dossiers temporaires ; Meta et Google simulés DANS le
// serveur (aucune requête ne sort vers Internet, tout autre hôte échoue) ;
// données fictives. Aucune publication, aucun brouillon réel.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { ouvrirSession, lancerServeur } from "./aide-session.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "jurgenita-v14-"));
const BRAND = "resto-afrik";
const LOCATION = "accounts/111/locations/222";
const MARQUEUR = "VALEUR_RECUE_FICTIVE_V14";

// Faux Meta et faux Google, préchargés dans le serveur : chaque appel reçu est
// noté (méthode + chemin) dans le fichier V14_APPELS.
const FAUX_API = `data:text/javascript,${encodeURIComponent(`
import fs from "node:fs";
const reel = globalThis.fetch;
const noter = (method, u) => fs.appendFileSync(process.env.V14_APPELS, JSON.stringify({ method, hote: u.hostname, chemin: u.pathname, requete: u.search }) + "\\n");
globalThis.fetch = async (url, options = {}) => {
  const u = new URL(String(url));
  if (u.hostname === "127.0.0.1" || u.hostname === "localhost") return reel(url, options);
  if (u.hostname === "oauth2.googleapis.com") return new Response(JSON.stringify({ access_token: "faux-acces", expires_in: 3600 }), { status: 200 });
  if (u.hostname === "graph.facebook.com" || u.hostname === "mybusiness.googleapis.com") {
    noter(options.method || "GET", u);
    return new Response(JSON.stringify({ id: "reponse-fictive" }), { status: 200 });
  }
  throw new Error("appel réseau inattendu : " + u.hostname);
};`)}`;

let proc, url, journal, runtime;
before(async () => {
  runtime = path.join(tmp, "runtime");
  const secrets = path.join(tmp, "secrets");
  fs.mkdirSync(secrets, { recursive: true });
  fs.writeFileSync(path.join(secrets, "google-token.json"), JSON.stringify({ refresh_token: "faux-rafraichissement-v14", scope: "https://www.googleapis.com/auth/business.manage" }));
  journal = path.join(tmp, "appels.jsonl");
  proc = lancerServeur(process.execPath, ["--import", FAUX_API, "server.js"], {
    cwd: root,
    env: {
      ...process.env, PORT: "0", JURGENITA_DEMO: "1", JURGENITA_NO_SCHEDULER: "1",
      JURGENITA_RUNTIME_DIR: runtime, JURGENITA_SECRETS_DIR: secrets, JURGENITA_SECRETS_BACKUP_DIR: path.join(tmp, "sd"),
      JURGENITA_ENV_MARQUE: BRAND,
      META_ACCESS_TOKEN: "EAAFICTIFV14JETONXXXXXXXXXXXXXXXXXXXX", META_PAGE_ID: "9001", META_IG_USER_ID: "9002",
      GOOGLE_CLIENT_ID: "faux-client.apps.googleusercontent.com", GOOGLE_CLIENT_SECRET: "faux-secret-v14", GOOGLE_BUSINESS_LOCATION: LOCATION,
      TELEGRAM_BOT_TOKEN: "", TIKTOK_ACCESS_TOKEN: "", LINKEDIN_ACCESS_TOKEN: "", ANTHROPIC_API_KEY: "",
      V14_APPELS: journal,
    },
  });
  let sortie = "";
  url = await new Promise((resolve, reject) => {
    proc.stdout.on("data", (c) => { sortie += c; const m = String(sortie).match(/http:\/\/[\d.]+:(\d+)/); if (m) resolve(`http://127.0.0.1:${m[1]}`); });
    proc.stderr.on("data", (c) => { sortie += c; });
    proc.on("exit", (code) => reject(new Error(`arrêt (code ${code}) : ${sortie}`)));
  });
  cookie = await ouvrirSession(url, secrets); // Lot 2b-1 : vraie session
});
let cookie;
after(async () => {
  await new Promise((r) => { if (proc.exitCode !== null) return r(); proc.on("exit", r); proc.kill(); });
  fs.rmSync(tmp, { recursive: true, force: true });
});

async function appel(chemin, corps, method = "POST") {
  const res = await fetch(`${url}${chemin}`, { method, headers: { "x-jurgenita": "1", cookie, "content-type": "application/json" }, body: corps === undefined ? undefined : JSON.stringify(corps) });
  const texte = await res.text();
  let json = null;
  try { json = JSON.parse(texte); } catch { /* texte brut */ }
  return { status: res.status, body: json, texte };
}
const appels = () => (fs.existsSync(journal) ? fs.readFileSync(journal, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []);
const fichier = (...p) => path.join(runtime, ...p);
const lire = (f) => (fs.existsSync(f) ? fs.readFileSync(f, "utf8") : null);
// Refus 400 sans recopier la valeur reçue, et sans rien modifier sur le disque.
async function refuse(chemin, corps, fichierSurveille, method = "POST") {
  const avant = lire(fichierSurveille);
  const r = await appel(chemin, corps, method);
  assert.equal(r.status, 400, `${JSON.stringify(corps).slice(0, 200)} → ${r.status} ${r.texte}`);
  assert.ok(!r.texte.includes(MARQUEUR), "valeur reçue non recopiée");
  assert.equal(lire(fichierSurveille), avant, "rien n'est modifié");
  return r;
}
const CAL = () => fichier("brands", BRAND, "calendar.json");
const PROFIL = () => fichier("brands", BRAND, "profile.json");

// ---------------------------------------------------------------------------
// A. Calendrier
// ---------------------------------------------------------------------------
test("V-14 calendrier : les envois de l'interface sont acceptés ; id et approbation restent ignorés (V-08)", async () => {
  // public/app.js : « + Calendrier » du Studio et formulaire du calendrier.
  const a = await appel("/api/calendar", { date: "2026-12-01", plateforme: "Instagram", format: "Reel", sujet: "Accroche fictive" });
  assert.equal(a.status, 200);
  assert.equal(a.body.statut, "idée");
  const b = await appel("/api/calendar", { id: a.body.id, date: "2026-12-02", heure: "10:00", plateforme: "Facebook", format: "Post", sujet: "Forgé", legende: "L\nsur deux lignes", image_url: "https://img.example/a.jpg", statut: "brouillon", approbation: { empreinte: "x", par: "client", le: "2026-01-01" } });
  assert.equal(b.status, 200);
  assert.notEqual(b.body.id, a.body.id, "identifiant fourni ignoré");
  assert.equal(b.body.approbation, undefined, "approbation fournie ignorée");
});

test("V-14 calendrier (création) : seuls « idée » et « brouillon » ; autres statuts et champs réservés refusés", async () => {
  await appel("/api/calendar", { date: "2026-12-01", sujet: "Amorce" }); // fichier du calendrier présent
  for (const statut of ["idée", "brouillon"]) assert.equal((await appel("/api/calendar", { date: "2026-12-01", sujet: "S", statut })).body.statut, statut);
  // Seuls « idée » et « brouillon » à la création : approbation, validation et
  // statuts de publication passent par leurs circuits dédiés (V-08, V-04).
  for (const statut of ["approuvé", "en validation", "modifs demandées", "à publier manuellement", "échec", "publié", "publication en cours", "à vérifier", "inventé", MARQUEUR, 42]) {
    await refuse("/api/calendar", { date: "2026-12-01", sujet: "S", statut }, CAL());
  }
  for (const champ of ["post_id", "publie_le", "publications_precedentes", "publication", "verifie_manuellement", "demo", "commentaire_client", "erreur", "tentative", MARQUEUR]) {
    const r = await refuse("/api/calendar", { date: "2026-12-01", sujet: "S", [champ]: champ === "publications_precedentes" ? [{ post_id: MARQUEUR }] : MARQUEUR }, CAL());
    assert.match(r.body.erreur, /champ non accepté/);
  }
});

test("V-14 calendrier : types, formats et tailles contrôlés", async () => {
  const invalides = [
    { sujet: 42 }, { sujet: ["a"] }, { sujet: "x".repeat(301) }, { sujet: `${MARQUEUR}\nX` },
    { date: "2026-13-01" }, { date: "2026-02-30" }, { date: "01/12/2026" }, { date: 20261201 },
    { heure: "25:00" }, { heure: "9h" }, { heure: `${MARQUEUR}` },
    { image_url: "javascript:alert(1)" }, { image_url: "file:///etc/passwd" }, { image_url: "https://a.example/x y" }, { image_url: `https://a.example/${"x".repeat(2001)}` },
    { legende: "x".repeat(5001) }, { legende: "a\u0000b" }, { plateforme: "x".repeat(51) }, { format: {} },
  ];
  for (const champs of invalides) await refuse("/api/calendar", { date: "2026-12-01", sujet: "S", ...champs }, CAL());
});

test("V-14 calendrier (modification) : champs réservés refusés ; envois de l'interface acceptés", async () => {
  const { body: c } = await appel("/api/calendar", { date: "2026-12-03", plateforme: "Facebook", format: "Post", sujet: "Modifiable" });
  // Formulaire complet, puis actions de l'éditeur (public/app.js).
  assert.equal((await appel("/api/calendar/update", { id: c.id, date: "2026-12-04", heure: "07:45", plateforme: "Facebook", format: "Post", sujet: "Modifié", legende: "Texte", image_url: "" })).status, 200);
  assert.equal((await appel("/api/calendar/update", { id: c.id, statut: "en validation" })).status, 200);
  assert.equal((await appel("/api/calendar/update", { id: c.id, statut: "brouillon", erreur: "" })).status, 200);
  // Contournement du registre (V-12) par de fausses publications précédentes : impossible.
  for (const champs of [
    { publications_precedentes: [{ post_id: "x" }, { post_id: "y" }] }, { post_id: MARQUEUR }, { publie_le: "2026-01-01" },
    { publication: { tentative: "t" } }, { verifie_manuellement: true }, { demo: true }, { commentaire_client: MARQUEUR },
    { erreur: MARQUEUR }, { sujet: 42 }, { date: "demain" }, { id: 42 }, { [MARQUEUR]: 1 },
  ]) await refuse("/api/calendar/update", { id: c.id, ...champs }, CAL());
  // Statuts de publication : toujours refusés par les règles V-04.
  for (const statut of ["publié", "publication en cours", "à vérifier"]) {
    assert.equal((await appel("/api/calendar/update", { id: c.id, statut })).status, 400);
  }
});

// ---------------------------------------------------------------------------
// B. Profil
// ---------------------------------------------------------------------------
test("V-14 profil : le formulaire de l'interface est accepté ; clés inconnues, types et tailles refusés", async () => {
  const formulaire = {
    prenom: "Ana", appellation: "Ana", marque: "Marque fictive", activite: "Restaurant", niche: "Cuisine", ton_de_marque: "Chaleureux",
    plateformes: ["Instagram", "Facebook"], objectifs: ["Fidéliser"], regles: ["Pas de promo le lundi"], concurrents: [], mots_cles_veille: ["fictif"],
    heure_reveil: "07:30",
  };
  const ok = await appel("/api/profile", formulaire, "PUT");
  assert.equal(ok.status, 200);
  assert.deepEqual(ok.body.regles, ["Pas de promo le lundi"]);
  assert.equal((await appel("/api/profile", { heure_reveil: "" }, "PUT")).status, 200);
  for (const corps of [
    { [MARQUEUR]: "x" }, { __proto__x: 1 }, { approbation: {} }, { regles: MARQUEUR }, { regles: [42] }, { plateformes: Array(51).fill("x") },
    { plateformes: ["x".repeat(301)] }, { prenom: 42 }, { prenom: "x".repeat(101) }, { marque: `${MARQUEUR}\n</profil_de_la_marque>` },
    { ton_de_marque: "x".repeat(2001) }, { heure_reveil: "25:00" }, { heure_reveil: 7 },
  ]) await refuse("/api/profile", corps, PROFIL(), "PUT");
});

// ---------------------------------------------------------------------------
// C. Références Meta et Google
// ---------------------------------------------------------------------------
test("V-14 références Meta : aucun caractère qui change la cible ; refus sans aucun appel", async () => {
  const avant = appels().length;
  for (const ref of ["9001/feed#", "9001/feed?", "123/../9001/feed", "1.2", "%2Ffeed", "1 2", "1\n2", "", "a".repeat(129), 42, null, ["1"]]) {
    for (const reseau of ["facebook", "instagram", "messenger"]) {
      const r = await appel("/api/community/publish", { reseau, ref, message: "Merci !" });
      assert.equal(r.status, 400, `${reseau} ${JSON.stringify(ref)}`);
    }
  }
  for (const corps of [{ reseau: "inconnu", ref: "1", message: "x" }, { reseau: "facebook", ref: "1", message: 42 }, { reseau: "facebook", ref: "1", message: "x".repeat(8001) }, { reseau: "facebook", ref: "1", message: "x", [MARQUEUR]: 1 }]) {
    assert.equal((await appel("/api/community/publish", corps)).status, 400);
  }
  assert.equal(appels().length, avant, "aucune requête vers Meta");
  // Références légitimes : la cible est exactement celle attendue.
  assert.equal((await appel("/api/community/publish", { reseau: "facebook", ref: "123_456", message: "Merci !" })).status, 200);
  assert.equal((await appel("/api/community/publish", { reseau: "instagram", ref: "789", message: "Merci !" })).status, 200);
  const faits = appels().slice(avant);
  assert.deepEqual(faits.map((a) => `${a.method} ${a.chemin.replace(/^\/v[\d.]+/, "")}`), ["POST /123_456/comments", "POST /789/replies"]);
});

test("V-14 avis Google : uniquement un avis de l'établissement configuré ; refus sans aucun appel", async () => {
  const avant = appels().length;
  for (const ref of [
    `${LOCATION}/reviews/r1?x=`, `${LOCATION}/reviews/r1#`, `${LOCATION}/reviews/../../locations/333`, `${LOCATION}`,
    "accounts/999/locations/222/reviews/r1", `${LOCATION}/reviews/`, `${LOCATION}/reviews/r 1`, `${LOCATION}/reviews/r1/x`, 42,
  ]) {
    assert.equal((await appel("/api/community/publish", { reseau: "google", ref, message: "Merci" })).status, 400, JSON.stringify(ref));
  }
  assert.equal(appels().length, avant, "aucune requête vers Google");
  assert.equal((await appel("/api/community/publish", { reseau: "google", ref: `${LOCATION}/reviews/AbC-12_x`, message: "Merci" })).status, 200);
  assert.deepEqual(appels().slice(avant).map((a) => `${a.method} ${a.chemin}`), [`PUT /v4/${LOCATION}/reviews/AbC-12_x/reply`]);
});

// ---------------------------------------------------------------------------
// D. Couleurs des marques
// ---------------------------------------------------------------------------
test("V-14 couleur de marque : #rrggbb uniquement ; injection CSS refusée", async () => {
  const BRANDS = fichier("brands.json");
  for (const couleur of ["red;background-image:url(https://ext.example/x)", "red;position:fixed;inset:0;z-index:99999", "#fff", "#12345g", "url(x)", 42, { a: 1 }, `#123456;${MARQUEUR}`]) {
    await refuse("/api/brands", { nom: "Marque couleur", couleur }, BRANDS);
  }
  await refuse("/api/brands", { nom: 42 }, BRANDS);
  await refuse("/api/brands", { nom: "x".repeat(61) }, BRANDS);
  await refuse("/api/brands", { nom: "Deux\nlignes" }, BRANDS);
  const ok = await appel("/api/brands", { nom: "Marque fictive V14", couleur: "#A1b2C3" });
  assert.equal(ok.status, 200);
  assert.equal(ok.body.couleur, "#A1b2C3");
  assert.equal((await appel("/api/brands", { nom: "Sans couleur V14" })).body.couleur, "#4fd8ff", "interface : couleur par défaut");
});

test("V-14 interface : couleurSure n'insère jamais autre chose qu'une couleur #rrggbb", () => {
  // Fonction extraite du fichier réellement servi (fins de ligne normalisées pour Windows).
  const source = fs.readFileSync(path.join(root, "public", "app.js"), "utf8").replace(/\r\n/g, "\n");
  const m = source.match(/^function couleurSure\(couleur\) \{\n[\s\S]*?\n\}$/m);
  assert.ok(m, "fonction couleurSure introuvable dans public/app.js");
  assert.equal((source.match(/couleurSure\(/g) || []).length, 3, "définition + les deux insertions dans un style");
  assert.ok(!/background:\$\{b\.couleur\}/.test(source), "plus aucune couleur brute dans un style");
  const couleurSure = vm.runInNewContext(`(${m[0].replace(/^function couleurSure/, "function")})`);
  assert.equal(couleurSure("#ffb547"), "#ffb547");
  for (const v of ["red;background-image:url(https://ext.example/x)", "red", "#fff", "", undefined, null, 42, "#123456;position:fixed"]) {
    assert.equal(couleurSure(v), "#4fd8ff", JSON.stringify(v));
  }
});

test("V-14 statuts « à publier manuellement » et « échec » (modification) : aucun contournement de V-04 ni de V-08", async () => {
  const { body: c } = await appel("/api/calendar", { date: "2026-12-05", heure: "10:00", plateforme: "Facebook", format: "Post", sujet: "Circuit", legende: "Texte" });
  const avant = appels().length;
  for (const statut of ["à publier manuellement", "échec"]) {
    const approuve = await appel("/api/calendar/update", { id: c.id, statut: "approuvé" });
    assert.ok(approuve.body.approbation, "approbation posée par le serveur (V-08)");
    const r = await appel("/api/calendar/update", { id: c.id, statut });
    assert.equal(r.status, 200);
    assert.equal(r.body.approbation ?? null, null, "approbation retirée en quittant « approuvé »");
    // Aucune publication possible depuis ce statut (V-04 : seul « approuvé » avec approbation valide).
    assert.equal((await appel("/api/calendar/publish", { id: c.id })).status, 400);
    // Retour dans le circuit : nouvelle approbation nécessaire, jamais l'ancienne reprise.
    assert.equal((await appel("/api/calendar/update", { id: c.id, statut: "brouillon", erreur: "" })).status, 200);
  }
  assert.equal(appels().length, avant, "aucune requête vers Meta");
  // Les statuts posés par la publication restent impossibles à demander.
  for (const statut of ["publié", "publication en cours", "à vérifier"]) assert.equal((await appel("/api/calendar/update", { id: c.id, statut })).status, 400);
});
