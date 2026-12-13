// Lot F1 : brouillons isolés par marque (D1) et confirmation d'une publication
// faite à la main (D2). Données fictives, dossiers temporaires, réseaux sociaux
// simulés : aucune requête ne sort vers Internet (tout appel est compté et refusé).
import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { lancerServeur, ouvrirSession, requete } from "./aide-session.js";
import { nouvelleApprobation, appliquerChangements, visibleParClient, empreinte } from "../src/approbation.js";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "jurgenita-f1-"));
const runtimeDir = path.join(tmp, "runtime");
Object.assign(process.env, {
  JURGENITA_RUNTIME_DIR: runtimeDir,
  JURGENITA_SECRETS_DIR: path.join(tmp, "secrets"),
  JURGENITA_SECRETS_BACKUP_DIR: path.join(tmp, "sauvegardes"),
  // Accès Meta FICTIFS, associés explicitement à « kora » (V-03) ; « resto-afrik » n'a aucun accès.
  JURGENITA_ENV_MARQUE: "kora",
  META_ACCESS_TOKEN: "EAAFICTIFF1JETONXXXXXXXXXXXXXXXXXXXX", META_IG_USER_ID: "ig-fictif", META_PAGE_ID: "page-fictive",
  TIKTOK_ACCESS_TOKEN: "", LINKEDIN_ACCESS_TOKEN: "", GOOGLE_BUSINESS_LOCATION: "", TELEGRAM_BOT_TOKEN: "",
});
const A = "resto-afrik";
const B = "kora";

// Aucun appel réseau n'est permis dans ce processus : chacun est noté puis refusé.
const appelsExternes = [];
const realFetch = globalThis.fetch;
globalThis.fetch = async (url) => {
  appelsExternes.push(String(url));
  throw new Error("appel réseau interdit dans ce test");
};

let store;
let sources;
let publisher;
let brouillons;
let registre;

before(async () => {
  store = await import("../src/store.js");
  sources = await import("../src/sources.js");
  publisher = await import("../src/publisher.js");
  brouillons = await import("../src/brouillons.js");
  registre = await import("../src/registre-publications.js");
});

after(() => {
  globalThis.fetch = realFetch;
  fs.rmSync(tmp, { recursive: true, force: true });
});

const fichierRegistre = () => path.join(runtimeDir, registre.NOM_REGISTRE);
const texteRegistre = () => (fs.existsSync(fichierRegistre()) ? fs.readFileSync(fichierRegistre(), "utf8") : "");
const evenements = () => texteRegistre().split("\n").filter((l) => l.trim()).map((l) => JSON.parse(l));
const fichierBrouillons = () => path.join(runtimeDir, "drafts.json");
const texteBrouillons = () => (fs.existsSync(fichierBrouillons()) ? fs.readFileSync(fichierBrouillons(), "utf8") : null);

beforeEach(() => {
  appelsExternes.length = 0;
  store.write("calendar", [], A);
  store.write("calendar", [], B);
  store.write("drafts", []);
  fs.rmSync(fichierRegistre(), { force: true });
});

// ===========================================================================
// D1 : brouillons isolés par marque
// ===========================================================================

test("F1-D1 : un brouillon de la marque A n'est visible que dans A", () => {
  const d = brouillons.creer(A, { canal: "Instagram", destinataire: "@fictif", objet: "commentaire", texte: "Brouillon fictif A" });
  assert.equal(d.marque, A);
  assert.ok(d.id && d.cree);
  assert.deepEqual(brouillons.lister(A).map((x) => x.id), [d.id], "A garde l'accès à son brouillon");
  assert.deepEqual(brouillons.lister(B), [], "B ne voit pas le brouillon de A");
  const dB = brouillons.creer(B, { canal: "email", destinataire: "b@mail.example", objet: "o", texte: "Brouillon fictif B" });
  assert.deepEqual(brouillons.lister(B).map((x) => x.id), [dB.id]);
  assert.deepEqual(brouillons.lister(A).map((x) => x.id), [d.id]);
});

test("F1-D1 : la marque fournie dans les champs est ignorée (marque de la requête seulement)", () => {
  const d = brouillons.creer(A, { canal: "Instagram", destinataire: "@x", objet: "o", texte: "t", marque: B, cree: "2000-01-01T00:00:00.000Z" });
  assert.equal(d.marque, A);
  assert.notEqual(d.cree, "2000-01-01T00:00:00.000Z");
  assert.deepEqual(brouillons.lister(B), []);
});

test("F1-D1 : entrées malformées du fichier ignorées à la lecture", () => {
  store.write("drafts", [null, "texte", [1, 2], 42, { id: "x", texte: "sans marque" }]);
  assert.deepEqual(brouillons.lister(A), []);
  assert.deepEqual(brouillons.lister(B), []);
  store.write("drafts", { pas: "une liste" });
  assert.deepEqual(brouillons.lister(A), []);
});

test("F1-D1 : anciens brouillons sans marque visibles nulle part, jamais supprimés", () => {
  const anciens = [
    { id: "ancien1", canal: "email", destinataire: "a@mail.example", objet: "o", texte: "Ancien sans marque" },
    { id: "ancien2", canal: "Instagram", destinataire: "@y", objet: "o", texte: "Marque vide", marque: "" },
    { id: "inconnue", texte: "Marque inexistante", marque: "marque-inexistante" },
  ];
  store.write("drafts", anciens);
  assert.deepEqual(brouillons.lister(A), []);
  assert.deepEqual(brouillons.lister(B), []);
  const d = brouillons.creer(A, { canal: "email", destinataire: "a@mail.example", objet: "o", texte: "Nouveau" });
  const fichier = JSON.parse(texteBrouillons());
  assert.deepEqual(fichier.slice(0, anciens.length), anciens, "anciens brouillons conservés tels quels");
  assert.equal(fichier.length, anciens.length + 1);
  assert.deepEqual(brouillons.lister(A).map((x) => x.id), [d.id], "aucun ancien brouillon rattaché à A");
});

test("F1-D1 : marque inconnue ou mal formée → refus (404), rien n'est écrit", () => {
  store.write("drafts", [{ id: "d1", texte: "x", marque: A }]);
  const avant = texteBrouillons();
  for (const m of ["marque-inexistante", "../kora", "", undefined, null, "KORA"]) {
    assert.throws(() => brouillons.lister(m), (e) => e.status === 404, `lister ${m}`);
    assert.throws(() => brouillons.creer(m, { texte: "pirate" }), (e) => e.status === 404, `creer ${m}`);
  }
  assert.equal(texteBrouillons(), avant);
});

test("F1-D1 : le serveur et l'outil de l'agent passent par le module isolé", () => {
  const serveur = fs.readFileSync(path.join(root, "server.js"), "utf8");
  const agent = fs.readFileSync(path.join(root, "src", "claude.js"), "utf8");
  const globales = serveur.match(/const GLOBAL_DATA = \{([^\n]*)\};/);
  assert.ok(globales && !/drafts/.test(globales[1]), "les brouillons ne sont plus des données globales");
  assert.match(serveur, /drafts: \(b\) => brouillons\.lister\(b\)/);
  assert.match(serveur, /brouillons\.creer\(brand, body\)/);
  assert.doesNotMatch(serveur, /store\.(append|read|write)\("drafts"/, "aucun accès direct aux brouillons dans le serveur");
  const outil = agent.slice(agent.indexOf('name: "preparer_brouillon"'), agent.indexOf('name: "memoriser"'));
  assert.match(outil, /brouillons\.creer\(brand, input\)/, "preparer_brouillon crée le brouillon pour SA marque");
  assert.doesNotMatch(agent, /store\.(append|read|write)\("drafts"/);
});

// ===========================================================================
// D2 : confirmation d'une publication faite à la main
// ===========================================================================

const HIER = "2026-01-01";
const MAINTENANT = new Date("2026-06-01T12:00:00Z");
const contenu = (id, extra = {}, par = "agence") => {
  const x = { id, date: HIER, heure: "10:00", plateforme: "TikTok", format: "Vidéo", sujet: `Sujet ${id}`, legende: `Légende ${id}`, image_url: "", statut: "à publier manuellement", ...extra };
  return "approbation" in extra ? x : { ...x, approbation: nouvelleApprobation(x, par) };
};
const etat = (brand, id) => sources.calendar(brand).find((x) => x.id === id);

test("F1-D2 : approuvé → programmateur → « à publier manuellement » → confirmation → publié", async () => {
  const x = contenu("m1", { statut: "approuvé" });
  store.write("calendar", [x], A);
  const messages = [];
  await publisher.tick(async (m) => messages.push(m), MAINTENANT);
  const manuel = etat(A, "m1");
  assert.equal(manuel.statut, "à publier manuellement");
  assert.deepEqual(manuel.approbation, x.approbation, "le programmateur conserve l'approbation");
  assert.equal(messages.length, 1);

  const r = publisher.confirmerPublicationManuelle(A, "m1", { post_id: "  https://www.tiktok.com/@fictif/video/1  " });
  assert.equal(r.statut, "publié");
  assert.equal(r.publie_manuellement, true);
  assert.equal(r.post_id, "https://www.tiktok.com/@fictif/video/1");
  assert.equal(r.erreur, "");
  assert.ok(!Number.isNaN(Date.parse(r.publie_le)));
  assert.deepEqual(r.approbation, x.approbation, "approbation conservée");
  assert.deepEqual(etat(A, "m1"), r, "état durable");

  const ev = evenements();
  assert.equal(ev.length, 1);
  assert.equal(ev[0].type, "publie");
  assert.equal(ev[0].source, "manuel");
  assert.equal(ev[0].marque, A);
  assert.equal(ev[0].id, "m1");
  assert.equal(ev[0].destination, "TikTok");
  assert.ok(registre.dejaPublie(registre.lire(runtimeDir), A, "m1"));
  // Pas de seconde confirmation, ni publication, ni retour arrière à la main.
  assert.throws(() => publisher.confirmerPublicationManuelle(A, "m1"), (e) => e.status === 409);
  await assert.rejects(publisher.publishNow(A, "m1"), (e) => e.status === 409);
  assert.throws(() => publisher.verifierModification(A, "m1", { statut: "approuvé" }), (e) => e.status === 409);
  assert.equal(evenements().length, 1);
  assert.equal(appelsExternes.length, 0, "aucun appel externe");
});

test("F1-D2 : sans référence de publication, confirmation acceptée (post_id vide)", () => {
  store.write("calendar", [contenu("m2")], A);
  const r = publisher.confirmerPublicationManuelle(A, "m2");
  assert.equal(r.statut, "publié");
  assert.equal(r.post_id, "");
  assert.equal(evenements()[0].post_id, undefined);
});

test("F1-D2 : refus depuis tout autre statut, sans modification ni inscription au registre", () => {
  const autres = publisher.STATUTS.filter((s) => s !== "à publier manuellement");
  assert.equal(autres.length, publisher.STATUTS.length - 1);
  store.write("calendar", autres.map((s, i) => contenu(`s${i}`, { statut: s })), A);
  const avant = JSON.stringify(sources.calendar(A));
  autres.forEach((s, i) => {
    assert.throws(() => publisher.confirmerPublicationManuelle(A, `s${i}`), (e) => e.status === 409, s);
  });
  assert.equal(JSON.stringify(sources.calendar(A)), avant);
  assert.equal(texteRegistre(), "");
});

test("F1-D2 : approbation absente, altérée, ou contenu modifié après approbation → refus", () => {
  const sans = contenu("sans", { approbation: undefined });
  delete sans.approbation;
  const nulle = contenu("nulle", { approbation: null });
  const alteree = contenu("alteree");
  alteree.approbation = { ...alteree.approbation, empreinte: "0".repeat(64) };
  const modifie = contenu("modifie");
  modifie.legende = "Légende changée après approbation";
  const origine = contenu("origine");
  origine.approbation = { ...origine.approbation, par: "pirate" };
  store.write("calendar", [sans, nulle, alteree, modifie, origine], A);
  const avant = JSON.stringify(sources.calendar(A));
  for (const id of ["sans", "nulle", "alteree", "modifie", "origine"]) {
    assert.throws(() => publisher.confirmerPublicationManuelle(A, id), (e) => e.status === 409 && /approbation/i.test(e.message), id);
  }
  assert.equal(JSON.stringify(sources.calendar(A)), avant, "rien n'est modifié");
  assert.equal(texteRegistre(), "");
});

test("F1-D2 : enregistrer le contenu depuis l'interface retire l'approbation → confirmation refusée", () => {
  store.write("calendar", [contenu("edite")], A);
  const item = etat(A, "edite");
  sources.updateCalendarItem(A, "edite", appliquerChangements(item, { legende: "Nouvelle légende" }));
  assert.equal(etat(A, "edite").approbation, null);
  assert.throws(() => publisher.confirmerPublicationManuelle(A, "edite"), (e) => e.status === 409);
  assert.equal(texteRegistre(), "");
});

test("F1-D2 : contenu de démonstration sans approbation → refus (aucune exception)", async () => {
  const demo = { id: "demo1", demo: true, date: HIER, heure: "10:00", plateforme: "Facebook", format: "Post", sujet: "Démo", legende: "d", image_url: "", statut: "approuvé" };
  store.write("calendar", [demo], A);
  await publisher.tick(async () => {}, MAINTENANT);
  assert.equal(etat(A, "demo1").statut, "à publier manuellement");
  assert.throws(() => publisher.confirmerPublicationManuelle(A, "demo1"), (e) => e.status === 409);
  assert.equal(etat(A, "demo1").statut, "à publier manuellement");
  assert.equal(texteRegistre(), "");
});

test("F1-D2 : maintenance, verrou actif, doublon, contenu absent, référence invalide → refus contrôlés", () => {
  store.write("calendar", [contenu("m3")], A);
  const avant = JSON.stringify(sources.calendar(A));
  store.debutMaintenance("test F1");
  try {
    assert.throws(() => publisher.confirmerPublicationManuelle(A, "m3"), (e) => e.status === 409 && /maintenance/i.test(e.message));
  } finally {
    store.finMaintenance();
  }
  const verrou = publisher.acquerirVerrou(A, "m3", "tiktok:test");
  try {
    assert.throws(() => publisher.confirmerPublicationManuelle(A, "m3"), (e) => e.status === 409);
  } finally {
    verrou.liberer();
  }
  assert.throws(() => publisher.confirmerPublicationManuelle(A, "absent"), (e) => e.status === 404);
  for (const ref of ["x".repeat(201), "ligne1\nligne2", 42, null]) {
    assert.throws(() => publisher.confirmerPublicationManuelle(A, "m3", { post_id: ref }), (e) => e.status === 400, String(ref).slice(0, 20));
  }
  assert.equal(JSON.stringify(sources.calendar(A)), avant);
  assert.equal(texteRegistre(), "");
  // Identifiant en double : aucune modification.
  store.write("calendar", [contenu("dbl"), contenu("dbl", { sujet: "Autre" })], A);
  const avantDbl = JSON.stringify(sources.calendar(A));
  assert.throws(() => publisher.confirmerPublicationManuelle(A, "dbl"), (e) => e.status === 409);
  assert.equal(JSON.stringify(sources.calendar(A)), avantDbl);
  assert.equal(texteRegistre(), "");
  // Référence de 200 caractères : acceptée.
  store.write("calendar", [contenu("m4")], A);
  assert.equal(publisher.confirmerPublicationManuelle(A, "m4", { post_id: "r".repeat(200) }).post_id.length, 200);
});

test("F1-D2 : registre avec tentative sans résultat, ou publication déjà connue → refus", () => {
  store.write("calendar", [contenu("ouv"), contenu("connu")], A);
  registre.inscrire(runtimeDir, { marque: A, id: "ouv", type: "tentative", tentative: "t-ouverte", destination: "TikTok" });
  registre.inscrire(runtimeDir, { marque: A, id: "connu", type: "publie", post_id: "ancien", source: "verification" });
  const avant = texteRegistre();
  assert.throws(() => publisher.confirmerPublicationManuelle(A, "ouv"), (e) => e.status === 409 && /résultat connu/.test(e.message));
  assert.throws(() => publisher.confirmerPublicationManuelle(A, "connu"), (e) => e.status === 409 && /déjà été publié/.test(e.message));
  assert.equal(texteRegistre(), avant);
  assert.equal(etat(A, "ouv").statut, "à publier manuellement");
});

test("F1-D2 : une marque ne confirme jamais le contenu d'une autre", () => {
  store.write("calendar", [contenu("m5")], A);
  assert.throws(() => publisher.confirmerPublicationManuelle(B, "m5"), (e) => e.status === 404);
  assert.equal(etat(A, "m5").statut, "à publier manuellement");
  assert.equal(texteRegistre(), "");
});

test("F1-D2 : contenu approuvé par le client puis confirmé → toujours visible pour le client, publié", () => {
  store.write("calendar", [contenu("cli", {}, "client")], A);
  assert.equal(visibleParClient(etat(A, "cli")), false, "« à publier manuellement » n'est pas montré au client");
  const r = publisher.confirmerPublicationManuelle(A, "cli");
  assert.equal(r.approbation.par, "client");
  assert.equal(visibleParClient(r), true);
});

test("F1-D2 : prepareRepublication après une confirmation, puis nouveau cycle manuel", async () => {
  store.write("calendar", [contenu("rep")], A);
  publisher.confirmerPublicationManuelle(A, "rep", { post_id: "ref-1" });
  const r = publisher.prepareRepublication(A, "rep");
  assert.equal(r.statut, "brouillon");
  assert.equal(r.publie_manuellement, false);
  assert.equal(r.approbation, null);
  assert.deepEqual(r.publications_precedentes.map((p) => p.post_id), ["ref-1"]);
  // Nouvelle approbation explicite, puis le programmateur, puis confirmation.
  sources.updateCalendarItem(A, "rep", appliquerChangements(etat(A, "rep"), { statut: "approuvé" }));
  await publisher.tick(async () => {}, MAINTENANT);
  assert.equal(etat(A, "rep").statut, "à publier manuellement");
  assert.equal(publisher.confirmerPublicationManuelle(A, "rep", { post_id: "ref-2" }).statut, "publié");
  assert.equal(registre.lire(runtimeDir).get(`${A}\0rep`).publications, 2);
});

test("F1-D2 : la confirmation inscrite au registre empêche une publication automatique en double", async () => {
  // Marque B : Facebook connecté (accès fictifs). Contenu confirmé à la main...
  const x = contenu("dbl-auto", { plateforme: "Facebook", format: "Post" });
  store.write("calendar", [x], B);
  publisher.confirmerPublicationManuelle(B, "dbl-auto");
  // ...puis remis « approuvé » par un ancien état (restauration, édition du fichier).
  store.write("calendar", [{ ...x, statut: "approuvé" }], B);
  await assert.rejects(publisher.publishNow(B, "dbl-auto"), (e) => e.status === 409 && /registre/.test(e.message));
  const done = await publisher.tick(async () => {}, MAINTENANT);
  assert.equal(done.length, 0);
  assert.equal(appelsExternes.length, 0, "aucune requête vers Meta");
});

// ---------------------------------------------------------------------------
// F-1 : reprise après inscription au registre réussie et écriture du calendrier échouée
// ---------------------------------------------------------------------------
// Échec simulé de l'écriture d'un calendrier : le stockage écrit un fichier
// temporaire puis le renomme ; le renommage vers calendar.json échoue ici. Le
// registre (ajout de lignes, sans renommage) n'est pas concerné.
function sansEcritureCalendrier(fn) {
  const original = fs.renameSync;
  fs.renameSync = (source, cible, ...reste) => {
    if (path.basename(String(cible)) === "calendar.json") throw Object.assign(new Error("Échec d'écriture simulé"), { code: "EIO" });
    return original.call(fs, source, cible, ...reste);
  };
  try { return fn(); } finally { fs.renameSync = original; }
}
const publicationsDe = (brand, id) => evenements().filter((e) => e.marque === brand && e.id === id && e.type === "publie");

test("F1-F1 : registre inscrit, calendrier non écrit → reprise idempotente, une seule publication inscrite", async () => {
  // 1-2. Contenu approuvé, passé « à publier manuellement » par le programmateur.
  store.write("calendar", [contenu("rp", { statut: "approuvé" })], A);
  await publisher.tick(async () => {}, MAINTENANT);
  assert.equal(etat(A, "rp").statut, "à publier manuellement");
  const avant = JSON.stringify(sources.calendar(A));
  // 3-4. Inscription au registre réussie, écriture du calendrier échouée.
  assert.throws(() => sansEcritureCalendrier(() => publisher.confirmerPublicationManuelle(A, "rp", { post_id: "ref-initiale" })), /simulé/);
  // 5. Exactement un événement ; calendrier inchangé.
  assert.equal(publicationsDe(A, "rp").length, 1);
  assert.equal(publicationsDe(A, "rp")[0].source, "manuel");
  assert.equal(evenements().length, 1);
  assert.equal(JSON.stringify(sources.calendar(A)), avant, "calendrier inchangé après l'échec");
  // Un second échec pendant la reprise n'inscrit rien de plus.
  assert.throws(() => sansEcritureCalendrier(() => publisher.confirmerPublicationManuelle(A, "rp")), /simulé/);
  assert.equal(evenements().length, 1, "reprise échouée : aucune inscription supplémentaire");
  // 6-7. Nouvelle confirmation : le calendrier passe « publié ».
  const r = publisher.confirmerPublicationManuelle(A, "rp", { post_id: "autre-ref" });
  assert.equal(r.statut, "publié");
  assert.equal(r.publie_manuellement, true);
  assert.equal(r.post_id, "ref-initiale", "la référence inscrite au registre fait foi");
  assert.ok(r.approbation, "approbation conservée");
  // 8. Toujours exactement un événement.
  assert.equal(evenements().length, 1);
  // 9. Nouvelle confirmation : refusée, rien de plus.
  assert.throws(() => publisher.confirmerPublicationManuelle(A, "rp"), (e) => e.status === 409);
  assert.equal(evenements().length, 1);
  assert.equal(registre.lire(runtimeDir).get(`${A}\0rp`).publications, 1);
  assert.equal(appelsExternes.length, 0);
});

test("F1-F1 : reprise sans référence inscrite → référence de la nouvelle demande", () => {
  store.write("calendar", [contenu("rp2")], A);
  assert.throws(() => sansEcritureCalendrier(() => publisher.confirmerPublicationManuelle(A, "rp2")), /simulé/);
  assert.equal(publisher.confirmerPublicationManuelle(A, "rp2", { post_id: "ref-tardive" }).post_id, "ref-tardive");
  assert.equal(evenements().length, 1);
});

test("F1-F1 : reprise après une nouvelle publication préparée (historique d'une publication)", () => {
  store.write("calendar", [contenu("rp3")], A);
  publisher.confirmerPublicationManuelle(A, "rp3", { post_id: "p1" });
  publisher.prepareRepublication(A, "rp3");
  // Nouveau cycle : approuvé de nouveau puis « à publier manuellement » (approbation valide).
  const x = etat(A, "rp3");
  const y = { ...x, statut: "à publier manuellement" };
  store.write("calendar", [{ ...y, approbation: nouvelleApprobation(y, "agence") }], A);
  assert.throws(() => sansEcritureCalendrier(() => publisher.confirmerPublicationManuelle(A, "rp3", { post_id: "p2" })), /simulé/);
  assert.equal(publicationsDe(A, "rp3").length, 2);
  const r = publisher.confirmerPublicationManuelle(A, "rp3");
  assert.equal(r.statut, "publié");
  assert.equal(r.post_id, "p2");
  assert.equal(publicationsDe(A, "rp3").length, 2, "aucune inscription supplémentaire");
});

test("F1-F1 : publication automatique, vérification ou historique déjà inscrits → aucune reprise", () => {
  store.write("calendar", [contenu("auto"), contenu("verif"), contenu("hist")], A);
  registre.inscrire(runtimeDir, { marque: A, id: "auto", type: "tentative", tentative: "t-auto", destination: "facebook:page" });
  registre.inscrire(runtimeDir, { marque: A, id: "auto", type: "publie", tentative: "t-auto", post_id: "fb_1", destination: "facebook:page" });
  registre.inscrire(runtimeDir, { marque: A, id: "verif", type: "publie", post_id: "v", source: "verification" });
  registre.ajouterLignes(runtimeDir, [registre.ligne({ marque: A, id: "hist", type: "historique", publications: 1 })]);
  const avantCal = JSON.stringify(sources.calendar(A));
  const avantReg = texteRegistre();
  for (const id of ["auto", "verif", "hist"]) {
    assert.throws(() => publisher.confirmerPublicationManuelle(A, id), (e) => e.status === 409 && /déjà été publié/.test(e.message), id);
  }
  assert.equal(JSON.stringify(sources.calendar(A)), avantCal);
  assert.equal(texteRegistre(), avantReg);
});

test("F1-F1 : plusieurs publications inattendues, ou manuelle suivie d'une automatique → refus", () => {
  store.write("calendar", [contenu("deux"), contenu("puis-auto")], A);
  registre.inscrire(runtimeDir, { marque: A, id: "deux", type: "publie", source: "manuel" });
  registre.inscrire(runtimeDir, { marque: A, id: "deux", type: "publie", source: "manuel" });
  registre.inscrire(runtimeDir, { marque: A, id: "puis-auto", type: "publie", source: "manuel" });
  registre.inscrire(runtimeDir, { marque: A, id: "puis-auto", type: "publie", post_id: "auto" });
  const avantCal = JSON.stringify(sources.calendar(A));
  const avantReg = texteRegistre();
  for (const id of ["deux", "puis-auto"]) {
    assert.throws(() => publisher.confirmerPublicationManuelle(A, id), (e) => e.status === 409, id);
  }
  assert.equal(JSON.stringify(sources.calendar(A)), avantCal);
  assert.equal(texteRegistre(), avantReg);
});

test("F1-F1 : registre incohérent (tentative ouverte après la publication manuelle) ou illisible → refus", () => {
  store.write("calendar", [contenu("incoh"), contenu("illis")], A);
  registre.inscrire(runtimeDir, { marque: A, id: "incoh", type: "publie", source: "manuel" });
  registre.inscrire(runtimeDir, { marque: A, id: "incoh", type: "tentative", tentative: "t-x", destination: "TikTok" });
  const avantReg = texteRegistre();
  assert.throws(() => publisher.confirmerPublicationManuelle(A, "incoh"), (e) => e.status === 409 && /résultat connu/.test(e.message));
  assert.equal(texteRegistre(), avantReg);
  // Registre illisible (un dossier à sa place) : refus, rien n'est modifié.
  fs.rmSync(fichierRegistre(), { force: true });
  fs.mkdirSync(fichierRegistre());
  try {
    const avantCal = JSON.stringify(sources.calendar(A));
    assert.throws(() => publisher.confirmerPublicationManuelle(A, "illis"), (e) => e.status === 409 && /illisible/.test(e.message));
    assert.equal(JSON.stringify(sources.calendar(A)), avantCal);
  } finally {
    fs.rmSync(fichierRegistre(), { recursive: true, force: true });
  }
});

test("F1-F1 : approbation devenue invalide avant la reprise → refus, aucune inscription", () => {
  store.write("calendar", [contenu("inv"), contenu("ret")], A);
  for (const id of ["inv", "ret"]) {
    assert.throws(() => sansEcritureCalendrier(() => publisher.confirmerPublicationManuelle(A, id)), /simulé/);
  }
  // « inv » : contenu modifié dans le fichier (empreinte plus valide) ; « ret » : approbation retirée par une modification.
  store.write("calendar", sources.calendar(A).map((x) => (x.id === "inv" ? { ...x, legende: "Légende changée" } : x)), A);
  sources.updateCalendarItem(A, "ret", appliquerChangements(etat(A, "ret"), { sujet: "Sujet changé" }));
  const avantCal = JSON.stringify(sources.calendar(A));
  const avantReg = texteRegistre();
  for (const id of ["inv", "ret"]) {
    assert.throws(() => publisher.confirmerPublicationManuelle(A, id), (e) => e.status === 409 && /approbation/i.test(e.message), id);
  }
  assert.equal(JSON.stringify(sources.calendar(A)), avantCal);
  assert.equal(texteRegistre(), avantReg);
  assert.equal(evenements().length, 2);
});

test("F1-F1 : après l'échec puis la reprise, aucune publication automatique possible", async () => {
  // Marque B : Facebook connecté (accès fictifs).
  const x = contenu("rp-auto", { plateforme: "Facebook", format: "Post" });
  store.write("calendar", [x], B);
  assert.throws(() => sansEcritureCalendrier(() => publisher.confirmerPublicationManuelle(B, "rp-auto")), /simulé/);
  // Avant même la reprise : remis « approuvé » (ancien état), aucune publication automatique.
  store.write("calendar", [{ ...x, statut: "approuvé" }], B);
  await assert.rejects(publisher.publishNow(B, "rp-auto"), (e) => e.status === 409 && /registre/.test(e.message));
  assert.equal((await publisher.tick(async () => {}, MAINTENANT)).length, 0);
  // Reprise, puis nouvel essai automatique.
  store.write("calendar", [x], B);
  assert.equal(publisher.confirmerPublicationManuelle(B, "rp-auto").statut, "publié");
  store.write("calendar", [{ ...x, statut: "approuvé" }], B);
  await assert.rejects(publisher.publishNow(B, "rp-auto"), (e) => e.status === 409);
  assert.equal((await publisher.tick(async () => {}, MAINTENANT)).length, 0);
  assert.equal(publicationsDe(B, "rp-auto").length, 1);
  assert.equal(appelsExternes.length, 0, "aucune requête vers Meta");
});

test("F1-D2 : les statuts de publication ne se posent toujours pas par la modification", () => {
  store.write("calendar", [contenu("m6")], A);
  for (const s of ["publication en cours", "publié", "à vérifier"]) {
    assert.throws(() => publisher.verifierModification(A, "m6", { statut: s }), (e) => e.status === 400, s);
  }
});

// ===========================================================================
// Chemin HTTP réel (serveur isolé, mode démo, aucun jeton)
// ===========================================================================

test("F1 (HTTP) : brouillons isolés, confirmation réservée à l'administrateur, client et autres sites refusés", async () => {
  const rt = path.join(tmp, "runtime-serveur");
  const secretsDir = path.join(tmp, "secrets-serveur");
  fs.mkdirSync(path.join(rt, "brands", A), { recursive: true });
  const cli = contenu("http-cli", {}, "client");
  fs.writeFileSync(path.join(rt, "brands", A, "calendar.json"), JSON.stringify([
    cli,
    contenu("http-app", { statut: "approuvé" }),
    { ...contenu("http-val", { statut: "en validation" }), approbation: null },
  ]));
  const anciens = [{ id: "ancien", canal: "email", destinataire: "a@mail.example", objet: "o", texte: "Ancien sans marque" }];
  fs.writeFileSync(path.join(rt, "drafts.json"), JSON.stringify(anciens));
  const server = lancerServeur(process.execPath, ["server.js"], {
    cwd: root,
    env: {
      ...process.env, PORT: "0", JURGENITA_DEMO: "1", JURGENITA_NO_SCHEDULER: "1",
      JURGENITA_RUNTIME_DIR: rt, JURGENITA_SECRETS_DIR: secretsDir, JURGENITA_SECRETS_BACKUP_DIR: path.join(tmp, "sauvegardes-serveur"),
      META_ACCESS_TOKEN: "", META_IG_USER_ID: "", META_PAGE_ID: "", TELEGRAM_BOT_TOKEN: "", GOOGLE_CLIENT_ID: "", GOOGLE_CLIENT_SECRET: "", JURGENITA_ENV_MARQUE: "",
    },
  });
  try {
    const base = await new Promise((resolve, reject) => {
      server.stdout.on("data", (c) => { const m = String(c).match(/http:\/\/[\d.]+:(\d+)/); if (m) resolve(`http://127.0.0.1:${m[1]}`); });
      server.on("exit", (code) => reject(new Error(`serveur arrêté (code ${code})`)));
    });
    const cookie = await ouvrirSession(base, secretsDir);
    const appel = (methode, p, { marque = A, corps, entetes = {}, session = true } = {}) =>
      requete(base, methode, p, { headers: { "x-jurgenita": "1", ...(session ? { cookie } : {}), ...(marque ? { "x-marque": marque } : {}), ...entetes }, corps });

    // ---------- D1 ----------
    const cree = await appel("POST", "/api/drafts", { corps: { canal: "Instagram", destinataire: "@fictif", objet: "commentaire", texte: "Brouillon HTTP A", marque: B } });
    assert.equal(cree.status, 200);
    assert.equal(cree.json.marque, A, "marque du corps ignorée");
    const lA = await appel("GET", "/api/data/drafts");
    const lB = await appel("GET", "/api/data/drafts", { marque: B });
    assert.deepEqual(lA.json.map((d) => d.id), [cree.json.id], "A voit son brouillon, et pas l'ancien sans marque");
    assert.deepEqual(lB.json, [], "B ne voit ni le brouillon de A, ni l'ancien sans marque");
    const fichierAvant = fs.readFileSync(path.join(rt, "drafts.json"), "utf8");
    assert.deepEqual(JSON.parse(fichierAvant)[0], anciens[0], "ancien brouillon conservé");
    // Marque inconnue : refus, rien n'est écrit.
    assert.equal((await appel("GET", "/api/data/drafts", { marque: "marque-inexistante" })).status, 404);
    assert.equal((await appel("POST", "/api/drafts", { marque: "marque-inexistante", corps: { canal: "Instagram", destinataire: "@x", objet: "o", texte: "pirate" } })).status, 404);
    assert.equal((await appel("GET", "/api/data/drafts?marque=marque-inexistante")).status, 404);
    // Aucune route de modification ni de suppression de brouillon : ni A ni B ne peuvent le faire par l'API.
    // (Requêtes sans corps : sur une route inexistante, le serveur répond sans lire le corps.)
    const JSON_SANS_CORPS = { "content-type": "application/json" };
    for (const m of [A, B]) {
      for (const p of ["/api/drafts/update", "/api/drafts/delete"]) {
        assert.equal((await appel("POST", p, { marque: m, entetes: JSON_SANS_CORPS })).status, 404, `${m} ${p}`);
      }
      assert.equal((await appel("PUT", "/api/drafts", { marque: m, entetes: JSON_SANS_CORPS })).status, 405);
      assert.equal((await appel("DELETE", "/api/drafts", { marque: m, entetes: JSON_SANS_CORPS })).status, 405);
    }
    assert.equal(fs.readFileSync(path.join(rt, "drafts.json"), "utf8"), fichierAvant, "fichier des brouillons inchangé");
    // Sans session : refus.
    assert.equal((await appel("GET", "/api/data/drafts", { session: false })).status, 401);

    // ---------- D2 ----------
    const route = "/api/calendar/publication-manuelle";
    const calendrier = () => fs.readFileSync(path.join(rt, "brands", A, "calendar.json"), "utf8");
    const registreSrv = () => { const f = path.join(rt, registre.NOM_REGISTRE); return fs.existsSync(f) ? fs.readFileSync(f, "utf8") : ""; };
    const avantCal = calendrier();
    const avantReg = registreSrv();
    // Lien de validation du client : son jeton n'ouvre JAMAIS cette route.
    const lien = await appel("POST", "/api/brand/validation-link", { corps: {} });
    const jeton = lien.json.chemin.split("#")[1];
    assert.equal((await appel("POST", route, { session: false, entetes: { "x-validation": jeton }, corps: { id: "http-cli" } })).status, 401, "client refusé");
    assert.equal((await appel("POST", route, { session: false, corps: { id: "http-cli" } })).status, 401, "sans session refusé");
    assert.equal((await appel("POST", route, { entetes: { origin: "https://attaquant.example", "sec-fetch-site": "cross-site" }, corps: { id: "http-cli" } })).status, 403, "autre site refusé");
    assert.equal((await appel("GET", route)).status, 405, "jamais en GET");
    // Entrées strictes (V-14).
    for (const corps of [{ id: "http-cli", statut: "publié" }, { id: "http-cli", approbation: {} }, { id: "http-cli", post_id: "x".repeat(201) }, { id: "http-cli", post_id: "a\nb" }, {}, { id: "" }, { id: 42 }]) {
      assert.equal((await appel("POST", route, { corps })).status, 400, JSON.stringify(corps).slice(0, 40));
    }
    // Statuts non admis, autre marque, contenu absent.
    assert.equal((await appel("POST", route, { corps: { id: "http-app" } })).status, 409, "« approuvé » jamais confirmé directement");
    assert.equal((await appel("POST", route, { corps: { id: "http-val" } })).status, 409);
    assert.equal((await appel("POST", route, { marque: B, corps: { id: "http-cli" } })).status, 404, "contenu d'une autre marque");
    assert.equal((await appel("POST", route, { corps: { id: "absent" } })).status, 404);
    assert.equal(calendrier(), avantCal, "aucune modification après les refus");
    assert.equal(registreSrv(), avantReg, "aucune inscription après les refus");
    // Le passage direct à « publié » reste refusé.
    assert.equal((await appel("POST", "/api/calendar/update", { corps: { id: "http-cli", statut: "publié" } })).status, 400);
    // Confirmation valide.
    const ok = await appel("POST", route, { corps: { id: "http-cli", post_id: "ref-http" } });
    assert.equal(ok.status, 200);
    assert.equal(ok.json.statut, "publié");
    assert.equal(ok.json.publie_manuellement, true);
    assert.equal(ok.json.post_id, "ref-http");
    assert.equal(ok.json.approbation.empreinte, empreinte(cli));
    assert.match(registreSrv(), /"source":"manuel"/);
    assert.equal((await appel("POST", route, { corps: { id: "http-cli" } })).status, 409, "pas de seconde confirmation");
    // Le client voit son contenu, publié.
    const vue = await appel("GET", "/api/validation", { session: false, marque: null, entetes: { "x-validation": jeton } });
    assert.equal(vue.status, 200);
    assert.equal(vue.json.contenus.find((c) => c.id === "http-cli")?.statut, "publié");
    // Le client ne peut pas agir sur un contenu publié.
    const v = vue.json.contenus.find((c) => c.id === "http-cli").version;
    assert.equal((await appel("POST", "/api/validation", { session: false, marque: null, entetes: { "x-validation": jeton }, corps: { id: "http-cli", decision: "modifier", version: v, commentaire: "x" } })).status, 400);
  } finally {
    server.kill();
  }
  assert.equal(appelsExternes.length, 0);
});
