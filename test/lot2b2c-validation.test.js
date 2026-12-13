// Lot 2b-2c (V-07 / V-08) : robustesse de l'espace de validation du client.
// Données fictives uniquement, dossiers temporaires, aucun appel externe :
// serveur en mode démo ; dans le navigateur de test, les visuels
// « https://img.example/… » sont servis par le test lui-même (images générées)
// et tout autre hôte que 127.0.0.1 est bloqué.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { fileURLToPath } from "node:url";
import { lancerServeur, ouvrirSession, requete } from "./aide-session.js";
import * as approbation from "../src/approbation.js";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "jurgenita-lot2b2c-"));
after(() => fs.rmSync(tmp, { recursive: true, force: true }));
const lire = (f) => fs.readFileSync(f, "utf8");
const H = { "x-jurgenita": "1" };

let playwright = null;
try { playwright = createRequire(import.meta.url)("playwright"); } catch { /* absent : tests d'interface ignorés */ }
const SANS_PW = playwright ? false : "Playwright absent sur cette machine";

// ---------------------------------------------------------------------------
// Serveur de test (mode démo) et outils
// ---------------------------------------------------------------------------
function lancer(nom) {
  const d = path.join(tmp, nom);
  fs.mkdirSync(d, { recursive: true });
  const s = { d, secrets: path.join(d, "s"), runtime: path.join(d, "rt") };
  const env = {
    ...process.env, PORT: "0", JURGENITA_DEMO: "1", JURGENITA_NO_SCHEDULER: "1", HOST: "",
    JURGENITA_RUNTIME_DIR: s.runtime, JURGENITA_SECRETS_DIR: s.secrets, JURGENITA_SECRETS_BACKUP_DIR: path.join(d, "sd"),
    META_ACCESS_TOKEN: "", META_IG_USER_ID: "", META_PAGE_ID: "", JURGENITA_ENV_MARQUE: "", TELEGRAM_BOT_TOKEN: "", GOOGLE_CLIENT_ID: "", GOOGLE_CLIENT_SECRET: "",
    TIKTOK_ACCESS_TOKEN: "", LINKEDIN_ACCESS_TOKEN: "", ANTHROPIC_API_KEY: "",
    JURGENITA_URL_PUBLIQUE: "", JURGENITA_PROXY_DE_CONFIANCE: "", JURGENITA_ALLOWED_HOSTS: "", JURGENITA_PROXY_PORT: "", JURGENITA_PROXY_HOST: "",
    JURGENITA_MARQUEUR_ADMIN: "", JURGENITA_VALIDATION_JOURS: "",
  };
  const proc = lancerServeur(process.execPath, ["server.js"], { cwd: root, env });
  let sortie = "";
  s.fin = new Promise((r) => proc.on("exit", (code) => r(code)));
  s.pret = new Promise((resolve, reject) => {
    proc.stdout.on("data", (c) => { sortie += c; const m = sortie.match(/http:\/\/[\d.]+:(\d+)/); if (m) resolve(`http://127.0.0.1:${m[1]}`); });
    proc.stderr.on("data", (c) => { sortie += c; });
    s.fin.then((code) => reject(new Error(`arrêt (code ${code}) : ${sortie}`)));
  });
  s.pret.catch(() => {});
  s.arreter = () => { if (proc.exitCode === null) proc.kill(); return s.fin; };
  s.calendrier = (marque = "kora") => path.join(s.runtime, "brands", marque, "calendar.json");
  return s;
}

async function outils(base, s) {
  const cookie = await ouvrirSession(base, s.secrets);
  const admin = (methode, chemin, corps, marque = "kora") => requete(base, methode, chemin, { headers: { ...H, cookie, "x-marque": marque }, corps });
  const client = (jeton, corps) => requete(base, corps === undefined ? "GET" : "POST", "/api/validation", { headers: { ...H, "x-validation": jeton }, corps });
  const generer = async () => {
    const r = await admin("POST", "/api/brand/validation-link", {});
    assert.equal(r.status, 200, r.texte);
    return { ...r.json, jeton: r.json.chemin.split("#")[1] };
  };
  const soumettre = async (extra = {}) => {
    const c = await admin("POST", "/api/calendar", { date: "2027-02-10", heure: "10:00", plateforme: "Instagram", format: "Photo", sujet: `Sujet ${Math.random().toString(36).slice(2, 8)}`, legende: "Légende", image_url: "", ...extra });
    assert.equal(c.status, 200, c.texte);
    const r = await admin("POST", "/api/calendar/update", { id: c.json.id, statut: "en validation" });
    assert.equal(r.status, 200, r.texte);
    return c.json.id;
  };
  const item = async (id) => (await admin("GET", "/api/data/calendar")).json.find((c) => c.id === id);
  const vue = async (jeton, id) => (await client(jeton)).json.contenus.find((c) => c.id === id);
  return { admin, client, generer, soumettre, item, vue };
}

// PNG opaque de w × h pixels (généré ici, aucune ressource externe).
const TABLE_CRC = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
const crc32 = (buf) => { let c = 0xffffffff; for (const b of buf) c = TABLE_CRC[(c ^ b) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
function png(w, h) {
  const bloc = (type, data) => {
    const t = Buffer.from(type, "ascii");
    const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
    const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(Buffer.concat([t, data])));
    return Buffer.concat([len, t, data, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 6;
  const ligne = Buffer.concat([Buffer.from([0]), Buffer.alloc(w * 4, 0x88)]);
  const brut = Buffer.concat(Array.from({ length: h }, () => ligne));
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), bloc("IHDR", ihdr), bloc("IDAT", zlib.deflateSync(brut)), bloc("IEND", Buffer.alloc(0))]);
}

// Page du client. `visuels` : nom → [largeur, hauteur], "echec", ou fonction(route) ;
// tout autre hôte que 127.0.0.1 est bloqué (et noté).
async function ouvrirPage(contexte, base, g, visuels = {}, { avant } = {}) {
  const page = await contexte.newPage();
  page.externes = [];
  page.posts = [];
  await page.route("**/*", (route) => {
    const u = new URL(route.request().url());
    if (u.hostname === "127.0.0.1") return route.continue();
    if (u.hostname === "img.example") {
      const v = visuels[u.pathname.slice(1)];
      page.externes.push({ url: u.href, entetes: route.request().headers() });
      if (typeof v === "function") return v(route);
      if (Array.isArray(v)) return route.fulfill({ status: 200, contentType: "image/png", body: png(v[0], v[1]) });
      return route.abort();
    }
    page.externes.push({ url: u.href, entetes: route.request().headers() });
    return route.abort();
  });
  page.on("request", (r) => { if (r.method() === "POST" && r.url().endsWith("/api/validation")) page.posts.push(JSON.parse(r.postData() || "{}")); });
  if (avant) await avant(page);
  await page.goto(`${base}${g.chemin}`);
  return page;
}
const carte = (page, texte) => page.locator(".card", { hasText: texte });
const stocke = (page) => page.evaluate(() => sessionStorage.getItem("jurgenita_validation"));

// ===========================================================================
// Unitaires : historique de la décision du client (F10)
// ===========================================================================
test("F10 unitaire : décision du client — version et contenu concernés ; archivage au nouvel envoi ; vue client fiable", () => {
  const base = { id: "a", plateforme: "Instagram", format: "Photo", sujet: "S", legende: "L1", image_url: "https://img.example/a.png", statut: "en validation" };
  const d = approbation.nouvelleDecisionClient(base, "modifier", "Plus court", new Date("2027-01-01T10:00:00Z"));
  assert.deepEqual(d, { decision: "modifier", le: "2027-01-01T10:00:00.000Z", commentaire: "Plus court", version: approbation.empreinte(base), contenu: { plateforme: "Instagram", format: "Photo", sujet: "S", legende: "L1", image_url: "https://img.example/a.png" } });
  assert.equal("contenu" in approbation.nouvelleDecisionClient(base, "approuver", ""), false, "le contenu n'est gardé que pour une demande de modification");
  const demande = { ...base, statut: "modifs demandées", decision_client: d };
  // Pas encore modifié par l'agence.
  assert.deepEqual(approbation.demandeVueClient(demande), { le: d.le, commentaire: "Plus court", modifie_depuis: false });
  // Modifié par l'agence (sans renvoi) : nouvelle version signalée, version concernée fournie.
  const modifie = { ...demande, legende: "L2" };
  assert.deepEqual(approbation.demandeVueClient(modifie), {
    le: d.le, commentaire: "Plus court", modifie_depuis: true,
    version_concernee: { plateforme: "Instagram", format: "Photo", sujet: "S", legende: "L1", visuel_modifie: false },
  });
  assert.equal(approbation.demandeVueClient({ ...demande, image_url: "https://img.example/b.png" }).version_concernee.visuel_modifie, true);
  // Seule la date change : la version publiable est la même (décision 7 du Lot 2b-2b).
  assert.equal(approbation.demandeVueClient({ ...demande, date: "2027-03-01" }).modifie_depuis, false);
  // Ancienne donnée (Lot 2b-2b, sans empreinte) : on ne sait pas → aucun message, jamais un faux.
  const ancienne = { ...base, legende: "L9", statut: "modifs demandées", commentaire_client: "Ancien", decision_client: { decision: "modifier", le: "2026-12-01T00:00:00.000Z" } };
  assert.deepEqual(approbation.demandeVueClient(ancienne), { le: "2026-12-01T00:00:00.000Z", commentaire: "Ancien", modifie_depuis: null });
  // « modifs demandées » posé par l'agence : aucune demande du client.
  assert.equal(approbation.demandeVueClient({ ...base, statut: "modifs demandées" }), undefined);
  // Nouvel envoi : la décision est archivée (historique conservé), jamais effacée.
  const renvoi = approbation.appliquerChangements(modifie, { statut: "en validation" });
  assert.equal(renvoi.decision_client, null);
  assert.deepEqual(renvoi.decisions_client_precedentes, [d]);
  const apres = { ...modifie, ...renvoi };
  assert.deepEqual(approbation.avisPrecedentVueClient(apres), { decision: "modifier", le: d.le, commentaire: "Plus court" });
  assert.equal(approbation.demandeVueClient(apres), undefined);
  // Historique borné, plus récent en dernier.
  const long = { ...modifie, decisions_client_precedentes: Array.from({ length: 25 }, (_, i) => ({ decision: "modifier", le: String(i) })) };
  const borne = approbation.appliquerChangements(long, { statut: "en validation" }).decisions_client_precedentes;
  assert.equal(borne.length, approbation.HISTORIQUE_MAX);
  assert.deepEqual(borne.at(-1), d);
  // Jamais accepté d'une requête.
  assert.equal("decisions_client_precedentes" in approbation.appliquerChangements(base, { decisions_client_precedentes: [] , sujet: "T" }), false);
});

// ===========================================================================
// Serveur : commentaire obligatoire (D2), F10, V-08
// ===========================================================================
test("D2 serveur : « modifier » exige un commentaire (absent ou espaces → 400, rien écrit) ; limite de 2 000 caractères ; « approuver » inchangé", async () => {
  const s = lancer("d2");
  try {
    const base = await s.pret;
    const o = await outils(base, s);
    const g = await o.generer();
    const id = await o.soumettre();
    const v = (await o.vue(g.jeton, id)).version;
    for (const commentaire of [undefined, "", "   ", "\n\t "]) {
      const r = await o.client(g.jeton, { id, version: v, decision: "modifier", ...(commentaire === undefined ? {} : { commentaire }) });
      assert.equal(r.status, 400, JSON.stringify(commentaire));
      assert.equal(r.json.erreur, "Indiquez ce qu'il faut modifier.");
      assert.equal(r.headers["cache-control"], "no-store");
    }
    let item = await o.item(id);
    assert.equal(item.statut, "en validation", "rien écrit");
    assert.equal(item.decision_client, undefined);
    const long = "x".repeat(2500);
    assert.equal((await o.client(g.jeton, { id, version: v, decision: "modifier", commentaire: long })).status, 200);
    item = await o.item(id);
    assert.equal(item.statut, "modifs demandées");
    assert.equal(item.commentaire_client.length, 2000, "limite conservée");
    assert.equal(item.decision_client.commentaire.length, 2000);
    // Approuver sans commentaire : toujours permis.
    const id2 = await o.soumettre();
    assert.equal((await o.client(g.jeton, { id: id2, version: (await o.vue(g.jeton, id2)).version, decision: "approuver" })).status, 200);
  } finally { await s.arreter(); }
});

test("F10 serveur : demande, modification par l'agence sans renvoi (signalée, version concernée), renvoi, nouvelle décision — historique conservé ; ancienne donnée sans faux message", async () => {
  const s = lancer("f10");
  try {
    const base = await s.pret;
    const o = await outils(base, s);
    const g = await o.generer();
    const id = await o.soumettre({ sujet: "Lancement", legende: "Version 1" });
    const v1 = await o.vue(g.jeton, id);
    assert.equal(v1.avis_precedent, undefined);
    assert.equal((await o.client(g.jeton, { id, version: v1.version, decision: "modifier", commentaire: "Ajoutez le prix" })).status, 200);
    let vue = await o.vue(g.jeton, id);
    assert.equal(vue.statut, "modifs demandées");
    assert.deepEqual({ ...vue.demande, le: "x" }, { le: "x", commentaire: "Ajoutez le prix", modifie_depuis: false });
    // L'agence modifie sans renvoyer : signalé, et le client voit la version concernée.
    assert.equal((await o.admin("POST", "/api/calendar/update", { id, legende: "Version 2 avec prix" })).status, 200);
    vue = await o.vue(g.jeton, id);
    assert.equal(vue.statut, "modifs demandées", "toujours pas renvoyé : aucune décision possible");
    assert.equal(vue.legende, "Version 2 avec prix");
    assert.equal(vue.demande.modifie_depuis, true);
    assert.deepEqual(vue.demande.version_concernee, { plateforme: "Instagram", format: "Photo", sujet: "Lancement", legende: "Version 1", visuel_modifie: false });
    assert.equal((await o.client(g.jeton, { id, version: vue.version, decision: "approuver" })).status, 400, "pas de décision avant le renvoi");
    // Renvoi : décision archivée, avis précédent montré au client.
    assert.equal((await o.admin("POST", "/api/calendar/update", { id, statut: "en validation" })).status, 200);
    let item = await o.item(id);
    assert.equal(item.decision_client, null);
    assert.equal(item.decisions_client_precedentes.length, 1);
    assert.equal(item.decisions_client_precedentes[0].commentaire, "Ajoutez le prix");
    assert.equal(item.decisions_client_precedentes[0].contenu.legende, "Version 1");
    vue = await o.vue(g.jeton, id);
    assert.deepEqual({ ...vue.avis_precedent, le: "x" }, { decision: "modifier", le: "x", commentaire: "Ajoutez le prix" });
    assert.equal(vue.demande, undefined);
    // Nouvelle décision sur la nouvelle version.
    assert.equal((await o.client(g.jeton, { id, version: vue.version, decision: "approuver" })).status, 200);
    item = await o.item(id);
    assert.equal(item.statut, "approuvé");
    assert.equal(item.decision_client.decision, "approuver");
    assert.equal(item.decision_client.version, approbation.empreinte(item));
    assert.equal(item.decisions_client_precedentes.length, 1, "historique conservé");
    // Retrait V-08 (image changée) : renvoyé au client, historique complété, avis précédent = sa validation.
    assert.equal((await o.admin("POST", "/api/calendar/update", { id, image_url: "https://img.example/nouveau.png" })).json.statut, "en validation");
    item = await o.item(id);
    assert.deepEqual(item.decisions_client_precedentes.map((x) => x.decision), ["modifier", "approuver"]);
    assert.equal((await o.vue(g.jeton, id)).avis_precedent.decision, "approuver");
    // Champs d'historique jamais acceptés d'une requête de l'agence.
    assert.equal((await o.admin("POST", "/api/calendar/update", { id, decisions_client_precedentes: [] })).status, 400);
    assert.equal((await o.item(id)).decisions_client_precedentes.length, 2);
    // Ancienne donnée (Lot 2b-2b) : demande sans empreinte → modifie_depuis null.
    const f = s.calendrier();
    const cal = JSON.parse(lire(f));
    cal.push({ id: "ancien", date: "2027-02-11", heure: "10:00", plateforme: "Facebook", format: "Post", sujet: "Ancien", legende: "L", image_url: "", statut: "modifs demandées", commentaire_client: "Avant", decision_client: { decision: "modifier", le: "2026-12-01T00:00:00.000Z" } });
    fs.writeFileSync(f, JSON.stringify(cal));
    const ancien = await o.vue(g.jeton, "ancien");
    assert.deepEqual(ancien.demande, { le: "2026-12-01T00:00:00.000Z", commentaire: "Avant", modifie_depuis: null });
  } finally { await s.arreter(); }
});

test("V-08 non-régression : chacun des cinq champs publiables modifié → approbation du client retirée, publication refusée ; nouvelle validation → approbation valide", async () => {
  const s = lancer("v08");
  try {
    const base = await s.pret;
    const o = await outils(base, s);
    const g = await o.generer();
    const changements = { plateforme: "Facebook", format: "Post", sujet: "Sujet changé", legende: "Légende changée", image_url: "https://img.example/autre.png" };
    for (const [champ, valeur] of Object.entries(changements)) {
      const id = await o.soumettre({ plateforme: "Instagram", format: "Photo", image_url: "https://img.example/a.png" });
      assert.equal((await o.client(g.jeton, { id, version: (await o.vue(g.jeton, id)).version, decision: "approuver" })).status, 200);
      let item = await o.item(id);
      assert.ok(approbation.approbationValide(item), champ);
      const r = await o.admin("POST", "/api/calendar/update", { id, [champ]: valeur });
      assert.equal(r.status, 200, `${champ} : ${r.texte}`);
      item = await o.item(id);
      assert.equal(item.statut, "en validation", champ);
      assert.equal(item.approbation, null, champ);
      assert.equal(item.decision_client, null, `${champ} : décision archivée`);
      assert.equal(item.decisions_client_precedentes.at(-1).decision, "approuver", champ);
      const pub = await o.admin("POST", "/api/calendar/publish", { id });
      assert.equal(pub.status, 400, `${champ} : publication refusée sans approbation valide`);
      // L'ancienne version ne peut plus être validée ; la nouvelle, oui.
      assert.equal((await o.client(g.jeton, { id, version: approbation.empreinte({ ...item, [champ]: undefined }), decision: "approuver" })).status, 409);
      const vue = await o.vue(g.jeton, id);
      assert.equal(vue[champ], valeur);
      assert.equal((await o.client(g.jeton, { id, version: vue.version, decision: "approuver" })).status, 200);
      item = await o.item(id);
      assert.ok(approbation.approbationValide(item), `${champ} : nouvelle approbation valide`);
      assert.equal(item.approbation.par, "client");
    }
  } finally { await s.arreter(); }
});

// ===========================================================================
// Chromium
// ===========================================================================
test("Chromium images : https chargée ; 1×1 et 15×15 refusées ; 16×16 acceptée ; indisponible → approbation impossible ; aucune fuite du jeton vers l'hébergeur", { skip: SANS_PW }, async () => {
  const s = lancer("images");
  const navigateur = await playwright.chromium.launch();
  try {
    const base = await s.pret;
    const o = await outils(base, s);
    const cas = { "Image de 64 px": "v64.png", "Image de 1 px": "v1.png", "Image de 15 px": "v15.png", "Image de 16 px": "v16.png", "Image absente": "absent.png" };
    for (const [sujet, fichier] of Object.entries(cas)) await o.soumettre({ sujet, image_url: `https://img.example/${fichier}` });
    const g = await o.generer();
    const page = await ouvrirPage(navigateur, base, g, { "v64.png": [64, 48], "v1.png": [1, 1], "v15.png": [15, 15], "v16.png": [16, 16], "absent.png": "echec" });
    const valider = (sujet) => carte(page, sujet).locator("button.approve");
    await carte(page, "Image de 1 px").locator("text=Le visuel est trop petit pour être vérifié").waitFor();
    await carte(page, "Image de 15 px").locator("text=Le visuel est trop petit pour être vérifié").waitFor();
    await carte(page, "Image absente").locator("text=Le visuel ne peut pas être affiché").waitFor();
    await page.waitForFunction(() => [...document.querySelectorAll(".card")].filter((c) => /Image de (64|16) px/.test(c.textContent) && !c.querySelector("button.approve").disabled).length === 2);
    assert.equal(await valider("Image de 64 px").isDisabled(), false);
    assert.equal(await valider("Image de 16 px").isDisabled(), false);
    for (const sujet of ["Image de 1 px", "Image de 15 px", "Image absente"]) {
      assert.equal(await valider(sujet).isDisabled(), true, sujet);
      // Raison annoncée : le bouton est décrit par le message du visuel.
      const decrit = await valider(sujet).getAttribute("aria-describedby");
      assert.match(await page.locator(`#${decrit}`).innerText(), /vous ne pouvez pas le valider/, sujet);
      // Un clic forcé (bouton désactivé contourné) n'envoie rien.
      await valider(sujet).evaluate((b) => { b.disabled = false; b.click(); });
    }
    assert.deepEqual(page.posts, [], "aucune décision envoyée pour un visuel non vérifiable");
    assert.equal(await carte(page, "Image de 64 px").locator("img").getAttribute("alt"), "Visuel prévu : Image de 64 px");
    // Jeton jamais transmis à l'hébergeur des visuels (ni adresse, ni en-tête, ni référent).
    assert.ok(page.externes.length >= 5);
    for (const e of page.externes) {
      assert.ok(!e.url.includes(g.jeton.split(".")[2]), e.url);
      assert.equal(e.entetes["x-validation"], undefined);
      assert.equal(e.entetes.referer, undefined);
    }
    // La 16×16 peut être validée.
    await valider("Image de 16 px").click();
    await page.locator("#statut", { hasText: "est validé" }).waitFor();
    assert.equal(page.posts.length, 1);
  } finally { await navigateur.close(); await s.arreter(); }
});

test("Chromium images : visuel lent → message après 15 s, Valider désactivé ; visuel en échec → rechargement (vraie nouvelle requête, même adresse) ; visuel remplacé pendant le chargement → aucune validation de l'ancienne version", { skip: SANS_PW }, async () => {
  const s = lancer("images-lentes");
  const navigateur = await playwright.chromium.launch();
  try {
    const base = await s.pret;
    const o = await outils(base, s);
    const idLent = await o.soumettre({ sujet: "Visuel lent", image_url: "https://img.example/lent.png" });
    await o.soumettre({ sujet: "Visuel capricieux", image_url: "https://img.example/capricieux.png" });
    let essaisCapricieux = 0;
    await o.soumettre({ sujet: "Autre contenu", image_url: "" });
    const g = await o.generer();
    const enAttente = [];
    const page = await ouvrirPage(navigateur, base, g, {
      "lent.png": (route) => { enAttente.push(route); },
      "nouveau.png": [40, 40],
      "capricieux.png": (route) => (++essaisCapricieux === 1 ? route.abort() : route.fulfill({ status: 200, contentType: "image/png", body: png(32, 32) })),
    }, { avant: (p) => p.clock.install() });
    // Visuel en échec, puis rechargé : nouvelle requête à la même adresse, puis Valider activé.
    const capricieux = carte(page, "Visuel capricieux");
    await capricieux.locator("text=Le visuel ne peut pas être affiché").waitFor();
    assert.equal(await capricieux.locator("button.approve").isDisabled(), true);
    await capricieux.locator("button", { hasText: "Recharger le visuel" }).click();
    await page.waitForFunction(() => { const c = [...document.querySelectorAll(".card")].find((x) => x.textContent.includes("Visuel capricieux")); return c && !c.querySelector("button.approve").disabled; });
    assert.equal(essaisCapricieux, 2, "vraie nouvelle requête");
    assert.ok(page.externes.filter((e) => e.url.startsWith("https://img.example/capricieux")).every((e) => e.url === "https://img.example/capricieux.png"), "même adresse, aucun paramètre");
    const lent = carte(page, "Visuel lent");
    await lent.locator("text=Chargement du visuel").waitFor();
    assert.equal(await lent.locator("button.approve").isDisabled(), true);
    await page.clock.runFor(14_000);
    assert.equal(await lent.locator("text=Le visuel met du temps à charger").count(), 0, "pas avant 15 s");
    await page.clock.runFor(1_500);
    await lent.locator("text=Le visuel met du temps à charger").waitFor();
    assert.equal(await lent.locator("button.approve").isDisabled(), true, "toujours désactivé");
    assert.equal(await lent.locator("button", { hasText: "Recharger le visuel" }).count(), 0, "visuel lent : le chargement en cours continue");
    // Pendant ce temps, l'agence remplace le visuel (nouvelle version V-08).
    assert.equal((await o.admin("POST", "/api/calendar/update", { id: idLent, image_url: "https://img.example/nouveau.png" })).status, 200);
    // L'ancien visuel finit par arriver : il ne peut valider que l'ancienne version, que le serveur refuse.
    for (const r of enAttente.splice(0)) await r.fulfill({ status: 200, contentType: "image/png", body: png(64, 64) });
    await page.waitForFunction(() => ![...document.querySelectorAll(".card")].find((c) => c.textContent.includes("Visuel lent")).querySelector("button.approve").disabled);
    await lent.locator("button.approve").click();
    await page.locator("#statut", { hasText: "La liste a été actualisée" }).waitFor();
    assert.equal(page.posts.length, 1);
    assert.equal((await o.item(idLent)).statut, "en validation", "ancienne version refusée (409), rien écrit");
    // Liste actualisée : la nouvelle version, avec son visuel, peut être validée.
    await page.waitForFunction(() => { const c = [...document.querySelectorAll(".card")].find((x) => x.textContent.includes("Visuel lent")); return c && !c.classList.contains("perimee") && !c.querySelector("button.approve").disabled; });
    assert.equal(await lent.locator("img").getAttribute("src"), "https://img.example/nouveau.png");
    // Ancien visuel arrivé très tard (requête restée en attente) : sans effet sur la nouvelle carte.
    for (const r of enAttente.splice(0)) await r.fulfill({ status: 200, contentType: "image/png", body: png(64, 64) }).catch(() => {});
    await lent.locator("button.approve").click();
    await page.locator("#statut", { hasText: "est validé" }).waitFor();
    const item = await o.item(idLent);
    assert.equal(item.statut, "approuvé");
    assert.equal(item.image_url, "https://img.example/nouveau.png");
    assert.ok(approbation.approbationValide(item));
    assert.equal(page.posts.at(-1).version, approbation.empreinte(item), "décision sur la version affichée");
  } finally { await navigateur.close(); await s.arreter(); }
});

test("Chromium réseau : erreur au chargement et à la décision → message et « Réessayer » ; jeton conservé (réseau, 5xx) ; 401, 403, 410 → jeton effacé", { skip: SANS_PW }, async () => {
  const s = lancer("reseau");
  const navigateur = await playwright.chromium.launch();
  try {
    const base = await s.pret;
    const o = await outils(base, s);
    const id = await o.soumettre({ sujet: "Contenu réseau" });
    const g = await o.generer();
    // Chargement : réseau coupé une fois.
    let coupures = 1;
    const page = await ouvrirPage(navigateur, base, g, {}, {
      avant: (p) => p.route("**/api/validation", (route) => (route.request().method() === "GET" && coupures-- > 0 ? route.abort("internetdisconnected") : route.continue())),
    });
    await page.locator("#alerte", { hasText: "Impossible de charger les contenus" }).waitFor();
    assert.equal(await stocke(page), g.jeton, "jeton conservé après une erreur réseau");
    assert.equal(await page.locator("#alerte").getAttribute("role"), "alert");
    await page.locator("#alerte button", { hasText: "Réessayer" }).click();
    await carte(page, "Contenu réseau").waitFor();
    assert.equal(await page.locator("#alerte").isHidden(), true);
    // Chargement : 503, puis rétablissement.
    await page.unroute("**/api/validation");
    let erreurs = 1;
    await page.route("**/api/validation", (route) => (route.request().method() === "GET" && erreurs-- > 0 ? route.fulfill({ status: 503, contentType: "application/json", body: "{\"erreur\":\"détail interne\"}" }) : route.continue()));
    await page.reload();
    await page.locator("#alerte", { hasText: "momentanément indisponible" }).waitFor();
    assert.equal(await page.locator("text=détail interne").count(), 0, "détail du serveur non affiché");
    assert.equal(await stocke(page), g.jeton, "jeton conservé après une erreur 5xx");
    await page.locator("#alerte button", { hasText: "Réessayer" }).click();
    await carte(page, "Contenu réseau").waitFor();
    // Décision : réseau coupé, puis 503 : boutons verrouillés, message, jeton conservé, puis réussite.
    await page.unroute("**/api/validation");
    const echecsPost = ["abort", 503];
    await page.route("**/api/validation", (route) => {
      if (route.request().method() !== "POST" || !echecsPost.length) return route.continue();
      const e = echecsPost.shift();
      return e === "abort" ? route.abort("internetdisconnected") : route.fulfill({ status: e, contentType: "application/json", body: "{}" });
    });
    await carte(page, "Contenu réseau").locator("button.approve").click();
    await page.locator("#alerte", { hasText: "n'a pas pu être envoyée" }).waitFor();
    assert.equal(await carte(page, "Contenu réseau").locator("button.approve").isDisabled(), true, "pas de double envoi pendant l'erreur");
    assert.equal(await page.evaluate(() => document.activeElement?.id), "alerte", "focus sur le message d'erreur");
    assert.equal(await stocke(page), g.jeton);
    await page.locator("#alerte button", { hasText: "Réessayer" }).click();
    await page.locator("#alerte", { hasText: "momentanément indisponible" }).waitFor();
    assert.equal(await stocke(page), g.jeton);
    assert.equal((await o.item(id)).statut, "en validation");
    await page.locator("#alerte button", { hasText: "Réessayer" }).click();
    await page.locator("#statut", { hasText: "« Contenu réseau » est validé" }).waitFor();
    assert.equal((await o.item(id)).statut, "approuvé");
    assert.equal(page.posts.length, 3, "trois envois, une seule décision enregistrée");
    await page.close();
    // 401 (réel), 403, 410 : jeton effacé (règles du Lot 2b-2b inchangées).
    for (const status of [401, 403, 410]) {
      const p = await ouvrirPage(navigateur, base, g, {}, {
        avant: (x) => x.route("**/api/validation", (route) => (status === 401 ? route.continue() : route.fulfill({ status, contentType: "application/json", body: "{}" }))),
      });
      if (status === 401) await p.locator(".card").first().waitFor();
      if (status === 401) { await o.admin("POST", "/api/brand/validation-link/revoke", {}); await p.reload(); }
      await p.locator("text=Lien invalide ou expiré. Demandez un nouveau lien à votre agence.").waitFor();
      assert.equal(await stocke(p), null, `${status} : jeton effacé`);
      await p.close();
    }
  } finally { await navigateur.close(); await s.arreter(); }
});

test("Chromium statuts : 409 (contenu modifié) → carte périmée jamais réactivée, liste actualisée ; 400 → idem ; 429 → message ; aucune ancienne version soumise", { skip: SANS_PW }, async () => {
  const s = lancer("statuts");
  const navigateur = await playwright.chromium.launch();
  try {
    const base = await s.pret;
    const o = await outils(base, s);
    const id = await o.soumettre({ sujet: "Contenu modifiable", legende: "Ancienne légende" });
    const g = await o.generer();
    let couperRechargement = false;
    const page = await ouvrirPage(navigateur, base, g, {}, {
      avant: (p) => p.route("**/api/validation", (route) => {
        if (route.request().method() === "GET" && couperRechargement) { couperRechargement = false; return route.abort("internetdisconnected"); }
        return route.continue();
      }),
    });
    await carte(page, "Contenu modifiable").waitFor();
    const ancienneVersion = (await o.vue(g.jeton, id)).version;
    // L'agence modifie la légende pendant que le client lit.
    assert.equal((await o.admin("POST", "/api/calendar/update", { id, legende: "Nouvelle légende" })).status, 200);
    couperRechargement = true; // le rechargement qui suit échoue : la carte périmée reste affichée
    await carte(page, "Contenu modifiable").locator("button.approve").click();
    await page.locator("#statut", { hasText: "modifié depuis son affichage" }).waitFor();
    await page.locator("#alerte", { hasText: "Impossible de charger" }).waitFor();
    const perimee = carte(page, "Contenu modifiable");
    assert.match(await perimee.getAttribute("class"), /perimee/);
    assert.equal(await perimee.locator("button.approve").isDisabled(), true, "jamais réactivée");
    assert.equal(await perimee.locator("button", { hasText: "Demander une modification" }).isDisabled(), true);
    await perimee.locator("button.approve").evaluate((b) => { b.disabled = false; b.click(); });
    assert.equal(page.posts.length, 1, "aucun nouvel envoi depuis la carte périmée");
    // Réessayer : la nouvelle version s'affiche et peut être décidée.
    await page.locator("#alerte button", { hasText: "Réessayer" }).click();
    await carte(page, "Nouvelle légende").waitFor();
    await carte(page, "Nouvelle légende").locator("button.approve").click();
    await page.locator("#statut", { hasText: "est validé" }).waitFor();
    assert.deepEqual(page.posts.map((p) => p.version), [ancienneVersion, approbation.empreinte(await o.item(id))], "l'ancienne version n'a été soumise qu'une fois, et refusée");
    assert.equal((await o.item(id)).legende, "Nouvelle légende");
    // 400 (contenu retiré de la validation par l'agence pendant la lecture).
    const id2 = await o.soumettre({ sujet: "Contenu retiré" });
    await page.reload();
    await carte(page, "Contenu retiré").waitFor();
    assert.equal((await o.admin("POST", "/api/calendar/update", { id: id2, statut: "brouillon" })).status, 200);
    await carte(page, "Contenu retiré").locator("button.approve").click();
    await page.locator("#statut", { hasText: "n'attend plus votre décision" }).waitFor();
    await page.waitForFunction(() => ![...document.querySelectorAll(".card")].some((c) => c.textContent.includes("Contenu retiré")));
    // 429 sur une décision : message adapté, « Réessayer ».
    const id3 = await o.soumettre({ sujet: "Contenu limité" });
    await page.reload();
    let limite = 1;
    await page.route("**/api/validation", (route) => (route.request().method() === "POST" && limite-- > 0 ? route.fulfill({ status: 429, headers: { "retry-after": "30" }, contentType: "application/json", body: "{}" }) : route.fallback()));
    await carte(page, "Contenu limité").locator("button.approve").click();
    await page.locator("#alerte", { hasText: "Trop de demandes en peu de temps" }).waitFor();
    assert.equal(await stocke(page), g.jeton, "jeton conservé après 429");
    await page.locator("#alerte button", { hasText: "Réessayer" }).click();
    await page.locator("#statut", { hasText: "« Contenu limité » est validé" }).waitFor();
    assert.equal((await o.item(id3)).statut, "approuvé");
  } finally { await navigateur.close(); await s.arreter(); }
});

test("Chromium décisions : double clic → une seule requête ; deux onglets → une seule décision acceptée ; commentaire exigé dans la page ; confirmation après la réponse du serveur", { skip: SANS_PW }, async () => {
  const s = lancer("decisions");
  const navigateur = await playwright.chromium.launch();
  try {
    const base = await s.pret;
    const o = await outils(base, s);
    const id = await o.soumettre({ sujet: "Double clic" });
    const idOnglets = await o.soumettre({ sujet: "Deux onglets" });
    const g = await o.generer();
    // Réponse du serveur retenue : aucune confirmation tant qu'elle n'est pas arrivée.
    let liberer;
    const retenue = new Promise((r) => (liberer = r));
    const page = await ouvrirPage(navigateur, base, g, {}, {
      avant: (p) => p.route("**/api/validation", async (route) => { if (route.request().method() === "POST") await retenue; return route.continue(); }),
    });
    await carte(page, "Double clic").locator("button.approve").dblclick();
    await page.waitForTimeout(200);
    assert.equal(page.posts.length, 1, "une seule requête");
    assert.equal(await page.locator("#statut").isHidden(), true, "aucune confirmation avant la réponse");
    liberer();
    await page.locator("#statut", { hasText: "« Double clic » est validé" }).waitFor();
    assert.equal(page.posts.length, 1);
    assert.equal((await o.item(id)).statut, "approuvé");
    // Commentaire exigé pour « modifier » (dans la page, sans requête).
    const c = carte(page, "Deux onglets");
    await c.locator("button", { hasText: "Demander une modification" }).click();
    assert.equal(await c.locator("textarea").getAttribute("aria-invalid"), "true");
    assert.equal(await page.evaluate(() => document.activeElement?.tagName), "TEXTAREA");
    await c.locator("text=Indiquez ce qu'il faut modifier").waitFor();
    await c.locator("textarea").fill("   ");
    await c.locator("button", { hasText: "Demander une modification" }).click();
    assert.equal(page.posts.length, 1, "espaces seuls : rien envoyé");
    // Deux onglets, même lien, même contenu.
    const autre = await ouvrirPage(navigateur, base, g);
    await carte(autre, "Deux onglets").waitFor();
    await c.locator("textarea").fill("Changer la photo");
    await c.locator("button", { hasText: "Demander une modification" }).click();
    await page.locator("#statut", { hasText: "demande de modification pour « Deux onglets » a été envoyée" }).waitFor();
    await carte(autre, "Deux onglets").locator("button.approve").click();
    await autre.locator("#statut", { hasText: "n'attend plus votre décision" }).waitFor();
    await carte(autre, "Deux onglets").locator(".badge", { hasText: "Modification demandée" }).waitFor();
    const item = await o.item(idOnglets);
    assert.equal(item.statut, "modifs demandées", "une seule décision acceptée");
    assert.equal(item.decision_client.decision, "modifier");
    assert.equal(item.approbation, null);
  } finally { await navigateur.close(); await s.arreter(); }
});

test("Chromium F10 : demande enregistrée → contenu modifié par l'agence signalé, version concernée consultable, aucun faux message de résolution → renvoi → nouvelle décision ; badge distinct ; date à définir", { skip: SANS_PW }, async () => {
  const s = lancer("f10-page");
  const navigateur = await playwright.chromium.launch();
  try {
    const base = await s.pret;
    const o = await outils(base, s);
    const id = await o.soumettre({ sujet: "Soldes", legende: "Texte initial" });
    // F2c-2 (Q1) : un NOUVEL envoi au client sans date, ou sans heure, est refusé (400, rien n'est écrit)…
    for (const manque of [{ date: "" }, { heure: "" }]) {
      const c = await o.admin("POST", "/api/calendar", { date: "2027-02-10", heure: "10:00", plateforme: "Instagram", format: "Photo", sujet: "Refusé", legende: "L", image_url: "", ...manque });
      assert.equal(c.status, 200, c.texte);
      const avantRefus = lire(s.calendrier());
      assert.equal((await o.admin("POST", "/api/calendar/update", { id: c.json.id, statut: "en validation" })).status, 400);
      assert.equal(lire(s.calendrier()), avantRefus, "rien n'est écrit");
    }
    // … mais une ANCIENNE donnée sans date, déjà en validation (antérieure à F2c-2), s'affiche « Date à définir ».
    {
      const f = s.calendrier();
      const cal = JSON.parse(lire(f));
      cal.push({ id: "ancien-sans-date", date: "", heure: "10:00", plateforme: "Instagram", format: "Photo", sujet: "Sans date", legende: "Légende", image_url: "", statut: "en validation" });
      fs.writeFileSync(f, JSON.stringify(cal));
    }
    const g = await o.generer();
    const page = await ouvrirPage(navigateur, base, g);
    await carte(page, "Sans date").locator("text=Date à définir").waitFor();
    assert.equal(await page.locator("text=Invalid Date").count(), 0);
    const c = carte(page, "Soldes");
    await c.locator("textarea").fill("Mettre le pourcentage");
    await c.locator("button", { hasText: "Demander une modification" }).click();
    await page.locator("#statut", { hasText: "a été envoyée" }).waitFor();
    await c.locator(".badge.modif", { hasText: "Modification demandée" }).waitFor();
    assert.notEqual(await c.locator(".badge").evaluate((b) => getComputedStyle(b).color), await page.evaluate(() => { const t = document.createElement("span"); t.className = "badge ok"; document.body.append(t); const col = getComputedStyle(t).color; t.remove(); return col; }), "badge distinct de « Validé »");
    await c.locator("text=Votre demande a été transmise à l'agence.").waitFor();
    await c.locator("text=« Mettre le pourcentage »").waitFor();
    // L'agence modifie sans renvoyer.
    await o.admin("POST", "/api/calendar/update", { id, legende: "Texte avec -30 %" });
    await page.reload();
    await c.locator("text=L'agence a modifié ce contenu depuis votre demande").waitFor();
    assert.equal(await c.locator("text=Votre demande a été transmise").count(), 0);
    assert.equal(await c.locator("text=/traitée|résolue/").count(), 0, "aucun faux message de résolution");
    assert.equal(await c.locator("button.approve").count(), 0, "aucune décision possible avant le renvoi");
    await c.locator(".etiquette-version", { hasText: "Version actuelle" }).waitFor();
    await c.locator(".legende", { hasText: "Texte avec -30 %" }).waitFor();
    // Version concernée par la demande, consultable.
    await c.locator("summary", { hasText: "Voir la version concernée par votre demande" }).click();
    await c.locator(".version-concernee .legende", { hasText: "Texte initial" }).waitFor();
    // Renvoi au client : nouvelle décision possible, avec le rappel de sa demande.
    await o.admin("POST", "/api/calendar/update", { id, statut: "en validation" });
    await page.reload();
    await c.locator("text=soumis de nouveau après votre demande de modification").waitFor();
    await c.locator("text=« Mettre le pourcentage »").waitFor();
    await c.locator("button.approve").click();
    await page.locator("#statut", { hasText: "« Soldes » est validé" }).waitFor();
    const item = await o.item(id);
    assert.equal(item.statut, "approuvé");
    assert.equal(item.decisions_client_precedentes.length, 1, "historique conservé");
    assert.equal(item.decisions_client_precedentes[0].commentaire, "Mettre le pourcentage");
  } finally { await navigateur.close(); await s.arreter(); }
});

test("Chromium accessibilité : étiquette, aria-describedby, régions live, clavier, focus après décision, arbre d'accessibilité ; mobile sans défilement horizontal ; contrastes", { skip: SANS_PW }, async () => {
  const s = lancer("a11y");
  const navigateur = await playwright.chromium.launch();
  try {
    const base = await s.pret;
    const o = await outils(base, s);
    await o.soumettre({ sujet: "Contenu accessible", legende: "Une légende assez longue pour passer à la ligne sur un petit écran de téléphone." });
    await o.soumettre({ sujet: "Contenu illustré", image_url: "https://img.example/absent.png" });
    const g = await o.generer();
    const contexte = await navigateur.newContext({ viewport: { width: 360, height: 740 } });
    const page = await ouvrirPage(contexte, base, g);
    const c = carte(page, "Contenu accessible");
    await c.waitFor();
    // Étiquette visible du champ, aide associée.
    const champ = page.getByLabel("Votre commentaire").first();
    assert.equal(await champ.evaluate((t) => t.tagName), "TEXTAREA");
    assert.match(await page.locator(`#${await champ.getAttribute("aria-describedby")}`).innerText(), /Obligatoire pour demander une modification/);
    // Valider désactivé : raison reliée par aria-describedby.
    const illustre = carte(page, "Contenu illustré");
    await illustre.locator("text=Le visuel ne peut pas être affiché").waitFor();
    const decrit = await illustre.locator("button.approve").getAttribute("aria-describedby");
    assert.ok(decrit);
    assert.equal(await page.locator(`#${decrit}`).getAttribute("aria-live"), "polite");
    // Régions de messages.
    assert.deepEqual(await page.evaluate(() => [["statut", "status", "polite"], ["alerte", "alert", "assertive"]].map(([id]) => { const z = document.getElementById(id); return [id, z.getAttribute("role"), z.getAttribute("aria-live")]; })), [["statut", "status", "polite"], ["alerte", "alert", "assertive"]]);
    // Arbre d'accessibilité.
    const arbre = await page.locator("main").ariaSnapshot();
    assert.match(arbre, /textbox "Votre commentaire"/);
    assert.match(arbre, /button "✓ Valider"/);
    assert.match(arbre, /button "✎ Demander une modification"/);
    assert.match(arbre, /heading "Contenus Maison Kora"/);
    // Clavier : du champ au bouton Valider (Tab), puis Entrée ; focus sur la confirmation.
    await c.locator("textarea").focus();
    await page.keyboard.press("Tab");
    assert.equal(await page.evaluate(() => document.activeElement?.textContent), "✓ Valider");
    await page.keyboard.press("Enter");
    await page.locator("#statut", { hasText: "« Contenu accessible » est validé" }).waitFor();
    assert.equal(await page.evaluate(() => document.activeElement?.id), "statut", "focus sur la confirmation");
    // Mobile : aucun défilement horizontal.
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), "pas de défilement horizontal à 360 px");
    // Contrastes (WCAG AA, texte normal ≥ 4,5:1).
    const contrastes = await page.evaluate(() => {
      const rgb = (s) => s.match(/\d+(\.\d+)?/g).slice(0, 3).map(Number);
      const lum = ([r, g, b]) => { const f = (v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; }; return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b); };
      const ratio = (a, b) => { const [x, y] = [lum(rgb(a)), lum(rgb(b))].sort((m, n) => n - m); return (x + 0.05) / (y + 0.05); };
      const mesurer = (classe, parent = document.body) => { const e = document.createElement("span"); e.className = classe; e.textContent = "x"; parent.append(e); const st = getComputedStyle(e); const r = { couleur: st.color, fond: st.backgroundColor }; e.remove(); return r; };
      const fondCarte = getComputedStyle(document.querySelector(".card")).backgroundColor;
      const out = {};
      for (const cl of ["badge attente", "badge modif", "badge ok", "message", "message erreur", "info-version"]) { const m = mesurer(cl); out[cl] = ratio(m.couleur, m.fond); }
      out.muted = ratio(mesurer("muted").couleur, fondCarte);
      return out;
    });
    for (const [classe, r] of Object.entries(contrastes)) assert.ok(r >= 4.5, `${classe} : ${r.toFixed(2)}:1`);
    await contexte.close();
  } finally { await navigateur.close(); await s.arreter(); }
});
