// Lot F2b — D3 (Studio → Calendrier : texte complet) et D9 (« demain » dans le
// fuseau de la marque active, Africa/Douala par défaut).
// Les fonctions de l'interface sont extraites du fichier réellement servi
// (public/app.js) et exécutées isolément (aucun DOM). Serveur réel sur des
// dossiers temporaires pour l'enregistrement et V-08 ; données fictives ;
// aucun appel externe.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";
import { ouvrirSession, lancerServeur } from "./aide-session.js";
import { empreinte } from "../src/approbation.js";
import * as entrees from "../src/entrees.js";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
// Fins de ligne normalisées : sous Windows, Git peut extraire le fichier en CRLF.
const SOURCE = fs.readFileSync(path.join(root, "public", "app.js"), "utf8").replace(/\r\n/g, "\n");

// Bloc des fonctions pures F2b, délimité dans public/app.js.
function blocPur() {
  const m = SOURCE.match(/^\/\/ ---- F2b : fonctions pures[^\n]*\n([\s\S]*?)^\/\/ ---- fin des fonctions pures F2b ----$/m);
  assert.ok(m, "bloc des fonctions pures F2b introuvable dans public/app.js");
  return m[1];
}
const PURES = vm.runInNewContext(`${blocPur()}\n({ FUSEAU_PAR_DEFAUT, fuseauValide, fuseauMarque, demainCivil, texteCalendrier, sujetCalendrier })`);
const { FUSEAU_PAR_DEFAUT, fuseauValide, fuseauMarque, demainCivil, texteCalendrier, sujetCalendrier } = PURES;

// Fonction de premier niveau extraite telle quelle (« function nom(…) { … } » ou « async function »).
function fonction(nom) {
  const m = SOURCE.match(new RegExp(`^(?:async )?function ${nom}\\([^)]*\\) \\{\\n[\\s\\S]*?\\n\\}$`, "m"));
  assert.ok(m, `fonction ${nom} introuvable dans public/app.js`);
  return m[0];
}

// ---------------------------------------------------------------------------
// Câblage de l'interface (lecture du fichier servi)
// ---------------------------------------------------------------------------
test("F2b interface : plus de « maintenant + 24 h » ni de toISOString pour « demain » ; bouton et formulaire branchés", () => {
  assert.ok(!/tomorrow\s*\(/.test(SOURCE), "l'ancienne fonction tomorrow() n'existe plus");
  assert.ok(!/Date\.now\(\)\s*\+\s*86400000/.test(SOURCE), "aucun « maintenant + 24 h »");
  assert.ok(!/toISOString\(\)\.slice\(0, 10\)/.test(blocPur()), "aucun toISOString pour une date civile");
  assert.match(SOURCE, /onclick: \(\) => planifierDepuisStudio\(p\) \}, "\+ Calendrier"/, "le bouton « + Calendrier » passe par planifierDepuisStudio");
  assert.match(fonction("renderCalendar"), /majDateParDefaut\(\);/, "date par défaut actualisée à l'ouverture du calendrier");
  assert.match(SOURCE, /^ {2}majDateParDefaut\(\);$/m, "et au démarrage");
  assert.match(SOURCE, /\["fuseau", "Fuseau horaire/, "fuseau de la marque modifiable dans le profil");
  assert.equal(FUSEAU_PAR_DEFAUT, "Africa/Douala");
});

// ---------------------------------------------------------------------------
// D3 — texte final transmis au calendrier
// ---------------------------------------------------------------------------
test("F2b D3 : accroche + légende + hashtags réunis en un seul texte, dans cet ordre", () => {
  const post = { plateforme: "Instagram", format: "Reel", accroche: "Le ndolé de Maman revient !", legende: "Ce week-end seulement.\nRéservez vite.", hashtags: ["#Ndolé", "#Douala", "#CuisineAfricaine"] };
  assert.equal(texteCalendrier(post), "Le ndolé de Maman revient !\n\nCe week-end seulement.\nRéservez vite.\n\n#Ndolé #Douala #CuisineAfricaine");
  assert.equal(sujetCalendrier(post), "Le ndolé de Maman revient !");
});

test("F2b D3 : éléments absents, vides ou invalides → ni texte « undefined » ni ligne vide superflue", () => {
  assert.equal(texteCalendrier({ accroche: "A", legende: "L", hashtags: [] }), "A\n\nL");
  assert.equal(texteCalendrier({ accroche: "A", hashtags: ["#x"] }), "A\n\n#x");
  assert.equal(texteCalendrier({ legende: "L", hashtags: ["#x"] }), "L\n\n#x");
  assert.equal(texteCalendrier({ accroche: "A" }), "A");
  assert.equal(texteCalendrier({ hashtags: ["#x", "#y"] }), "#x #y");
  assert.equal(texteCalendrier({ accroche: "  ", legende: "\n\n", hashtags: ["", "  ", null, 42] }), "");
  assert.equal(texteCalendrier({}), "");
  assert.equal(texteCalendrier(undefined), "");
  assert.equal(texteCalendrier({ accroche: null, legende: 42, hashtags: "#pas-une-liste" }), "");
  for (const t of [texteCalendrier({ accroche: "A", legende: "L", hashtags: ["#x"] }), texteCalendrier({ legende: "L" })]) {
    assert.ok(!t.includes("undefined") && !t.includes("null"), t);
    assert.ok(!/\n{3,}/.test(t) && t === t.trim(), JSON.stringify(t));
  }
  assert.equal(sujetCalendrier({}), "");
});

test("F2b D3 : aucune répétition (accroche déjà en tête de la légende, hashtags déjà présents ou en double)", () => {
  // Accroche reprise au début de la légende : pas répétée.
  assert.equal(texteCalendrier({ accroche: "Samedi, c'est poulet DG", legende: "Samedi, c'est poulet DG !\nVenez tôt.", hashtags: [] }), "Samedi, c'est poulet DG !\nVenez tôt.");
  // Accroche qui n'est que le début d'un mot de la légende : conservée.
  assert.equal(texteCalendrier({ accroche: "Promo", legende: "Promotion spéciale ce soir" }), "Promo\n\nPromotion spéciale ce soir");
  assert.equal(texteCalendrier({ accroche: "Promo", legende: "Promo : -20 % ce soir" }), "Promo : -20 % ce soir");
  assert.equal(texteCalendrier({ accroche: "Même texte", legende: "même texte" }), "même texte");
  // Hashtags déjà dans la légende (casse et ponctuation finale ignorées), ou en double.
  assert.equal(
    texteCalendrier({ accroche: "A", legende: "Merci à tous #Douala. On vous attend #Ndolé!", hashtags: ["#douala", "#Ndolé", "#Ndolé", "#NDOLÉ", "#Nouveau", "#nouveau"] }),
    "A\n\nMerci à tous #Douala. On vous attend #Ndolé!\n\n#Nouveau",
  );
  // Tous les hashtags déjà présents : pas de dernier paragraphe vide.
  assert.equal(texteCalendrier({ accroche: "A", legende: "L #x #y", hashtags: ["#x", "#Y"] }), "A\n\nL #x #y");
  // Hashtag fourni sans « # » : complété, et comparé à la légende comme les autres.
  assert.equal(texteCalendrier({ legende: "L #Kribi", hashtags: ["kribi", "plage"] }), "L #Kribi\n\n#plage");
});

test("F2b D3 (N1) : hashtag déjà présent mais entouré de ponctuation → reconnu, pas ajouté une seconde fois ; texte d'origine intact", () => {
  for (const [legende, attendu] of [
    ["On vous attend (#Douala)", "On vous attend (#Douala)"],
    ["Rendez-vous « #Douala » ce soir", "Rendez-vous « #Douala » ce soir"],
    ["Merci [#Douala], à bientôt", "Merci [#Douala], à bientôt"],
    ["Ville : #Douala... et plus", "Ville : #Douala... et plus"],
    ["Ici #Douala#Kribi", "Ici #Douala#Kribi"],
    ["\"#douala\"", "\"#douala\""],
  ]) {
    assert.equal(texteCalendrier({ legende, hashtags: ["#Douala"] }), attendu, legende);
  }
  // Ponctuation d'origine conservée, autres hashtags ajoutés normalement.
  assert.equal(texteCalendrier({ accroche: "Venez (#Kribi) !", legende: "Le poisson braisé.", hashtags: ["#kribi", "#Poisson"] }), "Venez (#Kribi) !\n\nLe poisson braisé.\n\n#Poisson");
  // Un « # » isolé dans le texte n'est pas un hashtag (ex. « C# »).
  assert.equal(texteCalendrier({ legende: "On code en C# ici", hashtags: ["#Code"] }), "On code en C# ici\n\n#Code");
  // Même hashtag écrit avec un espace d'un côté et un « _ » de l'autre : reconnu (N1 + N3).
  assert.equal(texteCalendrier({ legende: "Le meilleur de la #Cuisine_africaine.", hashtags: ["#cuisine africaine"] }), "Le meilleur de la #Cuisine_africaine.");
});

test("F2b D3 (N2) : marqueurs sans contenu ignorés ; aucun hashtag vide généré", () => {
  for (const vide of ["#", "##", "###", " # ", "#  ", "#!!", "#…", "#_", "#___", "#.", "#\t", "\u00a0#\u00a0"]) {
    assert.equal(texteCalendrier({ legende: "L", hashtags: [vide] }), "L", JSON.stringify(vide));
  }
  const t = texteCalendrier({ legende: "L", hashtags: ["#", "##", "#Valide", "#!", "##Double"] });
  assert.equal(t, "L\n\n#Valide #Double", "« ## » en tête réduit à un seul « # »");
  assert.ok(!/(^|\s)#(\s|$)/.test(t), "aucun « # » isolé");
  // Seulement des marqueurs vides : ni dernier paragraphe, ni ligne vide.
  assert.equal(texteCalendrier({ accroche: "A", legende: "L", hashtags: ["#", "##", "#!"] }), "A\n\nL");
  // Ponctuation finale d'un hashtag fourni retirée ; contenu emoji ou chiffré conservé.
  assert.equal(texteCalendrier({ hashtags: ["#Douala!", "#2026", "#🍲", "#a."] }), "#Douala #2026 #🍲 #a");
});

test("F2b D3 (N3) : espaces internes remplacés par « _ », accents et Unicode conservés", () => {
  assert.equal(texteCalendrier({ legende: "L", hashtags: ["#Cuisine africaine"] }), "L\n\n#Cuisine_africaine");
  assert.equal(texteCalendrier({ hashtags: ["  #Été  à   Douala  "] }), "#Été_à_Douala", "espaces multiples et bords");
  assert.equal(texteCalendrier({ hashtags: ["#Café\tnoir", "#Plat\u00a0du\u00a0jour", "Fête de la musique"] }), "#Café_noir #Plat_du_jour #Fête_de_la_musique", "tabulation, espace insécable, sans « # »");
  assert.equal(texteCalendrier({ hashtags: ["#Ndolé de Maman 🍲", "#Ñandú mañana", "#Ελλάδα όμορφη", "#東京 グルメ"] }), "#Ndolé_de_Maman_🍲 #Ñandú_mañana #Ελλάδα_όμορφη #東京_グルメ");
  // Doublons repérés après normalisation (casse et espaces).
  assert.equal(texteCalendrier({ hashtags: ["#Cuisine africaine", "#cuisine_africaine", "#CUISINE   AFRICAINE"] }), "#Cuisine_africaine");
  // Aucun espace ne reste dans un hashtag généré.
  for (const tag of texteCalendrier({ hashtags: ["#a b", "c d e", "# f g "] }).split(" ")) assert.match(tag, /^#\S+$/u, tag);
});

test("F2b D3 : accents, caractères spéciaux, emojis et retours à la ligne utiles conservés ; espaces et lignes vides superflus retirés", () => {
  const legende = "Prix : 2 500 FCFA — « spécial » & <offert> 50 % !\r\n\r\n\r\n\r\nLigne 2 avec tabulation\tinterne   \n  indentation conservée\n🍲🔥";
  const t = texteCalendrier({ accroche: "  Ça déchire ! ", legende, hashtags: [" #ÉtéÀDouala ", "#Café_Noir", "#👩🏾‍🍳"] });
  assert.equal(t, "Ça déchire !\n\nPrix : 2 500 FCFA — « spécial » & <offert> 50 % !\n\nLigne 2 avec tabulation\tinterne\n  indentation conservée\n🍲🔥\n\n#ÉtéÀDouala #Café_Noir #👩🏾‍🍳");
  assert.ok(!t.includes("\r"), "fins de ligne Windows normalisées");
  // Sujet : l'accroche sur une seule ligne (le champ sujet refuse les retours à la ligne), 300 caractères au plus.
  assert.equal(sujetCalendrier({ accroche: "Ligne 1\nLigne\t2  " }), "Ligne 1 Ligne 2");
  const long = sujetCalendrier({ accroche: "é".repeat(400) });
  assert.equal(long.length, 300);
  assert.ok(long.endsWith("…"));
  // Emojis (2 unités UTF-16 chacun) : jamais coupés en deux, limite du serveur respectée.
  const emojis = sujetCalendrier({ accroche: "🍲".repeat(200) });
  assert.ok(emojis.length <= 300, `${emojis.length} unités`);
  assert.ok(!/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(emojis), "aucun demi-caractère");
  assert.equal(emojis, `${"🍲".repeat(149)}…`);
  assert.doesNotThrow(() => entrees.creationContenu({ sujet: emojis, legende: texteCalendrier({ accroche: "🍲".repeat(200) }) }), "accepté par le serveur");
});

test("F2b D3 : même transfert pour toutes les plateformes (plateforme et format inchangés, texte complet)", async () => {
  const appels = [];
  const toasts = [];
  const ctx = {
    texteCalendrier, sujetCalendrier, LEGENDE_MAX: 5000,
    demainMarque: () => "2026-12-10",
    api: async (chemin, corps) => { appels.push({ chemin, corps }); return { id: "x" }; },
    toast: (m) => toasts.push(m),
  };
  const planifier = vm.runInNewContext(`(${fonction("planifierDepuisStudio")})`, ctx);
  for (const [plateforme, format] of [["Instagram", "Reel"], ["Facebook", "Post"], ["TikTok", "Vidéo"], ["LinkedIn", "Article"], ["Google", "Actualité"]]) {
    await planifier({ plateforme, format, accroche: `Accroche ${plateforme}`, legende: "Légende\nsur deux lignes", hashtags: ["#Test"] });
  }
  assert.deepEqual(appels.map((a) => a.chemin), Array(5).fill("/api/calendar"));
  for (const { corps } of appels) {
    assert.deepEqual(Object.keys(corps).sort(), ["date", "format", "legende", "plateforme", "sujet"], "aucun champ hashtags séparé, aucune approbation");
    assert.equal(corps.date, "2026-12-10", "« demain » de la marque");
    assert.equal(corps.legende, `Accroche ${corps.plateforme}\n\nLégende\nsur deux lignes\n\n#Test`);
    assert.equal(corps.sujet, `Accroche ${corps.plateforme}`);
  }
  assert.deepEqual(appels.map((a) => `${a.corps.plateforme}/${a.corps.format}`), ["Instagram/Reel", "Facebook/Post", "TikTok/Vidéo", "LinkedIn/Article", "Google/Actualité"]);
  assert.deepEqual(toasts, Array(5).fill("Planifié pour demain"));
});

test("F2b D3 : texte trop long → rien n'est envoyé, message explicite ; erreur du serveur affichée", async () => {
  const appels = [];
  const toasts = [];
  const ctx = { texteCalendrier, sujetCalendrier, LEGENDE_MAX: 5000, demainMarque: () => "2026-12-10", toast: (m) => toasts.push(m), api: async (c, b) => { appels.push(b); throw new Error("Contenu refusé (test)"); } };
  const planifier = vm.runInNewContext(`(${fonction("planifierDepuisStudio")})`, ctx);
  await planifier({ plateforme: "Instagram", format: "Post", accroche: "A", legende: "x".repeat(5000), hashtags: ["#y"] });
  assert.equal(appels.length, 0, "aucune requête : jamais de contenu tronqué");
  assert.match(toasts.at(-1), /trop long.*rien n'a été ajouté/);
  await planifier({ plateforme: "Instagram", format: "Post", accroche: "A", legende: "L", hashtags: [] });
  assert.equal(appels.length, 1);
  assert.equal(toasts.at(-1), "Contenu refusé (test)", "erreur affichée, aucune promesse rejetée non gérée");
});

// ---------------------------------------------------------------------------
// D9 — « demain » dans le fuseau de la marque
// ---------------------------------------------------------------------------
const ancienDemain = (maintenant) => new Date(maintenant.getTime() + 86400000).toISOString().slice(0, 10);
const D = (iso) => new Date(iso);

test("F2b D9 : Africa/Douala (UTC+1), y compris juste avant et juste après minuit local", () => {
  const cas = [
    ["2026-12-08T10:00:00Z", "2026-12-09"],
    ["2026-12-08T22:59:59Z", "2026-12-09"], // 23:59:59 à Douala
    ["2026-12-08T23:00:00Z", "2026-12-10"], // 00:00 le 9 à Douala, encore le 8 en UTC
    ["2026-12-08T23:30:00Z", "2026-12-10"],
    ["2026-12-31T23:30:00Z", "2027-01-02"], // déjà le 1er janvier à Douala
    ["2026-12-30T23:30:00Z", "2027-01-01"], // changement d'année
    ["2027-02-28T12:00:00Z", "2027-03-01"], // année non bissextile
    ["2028-02-28T12:00:00Z", "2028-02-29"], // année bissextile
    ["2028-02-29T12:00:00Z", "2028-03-01"],
    ["2026-04-30T23:30:00Z", "2026-05-02"], // fin de mois, déjà le 1er mai à Douala
  ];
  for (const [instant, attendu] of cas) assert.equal(demainCivil("Africa/Douala", D(instant)), attendu, instant);
  // L'ancien calcul (UTC + 24 h) se trompait autour de minuit à Douala.
  assert.equal(ancienDemain(D("2026-12-08T23:30:00Z")), "2026-12-09");
  assert.equal(ancienDemain(D("2026-12-31T23:30:00Z")), "2027-01-01");
});

test("F2b D9 : fuseau de la marque active ; absent ou invalide → Africa/Douala", () => {
  const instant = D("2026-12-08T23:30:00Z"); // 00:30 le 9 à Douala et à Paris (hiver), 18:30 le 8 à New York
  assert.equal(demainCivil("Europe/Paris", instant), "2026-12-10");
  assert.equal(demainCivil("America/New_York", instant), "2026-12-09");
  assert.equal(demainCivil("UTC", instant), "2026-12-09");
  assert.equal(demainCivil("Pacific/Kiritimati", D("2026-12-08T10:30:00Z")), "2026-12-10"); // UTC+14 : déjà le 9
  assert.equal(demainCivil("Pacific/Pago_Pago", D("2026-12-09T10:30:00Z")), "2026-12-09"); // UTC−11 : encore le 8
  for (const invalide of [undefined, null, "", "Mars/Base", "EST", "../Europe/Paris", "Africa/Douala\n", 42, {}]) {
    assert.equal(fuseauMarque(invalide), "Africa/Douala", JSON.stringify(invalide));
    assert.equal(demainCivil(invalide, instant), "2026-12-10", `repli Africa/Douala pour ${JSON.stringify(invalide)}`);
  }
  assert.equal(fuseauValide("America/Argentina/Buenos_Aires"), true);
});

test("F2b D9 : changements d'heure saisonniers (Europe/Paris, America/New_York, Australia/Lord_Howe)", () => {
  const cas = [
    // Europe/Paris, passage à l'heure d'été le 29/03/2026 (02:00 → 03:00)
    ["Europe/Paris", "2026-03-28T22:59:00Z", "2026-03-29"], // 23:59 le 28
    ["Europe/Paris", "2026-03-28T23:30:00Z", "2026-03-30"], // 00:30 le 29
    ["Europe/Paris", "2026-03-29T00:59:00Z", "2026-03-30"], // 01:59, juste avant le saut
    ["Europe/Paris", "2026-03-29T01:00:00Z", "2026-03-30"], // 03:00, juste après
    ["Europe/Paris", "2026-03-29T21:59:00Z", "2026-03-30"], // 23:59 le 29 (journée de 23 h)
    ["Europe/Paris", "2026-03-29T22:00:00Z", "2026-03-31"], // 00:00 le 30
    // Europe/Paris, retour à l'heure d'hiver le 25/10/2026 (03:00 → 02:00)
    ["Europe/Paris", "2026-10-24T22:30:00Z", "2026-10-26"], // 00:30 le 25
    ["Europe/Paris", "2026-10-25T00:30:00Z", "2026-10-26"], // 02:30 (1re fois)
    ["Europe/Paris", "2026-10-25T01:30:00Z", "2026-10-26"], // 02:30 (2e fois)
    ["Europe/Paris", "2026-10-25T22:59:00Z", "2026-10-26"], // 23:59 le 25 (journée de 25 h)
    ["Europe/Paris", "2026-10-25T23:00:00Z", "2026-10-27"], // 00:00 le 26
    // America/New_York, heure d'été le 08/03/2026, heure d'hiver le 01/11/2026
    ["America/New_York", "2026-03-08T04:59:00Z", "2026-03-08"], // 23:59 le 7
    ["America/New_York", "2026-03-09T03:59:00Z", "2026-03-09"], // 23:59 le 8 (EDT)
    ["America/New_York", "2026-03-09T04:00:00Z", "2026-03-10"], // 00:00 le 9
    ["America/New_York", "2026-11-02T04:59:00Z", "2026-11-02"], // 23:59 le 1er (EST)
    ["America/New_York", "2026-11-02T05:00:00Z", "2026-11-03"],
    // Décalage d'une demi-heure (Lord Howe : UTC+10:30 / +11)
    ["Australia/Lord_Howe", "2026-10-03T13:29:00Z", "2026-10-04"], // 23:59 le 3
    ["Australia/Lord_Howe", "2026-10-03T13:30:00Z", "2026-10-05"], // 00:00 le 4
  ];
  for (const [fuseau, instant, attendu] of cas) assert.equal(demainCivil(fuseau, D(instant)), attendu, `${fuseau} ${instant}`);
  // L'ancien calcul se trompait la nuit du retour à l'heure d'hiver à Paris.
  assert.equal(ancienDemain(D("2026-10-24T22:30:00Z")), "2026-10-25");
});

test("F2b D9 : résultat indépendant du fuseau de l'ordinateur (TZ du processus)", () => {
  const programme = `const f = (${demainCivilSource()}); process.stdout.write(JSON.stringify([f("Africa/Douala", new Date("2026-12-08T23:30:00Z")), f("Europe/Paris", new Date("2026-10-24T22:30:00Z")), f(undefined, new Date("2026-12-31T23:30:00Z"))]));`;
  const resultats = ["UTC", "America/Los_Angeles", "Asia/Tokyo", "Pacific/Kiritimati", "Africa/Douala"].map((tz) => {
    const r = spawnSync(process.execPath, ["-e", programme], { env: { ...process.env, TZ: tz, NODE_OPTIONS: "" }, encoding: "utf8" });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout;
  });
  for (const r of resultats) assert.equal(r, JSON.stringify(["2026-12-10", "2026-10-26", "2027-01-02"]));
});
function demainCivilSource() {
  // Fonction autonome : les trois fonctions dont elle dépend, dans une seule expression.
  return `(() => { ${blocPur()}; return demainCivil; })()`;
}

test("F2b D9 : date par défaut du formulaire actualisée à chaque ouverture, sans écraser une date choisie", () => {
  const champ = { value: "" };
  let demain = "2026-12-09";
  const ctx = { $: (sel) => (sel === "#cal-date" ? champ : null), demainMarque: () => demain };
  const bloc = SOURCE.match(/^let dateParDefaut = "";\n(function majDateParDefaut\(\) \{\n[\s\S]*?\n\})$/m);
  assert.ok(bloc, "majDateParDefaut introuvable");
  const maj = vm.runInNewContext(`let dateParDefaut = "";\n${bloc[1]}\nmajDateParDefaut`, ctx);
  maj(); // démarrage
  assert.equal(champ.value, "2026-12-09");
  demain = "2026-12-10"; // l'onglet est resté ouvert après minuit, ou la marque a changé
  maj(); // ouverture du calendrier
  assert.equal(champ.value, "2026-12-10", "date par défaut actualisée");
  champ.value = "2027-01-15"; // choisie par l'utilisateur
  demain = "2026-12-11";
  maj();
  assert.equal(champ.value, "2027-01-15", "une date choisie n'est jamais remplacée");
  champ.value = ""; // champ vidé
  maj();
  assert.equal(champ.value, "2026-12-11");
});

test("F2b D9 : fuseau du profil validé côté serveur (identifiant IANA ou vide)", () => {
  for (const ok of ["Africa/Douala", "Europe/Paris", "America/Argentina/Buenos_Aires", "UTC", ""]) {
    assert.deepEqual(entrees.profil({ fuseau: ok }), { fuseau: ok }, ok);
  }
  for (const ko of ["Mars/Base", "EST", "Europe/Paris\n", "../etc/passwd", "Africa/Douala; x", "a".repeat(101), 42, null]) {
    assert.throws(() => entrees.profil({ fuseau: ko }), (e) => e.status === 400, JSON.stringify(ko));
  }
});

// ---------------------------------------------------------------------------
// Serveur réel : enregistrement du texte et V-08
// ---------------------------------------------------------------------------
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "jurgenita-f2b-"));
let proc, url, cookie;
before(async () => {
  const secrets = path.join(tmp, "secrets");
  proc = lancerServeur(process.execPath, ["server.js"], {
    cwd: root,
    env: {
      ...process.env, PORT: "0", JURGENITA_DEMO: "1", JURGENITA_NO_SCHEDULER: "1",
      JURGENITA_RUNTIME_DIR: path.join(tmp, "runtime"), JURGENITA_SECRETS_DIR: secrets, JURGENITA_SECRETS_BACKUP_DIR: path.join(tmp, "sd"),
      META_ACCESS_TOKEN: "", META_IG_USER_ID: "", META_PAGE_ID: "", JURGENITA_ENV_MARQUE: "", TELEGRAM_BOT_TOKEN: "",
      GOOGLE_CLIENT_ID: "", GOOGLE_CLIENT_SECRET: "", GOOGLE_BUSINESS_LOCATION: "", TIKTOK_ACCESS_TOKEN: "", LINKEDIN_ACCESS_TOKEN: "", ANTHROPIC_API_KEY: "",
    },
  });
  let sortie = "";
  url = await new Promise((resolve, reject) => {
    proc.stdout.on("data", (c) => { sortie += c; const m = String(sortie).match(/http:\/\/[\d.]+:(\d+)/); if (m) resolve(`http://127.0.0.1:${m[1]}`); });
    proc.stderr.on("data", (c) => { sortie += c; });
    proc.on("exit", (code) => reject(new Error(`arrêt (code ${code}) : ${sortie}`)));
  });
  cookie = await ouvrirSession(url, secrets);
});
after(async () => {
  if (proc) await new Promise((r) => { if (proc.exitCode !== null) return r(); proc.on("exit", r); proc.kill(); });
  fs.rmSync(tmp, { recursive: true, force: true });
});
async function call(chemin, corps, { marque = "kora", method = corps === undefined ? "GET" : "POST" } = {}) {
  const res = await fetch(`${url}${chemin}`, { method, headers: { "x-jurgenita": "1", "x-marque": marque, cookie, ...(corps === undefined ? {} : { "content-type": "application/json" }) }, body: corps === undefined ? undefined : JSON.stringify(corps) });
  const texte = await res.text();
  let body = null;
  try { body = JSON.parse(texte); } catch { /* texte brut */ }
  return { status: res.status, body, texte };
}

test("F2b D3 (serveur) : le texte final est enregistré à l'identique ; idée, sans approbation (V-08)", async () => {
  const post = { plateforme: "Instagram", format: "Reel", accroche: "Ça déchire ! 🍲", legende: "Prix : 2 500 FCFA — « spécial » & <offert>\nRéservez au 6 99 00 00 00.", hashtags: ["#Ndolé", "#ÉtéÀDouala"] };
  const corps = { date: demainCivil("Africa/Douala", new Date()), plateforme: post.plateforme, format: post.format, sujet: sujetCalendrier(post), legende: texteCalendrier(post) };
  const r = await call("/api/calendar", corps);
  assert.equal(r.status, 200, r.texte);
  assert.equal(r.body.statut, "idée");
  assert.equal(r.body.approbation, undefined, "aucune approbation à la création");
  const enregistre = (await call("/api/data/calendar")).body.find((x) => x.id === r.body.id);
  assert.equal(enregistre.legende, "Ça déchire ! 🍲\n\nPrix : 2 500 FCFA — « spécial » & <offert>\nRéservez au 6 99 00 00 00.\n\n#Ndolé #ÉtéÀDouala");
  assert.equal(enregistre.sujet, "Ça déchire ! 🍲");
  assert.equal(enregistre.date, corps.date);
  assert.equal("hashtags" in enregistre, false, "aucun champ hashtags séparé");
  // Champ séparé refusé par le serveur (schéma strict) : rien n'est créé.
  const avant = (await call("/api/data/calendar")).body.length;
  assert.equal((await call("/api/calendar", { ...corps, hashtags: ["#x"] })).status, 400);
  assert.equal((await call("/api/data/calendar")).body.length, avant);
});

test("F2b V-08 : le texte complet est couvert par l'empreinte ; modifié après approbation → approbation retirée", async () => {
  const post = { plateforme: "Facebook", format: "Post", accroche: "Accroche", legende: "Légende", hashtags: ["#Un"] };
  const { body } = await call("/api/calendar", { date: "2026-12-20", plateforme: post.plateforme, format: post.format, sujet: sujetCalendrier(post), legende: texteCalendrier(post) });
  const approuve = await call("/api/calendar/update", { id: body.id, statut: "approuvé" }); // « Approuver moi-même »
  assert.equal(approuve.status, 200, approuve.texte);
  assert.equal(approuve.body.approbation.par, "agence");
  assert.equal(approuve.body.approbation.empreinte, empreinte(approuve.body), "empreinte du texte complet");
  // Seul le dernier hashtag change : l'empreinte change aussi.
  assert.notEqual(empreinte({ ...approuve.body, legende: approuve.body.legende.replace("#Un", "#Deux") }), approuve.body.approbation.empreinte);
  const r = await call("/api/calendar/update", { id: body.id, legende: approuve.body.legende.replace("#Un", "#Deux") });
  assert.equal(r.status, 200, r.texte);
  assert.equal(r.body.approbation, null, "approbation devenue invalide retirée");
  assert.equal(r.body.statut, "brouillon");
  assert.equal((await call("/api/calendar/publish", { id: body.id })).status, 400, "un contenu non approuvé ne part pas");
});

test("F2b D9 (serveur) : fuseau de la marque enregistré dans son profil, invalide refusé sans rien modifier", async () => {
  const profilAvant = (await call("/api/data/profile")).body;
  assert.equal((await call("/api/profile", { fuseau: "Mars/Base" }, { method: "PUT" })).status, 400);
  assert.deepEqual((await call("/api/data/profile")).body, profilAvant, "profil inchangé");
  const ok = await call("/api/profile", { fuseau: "Europe/Paris" }, { method: "PUT" });
  assert.equal(ok.status, 200, ok.texte);
  assert.equal(ok.body.fuseau, "Europe/Paris");
  // Isolation : l'autre marque n'est pas touchée.
  assert.notEqual((await call("/api/data/profile", undefined, { marque: "resto-afrik" })).body.fuseau, "Mars/Base");
  assert.equal((await call("/api/profile", { fuseau: "" }, { method: "PUT" })).body.fuseau, "", "vide : fuseau par défaut");
  assert.equal(fuseauMarque(""), "Africa/Douala");
});
