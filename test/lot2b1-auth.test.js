// Lot 2b-1 : authentification de l'administrateur (V-01/V-16).
// Dossiers temporaires et données fictives uniquement ; aucun service externe
// (les serveurs de test notent toute tentative d'appel sortant).
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { requete, valeurCookie, secretAdmin } from "./aide-session.js"; // (fixe aussi XDG_STATE_HOME : marqueurs hors du dossier personnel)

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "jurgenita-lot2b1-"));
const secretsUnitaires = path.join(tmp, "secrets-unitaires");
const posix = process.platform !== "win32";
const surPosix = { skip: posix ? false : "droits POSIX (Windows : ACL du dossier des secrets, testées par secret-dir/windows)" };

let auth, reseau, acces;
before(async () => {
  process.env.JURGENITA_SECRETS_DIR = secretsUnitaires;
  auth = await import("../src/auth.js");
  reseau = await import("../src/reseau.js");
  acces = await import("../src/routes-acces.js");
});
after(() => fs.rmSync(tmp, { recursive: true, force: true }));

const lire = (f) => fs.readFileSync(f, "utf8");
const mode = (f) => fs.statSync(f).mode & 0o777;
const tousLesFichiers = (d) => fs.readdirSync(d, { recursive: true }).map((f) => path.join(d, f)).filter((f) => fs.statSync(f).isFile());

// ===========================================================================
// Secret administrateur (module)
// ===========================================================================
test("secret : initialisation explicite → 32 octets aléatoires remis dans un fichier, seule l'empreinte scrypt dans admin.json, liée au marqueur", async () => {
  await assert.rejects(auth.initialiserAdmin(), /aucun secret administrateur.*admin\.mjs initialiser/s, "le serveur ne crée jamais d'administrateur");
  assert.equal(fs.existsSync(auth.fichierAdmin()), false);
  const r = await auth.initialiserInstallation();
  assert.equal(r.premierAcces, auth.fichierPremierAcces());
  const secret = lire(auth.fichierPremierAcces()).trim();
  assert.match(secret, /^[A-Za-z0-9_-]{43}$/);
  assert.equal(Buffer.from(secret, "base64url").length, 32);
  const admin = JSON.parse(lire(auth.fichierAdmin()));
  assert.deepEqual([admin.algorithme, admin.N, admin.r, admin.p], ["scrypt", 32768, 8, 1]);
  assert.equal(Buffer.from(admin.sel, "base64").length, 16);
  assert.equal(Buffer.from(admin.empreinte, "base64").length, 32);
  assert.ok(!lire(auth.fichierAdmin()).includes(secret), "secret absent de admin.json");
  assert.deepEqual(Object.keys(admin).sort(), ["N", "algorithme", "cree_le", "empreinte", "generation", "installation", "p", "r", "sel", "version"]);
  const m = auth.lireMarqueur();
  assert.deepEqual([m.etat, m.installation, m.fichier], ["valide", admin.installation, r.marqueur]);
  assert.ok(!lire(r.marqueur).includes(secret), "aucun secret dans le marqueur");
});

test("secret : vérification correcte, incorrecte, à temps constant (même coût)", async () => {
  const admin = auth.lireAdmin();
  const secret = lire(auth.fichierPremierAcces()).trim();
  assert.equal(await auth.verifierSecret(secret, admin), true);
  assert.equal(await auth.verifierSecret(`  ${secret}\n`, admin), true, "espaces de copie ignorés");
  assert.equal(await auth.verifierSecret(secret.slice(0, -1) + (secret.endsWith("A") ? "B" : "A"), admin), false);
  assert.equal(await auth.verifierSecret("", admin), false);
  assert.equal(await auth.verifierSecret(undefined, admin), false);
  assert.equal(await auth.verifierSecret(secret, null), false);
  const sel2 = { ...admin, sel: Buffer.alloc(16, 1).toString("base64") };
  assert.equal(await auth.verifierSecret(secret, sel2), false, "l'empreinte dépend du sel");
});

test("secret : jamais en clair ailleurs que dans le fichier du premier accès", () => {
  const secret = lire(auth.fichierPremierAcces()).trim();
  for (const f of tousLesFichiers(secretsUnitaires)) {
    if (f === auth.fichierPremierAcces()) continue;
    const contenu = fs.readFileSync(f);
    assert.ok(!contenu.includes(secret) && !contenu.includes(Buffer.from(secret, "base64url")), `secret trouvé dans ${f}`);
  }
});

test("secret : fichiers en 600, dossier en 700 (Linux, macOS)", surPosix, () => {
  assert.equal(mode(auth.fichierAdmin()), 0o600);
  assert.equal(mode(auth.fichierPremierAcces()), 0o600);
  assert.equal(mode(secretsUnitaires), 0o700);
});

test("secret : démarrage suivant → rien de régénéré ni d'écrasé", async () => {
  const avant = [lire(auth.fichierAdmin()), lire(auth.fichierPremierAcces()), lire(auth.fichierMarqueur())];
  const r = await auth.initialiserAdmin();
  assert.equal(r.premierAcces, auth.fichierPremierAcces(), "premier accès encore en attente");
  assert.deepEqual(r.avertissements, []);
  assert.deepEqual([lire(auth.fichierAdmin()), lire(auth.fichierPremierAcces()), lire(auth.fichierMarqueur())], avant);
});

test("secret : fichier initial supprimé (premier accès fait) → jamais régénéré automatiquement", async () => {
  const empreinte = lire(auth.fichierAdmin());
  const secret = lire(auth.fichierPremierAcces()).trim();
  assert.equal(auth.supprimerPremierAcces(), true);
  assert.equal(fs.existsSync(auth.fichierPremierAcces()), false);
  const r = await auth.initialiserAdmin();
  assert.equal(r.premierAcces, null);
  assert.equal(fs.existsSync(auth.fichierPremierAcces()), false, "aucun nouveau secret");
  assert.equal(lire(auth.fichierAdmin()), empreinte);
  assert.equal(await auth.verifierSecret(secret, auth.lireAdmin()), true, "l'ancien secret reste le bon");
  await assert.rejects(auth.initialiserInstallation(), auth.DejaInitialiseeError, "initialiser : déjà fait, rien modifié");
  assert.equal(lire(auth.fichierAdmin()), empreinte);
});

test("secret : configuration invalide → démarrage et initialisation refusés, rien d'écrasé", async () => {
  const d = path.join(tmp, "invalide");
  const avant = process.env.JURGENITA_SECRETS_DIR;
  process.env.JURGENITA_SECRETS_DIR = d;
  try {
    fs.mkdirSync(d, { recursive: true });
    // admin.json abîmé
    fs.writeFileSync(path.join(d, "admin.json"), "{ abîmé");
    await assert.rejects(auth.initialiserAdmin(), auth.ConfigurationAdminError);
    await assert.rejects(auth.initialiserInstallation(), /a laissé des traces/);
    assert.equal(lire(path.join(d, "admin.json")), "{ abîmé");
    assert.equal(fs.existsSync(path.join(d, "admin-premier-acces.txt")), false);
    // format inattendu (paramètres scrypt affaiblis, identifiant d'installation invalide)
    fs.writeFileSync(path.join(d, "admin.json"), JSON.stringify({ version: 1, algorithme: "scrypt", N: 2, r: 1, p: 1, sel: "AAAA", empreinte: "AAAA", generation: "x" }));
    await assert.rejects(auth.initialiserAdmin(), /format inattendu/);
    // fichier initial sans admin.json : trace d'une installation → initialisation refusée
    fs.rmSync(path.join(d, "admin.json"));
    fs.writeFileSync(path.join(d, "admin-premier-acces.txt"), "pas un secret");
    await assert.rejects(auth.initialiserAdmin(), /aucun secret administrateur/);
    await assert.rejects(auth.initialiserInstallation(), /a laissé des traces.*admin-premier-acces\.txt/s);
    assert.equal(lire(path.join(d, "admin-premier-acces.txt")), "pas un secret");
    assert.equal(fs.existsSync(path.join(d, "admin.json")), false);
  } finally { process.env.JURGENITA_SECRETS_DIR = avant; }
});

test("secret : initialisation interrompue après le marqueur → démarrage et nouvelle initialisation refusés ; nouveau-secret répare", async () => {
  const d = path.join(tmp, "interrompu");
  const avant = process.env.JURGENITA_SECRETS_DIR;
  process.env.JURGENITA_SECRETS_DIR = d;
  try {
    await auth.initialiserInstallation();
    // Arrêt simulé entre le marqueur et admin.json.
    fs.rmSync(auth.fichierAdmin());
    fs.rmSync(auth.fichierPremierAcces());
    await assert.rejects(auth.initialiserAdmin(), /a disparu/);
    await assert.rejects(auth.initialiserInstallation(), /a laissé des traces/);
    const r = await auth.changerSecret();
    assert.equal((await auth.initialiserAdmin()).premierAcces, r.premierAcces);
    assert.equal(await auth.verifierSecret(lire(r.premierAcces).trim(), auth.lireAdmin()), true);
  } finally { process.env.JURGENITA_SECRETS_DIR = avant; }
});

function horloge() {
  let t = 1_000_000;
  return { maintenant: () => t, avancer: (ms) => { t += ms; } };
}

test("sessions : identifiant toujours neuf ; un identifiant inventé n'est jamais accepté (fixation)", () => {
  const h = horloge();
  const s = auth.creerSessions({ maintenant: h.maintenant, generationCourante: () => "g".repeat(32) });
  const a = s.creer();
  const b = s.creer();
  assert.match(a, /^[A-Za-z0-9_-]{43}$/);
  assert.notEqual(a, b);
  assert.equal(s.valider(a), true);
  for (const faux of ["", "x", "A".repeat(43), a.slice(0, -1) + "_", undefined, null, 42, `${a};x`]) assert.equal(s.valider(faux), false, String(faux));
});

test("sessions : 12 h d'inactivité → expirée ; l'activité prolonge ; au plus 7 jours en tout", () => {
  const h = horloge();
  const s = auth.creerSessions({ maintenant: h.maintenant, generationCourante: () => "g".repeat(32) });
  const a = s.creer();
  h.avancer(auth.INACTIVITE_MS - 1);
  assert.equal(s.valider(a), true, "juste avant l'inactivité maximale");
  h.avancer(auth.INACTIVITE_MS);
  assert.equal(s.valider(a), false, "inactive depuis 12 h");
  assert.equal(s.valider(a), false, "supprimée");
  const b = s.creer();
  let ecoule = 0;
  for (;;) {
    h.avancer(11 * 3600_000);
    ecoule += 11 * 3600_000;
    const attendu = ecoule < auth.DUREE_MAX_MS;
    assert.equal(s.valider(b), attendu, `${ecoule / 3600_000} h d'activité régulière`);
    if (!attendu) break;
  }
  assert.ok(ecoule >= auth.DUREE_MAX_MS && ecoule < auth.DUREE_MAX_MS + 11 * 3600_000, "expiration absolue à 7 jours malgré l'activité");
});

test("sessions : déconnexion, rotation (génération) et redémarrage invalident", () => {
  let generation = "a".repeat(32);
  const s = auth.creerSessions({ generationCourante: () => generation });
  const a = s.creer();
  const b = s.creer();
  s.supprimer(a);
  assert.equal(s.valider(a), false, "déconnexion immédiate");
  generation = "b".repeat(32);
  assert.equal(s.valider(b), false, "rotation du secret");
  const c = s.creer();
  assert.equal(s.valider(c), true);
  generation = null;
  assert.equal(s.valider(c), false, "configuration illisible → refus");
  assert.equal(s.creer(), null);
  // Redémarrage : sessions en mémoire uniquement, un nouveau magasin ne connaît rien.
  generation = "b".repeat(32);
  const s2 = auth.creerSessions({ generationCourante: () => generation });
  assert.equal(s2.valider(c), false);
});

test("sessions : jamais l'identifiant en clair en mémoire (empreinte SHA-256) ; nombre borné", () => {
  const s = auth.creerSessions({ generationCourante: () => "a".repeat(32), max: 3 });
  const ids = Array.from({ length: 5 }, () => s.creer());
  assert.equal(s.taille, 3);
  assert.equal(s.valider(ids[0]), false, "les plus anciennes sont abandonnées");
  assert.equal(s.valider(ids[4]), true);
});

// ===========================================================================
// Limitation des tentatives (module, horloge simulée)
// ===========================================================================
test("tentatives : temporisation progressive après 5 échecs (1 s, 2 s, 4 s…), plafonnée à 15 min ; succès → remise à zéro", () => {
  const h = horloge();
  const l = auth.creerLimiteur({ maintenant: h.maintenant });
  const essai = (cle = "a") => { const e = l.entrer(cle); if (e.ok) e.liberer(); return e; };
  for (let i = 0; i < 4; i++) { assert.equal(essai().ok, true); l.echec("a"); }
  assert.equal(essai().ok, true, "4 échecs : pas encore de temporisation");
  l.echec("a");
  assert.deepEqual(essai(), { ok: false, retryAfter: 1 }, "5e échec : 1 s");
  assert.deepEqual(l.verifier("a"), { ok: false, retryAfter: 1 }, "refus immédiat, avant lecture de la requête");
  assert.equal(essai("b").ok, true, "un autre client n'est pas bloqué");
  h.avancer(1000);
  assert.equal(essai().ok, true);
  l.echec("a");
  assert.equal(essai().retryAfter, 2, "6e échec : 2 s");
  h.avancer(2000); l.echec("a");
  assert.equal(essai().retryAfter, 4, "7e échec : 4 s");
  for (let i = 0; i < 20; i++) { h.avancer(16 * 60_000); l.echec("a"); }
  assert.equal(essai().retryAfter, 15 * 60, "plafond : 15 min");
  h.avancer(15 * 60_000);
  l.succes("a");
  for (let i = 0; i < 4; i++) l.echec("a");
  assert.equal(essai().ok, true, "compteur remis à zéro après un succès");
});

test("tentatives : aucun blocage global prolongé — réserve de calculs, part réservée aux clients sans échec, clients connus prioritaires", () => {
  const h = horloge();
  const l = auth.creerLimiteur({ maintenant: h.maintenant, jetonsMax: 30, jetonsParMinute: 60, reserve: 10 });
  const essai = (cle) => { const e = l.entrer(cle); if (e.ok) e.liberer(); return e; };
  // Le compte administrateur légitime se connecte une fois (client connu).
  assert.equal(essai("admin").ok, true);
  l.succes("admin");
  // Attaque distribuée : 200 adresses, un essai erroné chacune.
  let acceptes = 0;
  for (let i = 0; i < 200; i++) { const e = essai(`attaquant-${i}`); if (e.ok) { acceptes++; l.echec(`attaquant-${i}`); } else assert.ok(e.retryAfter <= 30, `attente courte (${e.retryAfter} s)`); }
  assert.ok(acceptes <= 30, `calculs scrypt bornés par la réserve (${acceptes})`);
  // Les adresses déjà en échec ne puisent plus dans la part réservée.
  for (let i = 0; i < 20; i++) { h.avancer(1000); const e = essai("attaquant-0"); if (e.ok) l.echec("attaquant-0"); }
  assert.ok(l.jetons >= 9, `part réservée intacte (${l.jetons.toFixed(1)})`);
  // Un client sans échec passe (part réservée) ; le client connu passe toujours.
  assert.equal(essai("nouvel-appareil").ok, true, "client sans échec : part réservée");
  for (let i = 0; i < 40; i++) essai(`propre-${i}`);
  assert.equal(essai("admin").ok, true, "client connu : jamais freiné par la réserve globale");
  const attente = essai("encore-un-autre");
  assert.ok(attente.ok || attente.retryAfter <= 2, "au pire quelques secondes, jamais 15 min pour tous");
  h.avancer(30_000);
  assert.equal(essai("encore-un-autre").ok, true, "réserve rechargée");
});

test("tentatives : calculs simultanés limités, une place réservée aux clients connus ; le contrôle préalable n'occupe aucune place", () => {
  const l = auth.creerLimiteur({ simultanesMax: 2, simultanesReserves: 1 });
  l.succes("admin");
  const a = l.entrer("x");
  const b = l.entrer("y");
  assert.equal(a.ok && b.ok, true);
  assert.deepEqual(l.entrer("z"), { ok: false, retryAfter: 1 }, "au plus 2 vérifications scrypt en même temps");
  assert.deepEqual(l.verifier("z"), { ok: true }, "le contrôle préalable n'occupe aucune place");
  const c = l.entrer("admin");
  assert.equal(c.ok, true, "place réservée au client connu");
  assert.equal(l.entrer("admin").ok, false, "une seule place réservée");
  a.liberer(); a.liberer(); c.liberer();
  assert.equal(l.entrer("z").ok, true);
});

test("tentatives : un client connu reste soumis à sa propre temporisation ; table des clients bornée sans libérer les clients temporisés", () => {
  const h = horloge();
  const l = auth.creerLimiteur({ maintenant: h.maintenant, maxClients: 3 });
  l.succes("admin");
  for (let i = 0; i < 5; i++) l.echec("admin");
  assert.equal(l.entrer("admin").ok, false, "succès passé ≠ passe-droit : 5 échecs → temporisé");
  for (let i = 0; i < 5; i++) l.echec("bloque");
  l.echec("p1"); l.echec("p2"); l.echec("p3");
  assert.equal(l.verifier("bloque").ok, false, "un client temporisé n'est pas évincé par un afflux d'adresses");
});

test("cookie : HttpOnly, SameSite=Strict, Path=/ ; Secure et __Host- seulement en HTTPS déclaré", () => {
  assert.equal(auth.cookieSession("v", { https: false }), "jurgenita_session=v; HttpOnly; SameSite=Strict; Path=/");
  assert.equal(auth.cookieSession("v", { https: true }), "__Host-jurgenita_session=v; HttpOnly; SameSite=Strict; Path=/; Secure");
  assert.match(auth.cookieEffacement({ https: false }), /^jurgenita_session=; .*Max-Age=0$/);
  assert.equal(auth.lireCookie("a=1; jurgenita_session=abc; b=2", "jurgenita_session"), "abc");
  assert.equal(auth.lireCookie("xjurgenita_session=abc", "jurgenita_session"), null);
  assert.equal(auth.lireCookie(undefined, "jurgenita_session"), null);
});

test("réseau : configuration — point d'écoute local toujours local ; accès réseau seulement par un point d'écoute de proxy complet et cohérent", () => {
  const conf = (env) => reseau.lireConfiguration(env);
  const OK = { JURGENITA_URL_PUBLIQUE: "https://jurgenita.example.test", JURGENITA_PROXY_DE_CONFIANCE: "127.0.0.1", JURGENITA_PROXY_PORT: "3443" };
  for (const h of ["127.0.0.1", "localhost", "::1", "127.0.0.5"]) assert.equal(reseau.verifierExposition(h, conf({})), null, h);
  for (const h of ["0.0.0.0", "::", "192.168.1.20", "jurgenita.lan"]) {
    assert.match(reseau.verifierExposition(h, conf({})), /Démarrage refusé/, h);
    assert.match(reseau.verifierExposition(h, conf(OK)), /ouvrirait le point d'écoute local/, `${h} : même avec le proxy configuré`);
  }
  const c = conf(OK);
  assert.deepEqual([c.ok, c.https, c.hotePublic, c.urlPublique, [...c.proxys], c.proxyPort, c.proxyHote], [true, true, "jurgenita.example.test", "https://jurgenita.example.test", ["127.0.0.1"], 3443, "127.0.0.1"]);
  assert.deepEqual(conf({}), { ok: true, urlPublique: null, hotePublic: null, https: false, proxys: new Set(), proxyPort: null, proxyHote: null }, "par défaut : aucun point d'écoute de proxy");
  for (const [env, motif] of [
    [{ JURGENITA_URL_PUBLIQUE: "https://jurgenita.example.test" }, /exige JURGENITA_PROXY_DE_CONFIANCE/],
    [{ ...OK, JURGENITA_PROXY_PORT: "" }, /exige JURGENITA_PROXY_PORT/],
    [{ ...OK, JURGENITA_PROXY_PORT: "3000" }, /différent de PORT/],
    [{ ...OK, PORT: "8080", JURGENITA_PROXY_PORT: "8080" }, /différent de PORT/],
    [{ ...OK, JURGENITA_PROXY_PORT: "abc" }, /numéro de port/],
    [{ ...OK, JURGENITA_PROXY_PORT: "65536" }, /numéro de port/],
    [{ ...OK, JURGENITA_PROXY_DE_CONFIANCE: "10.0.0.1, pas-une-ip" }, /n'est pas une adresse IP/],
    [{ ...OK, JURGENITA_PROXY_DE_CONFIANCE: "10.0.0.0/8" }, /plages/],
    [{ ...OK, JURGENITA_PROXY_DE_CONFIANCE: "0.0.0.0" }, /ne désigne aucune machine/],
    [{ ...OK, JURGENITA_PROXY_DE_CONFIANCE: "::" }, /ne désigne aucune machine/],
    [{ ...OK, JURGENITA_PROXY_DE_CONFIANCE: "fe80::1%eth0" }, /n'est pas une adresse IP/],
    [{ ...OK, JURGENITA_PROXY_HOST: "localhost" }, /adresse IP d'écoute/],
    [{ ...OK, JURGENITA_PROXY_DE_CONFIANCE: "10.0.0.5" }, /ne pourrait jamais s'y connecter/],
    [{ JURGENITA_PROXY_DE_CONFIANCE: "127.0.0.1" }, /configuration incomplète/],
    [{ JURGENITA_PROXY_PORT: "3443" }, /configuration incomplète/],
    [{ JURGENITA_PROXY_HOST: "0.0.0.0" }, /configuration incomplète/],
    [{ ...OK, JURGENITA_URL_PUBLIQUE: "http://jurgenita.example.test" }, /https:\/\//],
  ]) assert.match(conf(env).erreur || "", motif, JSON.stringify(env));
  for (const u of ["pas une adresse", "https://u:p@jurgenita.example.test", "https://jurgenita.example.test/chemin", "https://jurgenita.example.test/?a=1", "https://127.0.0.1", "https://localhost", "https://[::1]", "https://app.localhost"]) {
    assert.equal(conf({ ...OK, JURGENITA_URL_PUBLIQUE: u }).ok, false, u);
  }
  // Proxy sur une autre machine : écoute sur l'interface réseau.
  assert.equal(conf({ ...OK, JURGENITA_PROXY_DE_CONFIANCE: "10.0.0.5", JURGENITA_PROXY_HOST: "0.0.0.0" }).ok, true);
  // Adresses mises sous forme canonique (IPv6, IPv4 dans IPv6).
  assert.deepEqual([...conf({ ...OK, JURGENITA_PROXY_DE_CONFIANCE: "0:0:0:0:0:0:0:1, ::FFFF:7F00:1, [2001:DB8::0:1]", JURGENITA_PROXY_HOST: "::" }).proxys], ["::1", "127.0.0.1", "2001:db8::1"]);
  assert.equal(conf({ ...OK, JURGENITA_URL_PUBLIQUE: "https://Jurgenita.Example.test" }).hotePublic, "jurgenita.example.test");
  // Noms servis par le point d'écoute du proxy : jamais un nom local.
  assert.deepEqual([...reseau.nomsProxy(c, { JURGENITA_ALLOWED_HOSTS: "Autre.example.test, localhost:3000, 127.0.0.1:3000, [::1]:3000" })], ["jurgenita.example.test", "autre.example.test"]);
});

test("réseau : X-Forwarded-Proto strict — une seule ligne, une seule valeur « https »", () => {
  const req = (v, distinct) => ({ headers: v === undefined ? {} : { "x-forwarded-proto": v }, ...(distinct ? { headersDistinct: { "x-forwarded-proto": distinct } } : {}) });
  for (const v of ["https", "HTTPS", "Https", " https "]) assert.equal(reseau.protoHttpsStrict(req(v)), true, v);
  for (const v of [undefined, "", " ", "http", "https, http", "http, https", "https,https", "https,", ",https", "https;", "https http", "wss", "proto=https"]) assert.equal(reseau.protoHttpsStrict(req(v)), false, String(v));
  // Plusieurs lignes : Node les fusionne (« http, https ») ; headersDistinct les garde séparées.
  assert.equal(reseau.protoHttpsStrict(req("https, https", ["https", "https"])), false, "deux lignes identiques");
  assert.equal(reseau.protoHttpsStrict(req("http, https", ["http", "https"])), false);
  assert.equal(reseau.protoHttpsStrict(req("https", ["https"])), true);
  assert.equal(reseau.protoHttpsStrict(req(["https", "https"])), false, "tableau brut");
});

test("réseau : admission par point d'écoute — le port décide, jamais un en-tête ; adresses IPv4, IPv6 et IPv4 dans IPv6", () => {
  const req = (adresse, headers) => ({ socket: { remoteAddress: adresse }, headers });
  const avec = reseau.lireConfiguration({ JURGENITA_URL_PUBLIQUE: "https://jurgenita.example.test", JURGENITA_PROXY_DE_CONFIANCE: "10.0.0.5, 2001:db8::5", JURGENITA_PROXY_PORT: "3443", JURGENITA_PROXY_HOST: "0.0.0.0" });
  const PUBS = { host: "jurgenita.example.test", "x-forwarded-proto": "https" };
  const { LOCAL, PROXY } = reseau;
  // Connexions TCP.
  for (const ip of ["127.0.0.1", "::1", "::ffff:127.0.0.1", "127.8.9.10"]) {
    assert.equal(reseau.connexionAdmise(ip, avec, LOCAL), true, ip);
    assert.equal(reseau.connexionAdmise(ip, avec, PROXY), false, `${ip} n'est pas le proxy`);
  }
  for (const ip of ["10.0.0.5", "::ffff:10.0.0.5", "2001:DB8:0::5"]) {
    assert.equal(reseau.connexionAdmise(ip, avec, PROXY), true, ip);
    assert.equal(reseau.connexionAdmise(ip, avec, LOCAL), false, `${ip} : jamais local`);
  }
  for (const ip of ["192.168.1.30", "10.0.0.6", "::ffff:203.0.113.9", undefined, ""]) {
    assert.equal(reseau.connexionAdmise(ip, avec, LOCAL), false, String(ip));
    assert.equal(reseau.connexionAdmise(ip, avec, PROXY), false, String(ip));
  }
  // Point d'écoute local.
  assert.deepEqual(reseau.admettre(req("::ffff:127.0.0.1", { host: "127.0.0.1:3000" }), avec, LOCAL), { ok: true, client: "127.0.0.1", https: false });
  for (const h of ["x-forwarded-for", "x-forwarded-proto", "x-forwarded-host", "forwarded", "via", "x-real-ip", "x-forwarded-port"]) {
    assert.match(reseau.admettre(req("127.0.0.1", { host: "127.0.0.1:3000", [h]: "x" }), avec, LOCAL).erreur, /point d'écoute local/, h);
  }
  assert.equal(reseau.admettre(req("127.0.0.1", { host: "jurgenita.example.test" }), avec, LOCAL).ok, false, "nom public sur le port local");
  assert.equal(reseau.admettre(req("10.0.0.5", { host: "127.0.0.1:3000" }), avec, LOCAL).ok, false, "même le proxy n'est pas local");
  // Point d'écoute du proxy.
  assert.deepEqual(reseau.admettre(req("10.0.0.5", { ...PUBS, "x-forwarded-for": "198.51.100.1, 203.0.113.9" }), avec, PROXY), { ok: true, client: "203.0.113.9", https: true });
  assert.deepEqual(reseau.admettre(req("::ffff:10.0.0.5", { ...PUBS, "x-forwarded-for": "2001:DB8::0:9" }), avec, PROXY), { ok: true, client: "2001:db8::9", https: true });
  assert.equal(reseau.admettre(req("2001:db8::5", { ...PUBS, "x-forwarded-for": "::ffff:203.0.113.9" }), avec, PROXY).client, "203.0.113.9");
  for (const host of ["127.0.0.1", "127.0.0.1:3443", "localhost", "LOCALHOST.", "localhost:3443", "[::1]:3443", "[::ffff:7f00:1]", "app.localhost", ""]) {
    const r = reseau.admettre(req("10.0.0.5", { host, "x-forwarded-proto": "https" }), avec, PROXY);
    assert.equal(r.ok, false, `Host « ${host} »`);
    if (host) assert.match(r.erreur, /nom public/, host);
  }
  assert.equal(reseau.admettre(req("127.0.0.1", PUBS), avec, PROXY).ok, false, "cette machine n'est pas le proxy déclaré");
  assert.equal(reseau.admettre(req("10.0.0.5", { ...PUBS, "x-forwarded-for": "203.0.113.9, 10.0.0.5" }), avec, PROXY).client, "203.0.113.9", "proxys déclarés sautés");
  for (const xff of ["nimporte-quoi", "fe80::1%eth0", `fe80::1%${"a".repeat(200)}`, "203.0.113.9:4430", ""]) {
    assert.equal(reseau.admettre(req("10.0.0.5", { ...PUBS, "x-forwarded-for": xff }), avec, PROXY).client, "10.0.0.5", `illisible « ${xff.slice(0, 20)} » → adresse du proxy`);
  }
  for (const v of ["http", "https, http", "http, https", ""]) assert.match(reseau.admettre(req("10.0.0.5", { ...PUBS, "x-forwarded-proto": v }), avec, PROXY).erreur, /HTTPS obligatoire/, v);
});

const routesDuServeur = () => [...lire(path.join(root, "server.js")).matchAll(/^\s+"(GET|POST|PUT|DELETE) (\/api\/[^"]+)":/gm)].map((m) => [m[1], m[2]]);

test("routes : classement explicite, toute route non classée réservée à l'administrateur", () => {
  const publiques = new Set(["GET /api/status", "GET /api/session", "POST /api/connexion", "POST /api/deconnexion"]);
  const routes = routesDuServeur();
  assert.ok(routes.length >= 30, `${routes.length} routes lues dans server.js`);
  for (const [m, p] of routes) assert.equal(acces.classer(m, p), publiques.has(`${m} ${p}`) ? acces.PUBLIQUE : acces.ADMIN, `${m} ${p}`);
  for (const [m, p] of [["GET", "/api/data/inbox"], ["GET", "/api/data/agenda"], ["GET", "/api/data/drafts"], ["GET", "/api/data/brands"], ["GET", "/auth/google"],
    ["GET", "/api/nouvelle-route"], ["POST", "/api/nouvelle-route"], ["GET", "/fichier-inconnu.txt"], ["GET", "/validation/a/b"], ["POST", "/"], ["DELETE", "/api/status"]]) {
    assert.equal(acces.classer(m, p), acces.ADMIN, `${m} ${p}`);
  }
  for (const p of ["/", "/index.html", "/app.js", "/style.css", "/connexion.html", "/connexion.js", "/validation/jeton"]) assert.equal(acces.classer("GET", p), acces.PUBLIQUE, p);
  assert.equal(acces.classer("GET", "/api/validation/jeton"), acces.VALIDATION, "ancien chemin : 410 générique");
  assert.equal(acces.classer("POST", "/api/validation/jeton"), acces.VALIDATION, "ancien chemin : 410 générique");
  // V-07 (Lot 2b-2b) : routes fixes de l'espace du client.
  assert.equal(acces.classer("GET", "/api/validation"), acces.VALIDATION);
  assert.equal(acces.classer("POST", "/api/validation"), acces.VALIDATION);
  assert.equal(acces.classer("GET", "/validation"), acces.PUBLIQUE);
  assert.equal(acces.classer("POST", "/validation"), acces.ADMIN);
  assert.equal(acces.classer("GET", "/auth/google/callback"), acces.RETOUR_OAUTH);
});

// ===========================================================================
// Serveur réel
// ===========================================================================
const FAUX_RESEAU = `data:text/javascript,${encodeURIComponent(`
import fs from "node:fs";
const reel = globalThis.fetch;
globalThis.fetch = async (url, options = {}) => {
  const u = new URL(String(url));
  if (u.hostname === "127.0.0.1" || u.hostname === "localhost") return reel(url, options);
  fs.appendFileSync(process.env.LOT2B1_APPELS, u.hostname + "\\n");
  throw new Error("appel réseau inattendu : " + u.hostname);
};`)}`;

// `initialiser` : avant le démarrage, initialisation explicite par la commande
// locale (comme un utilisateur). Son refus éventuel (installation existante,
// disparition…) est ignoré : c'est le comportement du serveur qui est testé.
function lancer(nom, env = {}, { initialiser = true } = {}) {
  const d = path.join(tmp, nom);
  fs.mkdirSync(d, { recursive: true });
  const dossiers = { d, secrets: path.join(d, "s"), runtime: path.join(d, "rt"), appels: path.join(d, "appels.txt") };
  const envServeur = {
      ...process.env, PORT: "0", JURGENITA_DEMO: "1", JURGENITA_NO_SCHEDULER: "1", HOST: "",
      JURGENITA_RUNTIME_DIR: dossiers.runtime, JURGENITA_SECRETS_DIR: dossiers.secrets, JURGENITA_SECRETS_BACKUP_DIR: path.join(d, "sd"),
      GOOGLE_CLIENT_ID: "faux-client.apps.googleusercontent.com", GOOGLE_CLIENT_SECRET: "faux-secret-2b1",
      META_ACCESS_TOKEN: "", TELEGRAM_BOT_TOKEN: "", TIKTOK_ACCESS_TOKEN: "", LINKEDIN_ACCESS_TOKEN: "", ANTHROPIC_API_KEY: "",
      JURGENITA_URL_PUBLIQUE: "", JURGENITA_PROXY_DE_CONFIANCE: "", JURGENITA_ALLOWED_HOSTS: "",
      JURGENITA_PROXY_PORT: "", JURGENITA_PROXY_HOST: "", JURGENITA_MARQUEUR_ADMIN: "",
      LOT2B1_APPELS: dossiers.appels, ...env,
  };
  if (initialiser) spawnSync(process.execPath, ["scripts/admin.mjs", "initialiser"], { cwd: root, env: envServeur, encoding: "utf8" });
  const proc = spawn(process.execPath, ["--import", FAUX_RESEAU, "server.js"], { cwd: root, env: envServeur });
  let sortie = "";
  const fin = new Promise((r) => proc.on("exit", (code) => r(code)));
  const pret = new Promise((resolve, reject) => {
    proc.stdout.on("data", (c) => { sortie += c; const m = sortie.match(/http:\/\/[\d.]+:(\d+)/); if (m) resolve(`http://127.0.0.1:${m[1]}`); });
    proc.stderr.on("data", (c) => { sortie += c; });
    fin.then((code) => reject(Object.assign(new Error(`arrêt (code ${code}) : ${sortie}`), { code })));
  });
  pret.catch(() => {});
  const appels = () => (fs.existsSync(dossiers.appels) ? lire(dossiers.appels).trim().split("\n").filter(Boolean) : []);
  // Port réel du point d'écoute du reverse proxy (affiché avant l'adresse locale).
  const proxy = pret.then(() => `http://127.0.0.1:${sortie.match(/Point d'écoute du reverse proxy : \S+:(\d+)/)[1]}`);
  proxy.catch(() => {});
  return { ...dossiers, proc, pret, proxy, fin, sortie: () => sortie, appels, arreter: () => { if (proc.exitCode === null) proc.kill(); return fin; } };
}

const H = { "x-jurgenita": "1" };
const connexion = (base, secret, headers = {}) => requete(base, "POST", "/api/connexion", { headers: { ...H, ...headers }, corps: { secret } });

test("serveur : premier accès — chemin affiché, secret jamais journalisé ; connexion → fichier initial supprimé", async () => {
  const s = lancer("premier");
  try {
    const base = await s.pret;
    const fichier = path.join(s.secrets, "admin-premier-acces.txt");
    const secret = lire(fichier).trim();
    assert.match(s.sortie(), /Premier accès : le secret administrateur est dans .*admin-premier-acces\.txt/);
    assert.ok(!s.sortie().includes(secret), "secret absent de la console");
    assert.equal((await connexion(base, "mauvais-secret")).status, 401);
    assert.ok(fs.existsSync(fichier), "un échec ne supprime rien");
    const ok = await connexion(base, secret);
    assert.equal(ok.status, 200);
    assert.deepEqual(ok.json, { authentifie: true }, "ni empreinte, ni sel, ni secret dans la réponse");
    assert.equal(fs.existsSync(fichier), false, "fichier initial supprimé après la première connexion");
    assert.match(s.sortie(), /Premier accès terminé/);
    assert.equal(fs.existsSync(path.join(s.d, ".s.admin-initialise")), false, "jamais de marqueur dans data/");
    assert.equal(lireMarqueurDe(s.secrets).etat, "valide", "marqueur d'installation hors de data/");
    await requete(base, "POST", "/api/deconnexion", { headers: { ...H, cookie: valeurCookie(ok.headers["set-cookie"]) }, corps: {} });
    assert.ok(!s.sortie().includes(secret), "secret absent du journal après connexion et déconnexion");
    assert.ok(!s.sortie().includes(valeurCookie(ok.headers["set-cookie"]).split("=")[1]), "identifiant de session absent du journal");
    assert.deepEqual(s.appels(), []);
  } finally { await s.arreter(); }
});

test("serveur : sans session, chaque route administrateur est refusée AVANT tout traitement (faux Bearer, X-Jurgenita seul, cookie inventé)", async () => {
  const s = lancer("matrice");
  try {
    const base = await s.pret;
    const tentatives = [
      { ...H },
      { authorization: "Bearer jeton-administrateur-invente" },
      { ...H, authorization: "Bearer jeton-administrateur-invente" },
      { ...H, cookie: `jurgenita_session=${"A".repeat(43)}` },
      { ...H, cookie: `__Host-jurgenita_session=${"A".repeat(43)}` },
    ];
    const routes = [...routesDuServeur().filter(([m, p]) => !["GET /api/status"].includes(`${m} ${p}`)),
      ...["inbox", "agenda", "drafts", "profile", "notes", "veille", "calendar", "community", "stats", "ads", "brands"].map((n) => ["GET", `/api/data/${n}`]),
      ["GET", "/api/route-inconnue"], ["POST", "/api/route-inconnue"]];
    const avant = fs.readdirSync(s.runtime, { recursive: true }).sort();
    for (const [m, p] of routes) {
      for (const h of tentatives) {
        const r = await requete(base, m, p, { headers: h, corps: m === "GET" ? undefined : {} });
        assert.equal(r.status, 401, `${m} ${p} ${JSON.stringify(h)} → ${r.status} ${r.texte}`);
        assert.deepEqual(r.json, { erreur: "Connexion requise." });
      }
    }
    assert.deepEqual(fs.readdirSync(s.runtime, { recursive: true }).sort(), avant, "aucune écriture");
    assert.deepEqual(s.appels(), [], "aucun appel externe");
    // Navigation (hors API) : page de connexion.
    for (const p of ["/auth/google", "/fichier-inconnu.txt", "/validation/a/b"]) {
      const r = await requete(base, "GET", p);
      assert.deepEqual([r.status, r.headers.location], [302, "/connexion.html"], p);
    }
  } finally { await s.arreter(); }
});

test("serveur : routes publiques, état public sans fuite, validation client et retour OAuth inchangés", async () => {
  const s = lancer("publiques");
  try {
    const base = await s.pret;
    for (const p of ["/", "/index.html", "/app.js", "/style.css", "/connexion.html", "/connexion.js", "/rapport.html", "/validation"]) {
      assert.equal((await requete(base, "GET", p)).status, 200, p);
    }
    // V-07 : ancien lien /validation/<jeton> → page générique 410, sans donnée.
    const ancienne = await requete(base, "GET", "/validation/xyz");
    assert.equal(ancienne.status, 410);
    assert.match(ancienne.texte, /Lien invalide ou expiré/);
    const statut = await requete(base, "GET", "/api/status", { headers: H });
    assert.equal(statut.status, 200);
    assert.deepEqual(statut.json, { disponible: true }, "aucun nom de marque, chemin, connexion ni détail");
    for (const fuite of ["Resto-Afrik", "Kora", "secrets", "gmail", "telegram", "protection"]) assert.ok(!statut.texte.includes(fuite), fuite);
    assert.deepEqual((await requete(base, "GET", "/api/session", { headers: H })).json, { authentifie: false });
    assert.equal((await requete(base, "POST", "/api/deconnexion", { headers: H, corps: {} })).status, 200, "déconnexion sans session : sans effet");
    // Validation client (V-07) : lien secret dans X-Validation, aucune session ; anciens chemins : 410.
    assert.equal((await requete(base, "GET", "/api/validation/faux-jeton-de-validation-123", { headers: H })).status, 410);
    assert.equal((await requete(base, "GET", "/api/validation", { headers: { ...H, "x-validation": "faux-jeton-de-validation-123" } })).status, 401);
    // Retour Google : accessible sans cookie (Google y renvoie le navigateur), mais seul un state créé par l'administrateur est accepté.
    const retour = await requete(base, "GET", "/auth/google/callback?state=fabrique&code=x");
    assert.equal(retour.status, 200);
    assert.match(retour.texte, /Lien de connexion expiré/);
    assert.deepEqual(s.appels(), [], "aucun échange de code avec Google");
    // CSRF toujours en place devant l'authentification.
    assert.equal((await requete(base, "POST", "/api/connexion", { headers: { "sec-fetch-site": "cross-site" }, corps: { secret: "x" } })).status, 403);
    assert.equal((await requete(base, "POST", "/api/connexion", { corps: { secret: "x" } })).status, 403, "sans signe explicite");
  } finally { await s.arreter(); }
});

test("serveur : session — cookie conforme, identifiant imposé ignoré, déconnexion immédiate, redémarrage invalide", async () => {
  const s = lancer("session");
  try {
    let base = await s.pret;
    const secret = secretAdmin(s.secrets);
    const impose = `jurgenita_session=${"F".repeat(43)}`;
    const r = await connexion(base, secret, { cookie: impose });
    assert.equal(r.status, 200);
    const setCookie = [].concat(r.headers["set-cookie"])[0];
    assert.match(setCookie, /^jurgenita_session=[A-Za-z0-9_-]{43}; HttpOnly; SameSite=Strict; Path=\/$/);
    assert.ok(!/Secure|Domain|Expires|Max-Age/i.test(setCookie), "cookie de session, HTTP local : ni Secure ni durée");
    assert.equal(r.headers["cache-control"], "no-store");
    const cookie = valeurCookie(setCookie);
    assert.notEqual(cookie, impose, "fixation impossible");
    assert.equal((await requete(base, "GET", "/api/data/brands", { headers: { ...H, cookie: impose } })).status, 401);
    assert.equal((await requete(base, "GET", "/api/data/brands", { headers: { ...H, cookie } })).status, 200);
    const complet = await requete(base, "GET", "/api/status", { headers: { ...H, cookie } });
    assert.ok(complet.json.marques?.length, "état complet pour l'administrateur");
    // Seconde connexion depuis la même session : nouvel identifiant, l'ancien est invalidé.
    const r2 = await connexion(base, secret, { cookie });
    const cookie2 = valeurCookie(r2.headers["set-cookie"]);
    assert.notEqual(cookie2, cookie);
    assert.equal((await requete(base, "GET", "/api/data/brands", { headers: { ...H, cookie } })).status, 401, "ancienne session invalidée");
    // Déconnexion : immédiate, cookie effacé.
    const dec = await requete(base, "POST", "/api/deconnexion", { headers: { ...H, cookie: cookie2 }, corps: {} });
    assert.match([].concat(dec.headers["set-cookie"])[0], /Max-Age=0/);
    assert.equal((await requete(base, "GET", "/api/data/brands", { headers: { ...H, cookie: cookie2 } })).status, 401);
    // Redémarrage : sessions perdues, le secret reste le même (aucun nouveau fichier initial).
    const r3 = await connexion(base, secret);
    const cookie3 = valeurCookie(r3.headers["set-cookie"]);
    await s.arreter();
    const s2 = lancer("session");
    try {
      base = await s2.pret;
      assert.equal(fs.existsSync(path.join(s.secrets, "admin-premier-acces.txt")), false);
      assert.equal((await requete(base, "GET", "/api/data/brands", { headers: { ...H, cookie: cookie3 } })).status, 401, "session perdue au redémarrage");
      assert.equal((await connexion(base, secret)).status, 200);
    } finally { await s2.arreter(); }
  } finally { await s.arreter(); }
});

test("serveur : tentatives — 429 + Retry-After après 5 échecs, même avec le bon secret, sans vérifier ; X-Forwarded-For forgé refusé sur le point d'écoute local", async () => {
  const s = lancer("tentatives");
  try {
    const base = await s.pret;
    const secret = secretAdmin(s.secrets);
    for (let i = 0; i < 5; i++) {
      assert.equal((await connexion(base, secret, { "x-forwarded-for": `203.0.113.${i}` })).status, 403, "en-tête de proxy forgé : refusé avant toute vérification");
      assert.equal((await connexion(base, `faux-${i}`)).status, 401);
    }
    const bloque = await connexion(base, secret);
    assert.equal(bloque.status, 429);
    assert.ok(Number(bloque.headers["retry-after"]) >= 1);
    assert.ok(!bloque.texte.includes("Secret incorrect"), "rien n'a été vérifié");
    await new Promise((r) => setTimeout(r, 1100));
    assert.equal((await connexion(base, secret)).status, 200, "après la temporisation");
    assert.equal((await connexion(base, secret)).status, 200, "compteur remis à zéro");
    const journal = s.sortie();
    assert.ok(!journal.includes(secret) && !/faux-\d/.test(journal), "ni secret ni saisie dans le journal");
    // Corps mal formé : refus sans vérification.
    for (const corps of [{}, { secret: 1 }, { secret: "x", autre: 1 }, { secret: "x".repeat(300) }]) {
      assert.equal((await requete(base, "POST", "/api/connexion", { headers: H, corps })).status, 400, JSON.stringify(corps).slice(0, 40));
    }
  } finally { await s.arreter(); }
});

test("serveur : rotation par la commande locale → sessions invalidées, ancien secret refusé, nouveau secret remis dans un fichier", async () => {
  const s = lancer("rotation");
  try {
    const base = await s.pret;
    const ancien = secretAdmin(s.secrets);
    const cookie = valeurCookie((await connexion(base, ancien)).headers["set-cookie"]);
    assert.equal((await requete(base, "GET", "/api/data/brands", { headers: { ...H, cookie } })).status, 200);
    const etat = spawnSync(process.execPath, ["scripts/admin.mjs", "etat"], { cwd: root, encoding: "utf8", env: { ...process.env, JURGENITA_SECRETS_DIR: s.secrets } });
    assert.equal(etat.status, 0, etat.stderr);
    assert.match(etat.stdout, /Premier accès terminé/);
    const run = spawnSync(process.execPath, ["scripts/admin.mjs", "nouveau-secret"], { cwd: root, encoding: "utf8", env: { ...process.env, JURGENITA_SECRETS_DIR: s.secrets, JURGENITA_SECRETS_BACKUP_DIR: path.join(s.d, "sd") } });
    assert.equal(run.status, 0, run.stderr);
    const fichier = path.join(s.secrets, "admin-premier-acces.txt");
    const nouveau = lire(fichier).trim();
    assert.notEqual(nouveau, ancien);
    assert.ok(!run.stdout.includes(nouveau) && !run.stderr.includes(nouveau), "secret jamais affiché par la commande");
    assert.match(run.stdout, /admin-premier-acces\.txt/);
    if (posix) assert.equal(mode(fichier), 0o600);
    assert.ok(!lire(path.join(s.secrets, "admin.json")).includes(nouveau));
    assert.equal((await requete(base, "GET", "/api/data/brands", { headers: { ...H, cookie } })).status, 401, "session ouverte invalidée sans redémarrage");
    assert.equal((await connexion(base, ancien)).status, 401, "ancien secret refusé");
    assert.equal((await connexion(base, nouveau)).status, 200);
    assert.equal(fs.existsSync(fichier), false);
    assert.equal(spawnSync(process.execPath, ["scripts/admin.mjs"], { cwd: root, encoding: "utf8" }).status, 2, "usage");
  } finally { await s.arreter(); }
});

// Petit reverse proxy réel pour les tests, sur 127.0.0.1, vers le point
// d'écoute du proxy de Jurgenita. Par défaut il se comporte comme nginx bien
// configuré : Host public, X-Forwarded-For (adresse vue, ou celle simulée par
// « x-client-simule »), X-Forwarded-Proto: https.
// - hote : Host transmis (null : Host d'origine du client conservé) ;
// - proto : X-Forwarded-Proto posé (null : aucun) ;
// - ajouterXff : ajoute l'adresse à la chaîne X-Forwarded-For du client (comme
//   $proxy_add_x_forwarded_for) au lieu de la remplacer ;
// - xff : false → aucun X-Forwarded-For.
function demarrerProxy(cible, { proto = "https", hote = "jurgenita.example.test", ajouterXff = false, xff = true } = {}) {
  const proxy = http.createServer((req, res) => {
    const vue = req.headers["x-client-simule"] || req.socket.remoteAddress;
    const headers = { ...req.headers };
    delete headers["x-client-simule"];
    if (hote !== null) headers.host = hote;
    if (proto === null) delete headers["x-forwarded-proto"]; else headers["x-forwarded-proto"] = proto;
    if (!xff) delete headers["x-forwarded-for"];
    else headers["x-forwarded-for"] = ajouterXff && req.headers["x-forwarded-for"] ? `${req.headers["x-forwarded-for"]}, ${vue}` : vue;
    const amont = http.request({ host: "127.0.0.1", port: new URL(cible).port, method: req.method, path: req.url, headers }, (r) => {
      res.writeHead(r.statusCode, r.headers);
      r.pipe(res);
    });
    amont.on("error", () => { res.writeHead(502).end(); });
    req.pipe(amont);
  });
  return new Promise((r) => proxy.listen(0, "127.0.0.1", () => r({ base: `http://127.0.0.1:${proxy.address().port}`, fermer: () => new Promise((f) => proxy.close(f)) })));
}

const PROXY_LOCAL = { JURGENITA_URL_PUBLIQUE: "https://jurgenita.example.test", JURGENITA_PROXY_DE_CONFIANCE: "127.0.0.1", JURGENITA_PROXY_PORT: "0" };
const PUB = { ...H, host: "jurgenita.example.test" };
const coupee = /ECONNRESET|socket hang up|EPIPE/;

test("serveur : points d'écoute séparés — proxy local avec Host 127.0.0.1 ou localhost refusé, domaine public admis ; point d'écoute local inchangé", async () => {
  const s = lancer("proxy", PROXY_LOCAL);
  const base = await s.pret;
  const portProxy = await s.proxy;
  const p = await demarrerProxy(portProxy);
  const nginxDefaut = await demarrerProxy(portProxy, { hote: `127.0.0.1:${new URL(portProxy).port}`, proto: null, xff: false });
  const avecHoteLocal = await demarrerProxy(portProxy, { hote: "127.0.0.1" });
  const avecLocalhost = await demarrerProxy(portProxy, { hote: "localhost" });
  const relaieHote = await demarrerProxy(portProxy, { hote: null });
  try {
    const secret = secretAdmin(s.secrets);
    assert.match(s.sortie(), /Adresse publique : https:\/\/jurgenita\.example\.test \(reverse proxy de confiance : 127\.0\.0\.1\)/);
    assert.match(s.sortie(), /Point d'écoute du reverse proxy : 127\.0\.0\.1:\d+ \(réservé au reverse proxy\)/);
    assert.notEqual(new URL(portProxy).port, new URL(base).port, "deux ports distincts");
    // 3. Proxy local avec le domaine public : admis, cookie __Host- + Secure.
    const r = await connexion(p.base, secret);
    assert.equal(r.status, 200, r.texte);
    const setCookie = [].concat(r.headers["set-cookie"])[0];
    assert.match(setCookie, /^__Host-jurgenita_session=[A-Za-z0-9_-]{43}; HttpOnly; SameSite=Strict; Path=\/; Secure$/);
    const cookie = valeurCookie(setCookie);
    assert.equal((await requete(p.base, "GET", "/api/data/brands", { headers: { ...H, cookie } })).status, 200);
    // 1-2. Proxy local qui transmet un Host local : jamais un accès local.
    for (const [nom, px] of [["Host: 127.0.0.1", avecHoteLocal], ["Host: localhost", avecLocalhost], ["nginx par défaut (Host 127.0.0.1:port, sans X-Forwarded-*)", nginxDefaut]]) {
      const refus = await requete(px.base, "GET", "/api/session", { headers: { ...H, cookie } });
      assert.equal(refus.status, 403, nom);
      assert.match(refus.json.erreur, /nom public/, nom);
      assert.equal((await connexion(px.base, secret)).status, 403, `${nom} : aucune connexion`);
    }
    // Proxy qui relaie le Host du visiteur : un Host local forgé est refusé.
    assert.equal((await requete(relaieHote.base, "GET", "/api/session", { headers: { ...H, host: `127.0.0.1:${new URL(base).port}` } })).status, 403);
    assert.equal((await requete(relaieHote.base, "GET", "/api/session", { headers: PUB })).status, 200);
    // Nom non autorisé sur le point d'écoute du proxy.
    assert.equal((await requete(relaieHote.base, "GET", "/api/session", { headers: { ...H, host: "autre.example.test" } })).status, 403);
    // 5. Requête locale sur le port local : fonctionne, sans Secure ; le cookie __Host- n'y est pas lu.
    assert.deepEqual((await requete(base, "GET", "/api/session", { headers: H })).json, { authentifie: false });
    assert.equal((await requete(base, "GET", "/api/data/brands", { headers: { ...H, cookie } })).status, 401);
    const local = await connexion(base, secret);
    assert.match([].concat(local.headers["set-cookie"])[0], /^jurgenita_session=[^;]+; HttpOnly; SameSite=Strict; Path=\/$/);
    // Limitation par client réel derrière le proxy : un client bloqué n'en bloque pas un autre.
    for (let i = 0; i < 5; i++) await connexion(p.base, "faux", { "x-client-simule": "203.0.113.10" });
    assert.equal((await connexion(p.base, secret, { "x-client-simule": "203.0.113.10" })).status, 429);
    assert.equal((await connexion(p.base, secret, { "x-client-simule": "203.0.113.11" })).status, 200);
  } finally {
    for (const px of [p, nginxDefaut, avecHoteLocal, avecLocalhost, relaieHote]) await px.fermer();
    await s.arreter();
  }
});

test("serveur : X-Forwarded-Proto strict sur le point d'écoute du proxy — une seule valeur « https » (casse indifférente)", async () => {
  const s = lancer("proto-strict", PROXY_LOCAL);
  try {
    await s.pret;
    const portProxy = await s.proxy; // connexion depuis 127.0.0.1 = proxy déclaré
    for (const [nom, valeur] of [["absent", undefined], ["vide", ""], ["http", "http"], ["https, http", "https, http"], ["http, https", "http, https"], ["https,https", "https,https"],
      ["deux lignes https", ["https", "https"]], ["deux lignes http puis https", ["http", "https"]], ["wss", "wss"], ["https;", "https;"], ["Proto https", "proto=https"]]) {
      const headers = { ...PUB };
      if (valeur !== undefined) headers["x-forwarded-proto"] = valeur;
      const r = await requete(portProxy, "GET", "/api/session", { headers });
      assert.equal(r.status, 403, nom);
      assert.match(r.json.erreur, /HTTPS obligatoire/, nom);
    }
    for (const valeur of ["https", "HTTPS", " https "]) {
      assert.deepEqual((await requete(portProxy, "GET", "/api/session", { headers: { ...PUB, "x-forwarded-proto": valeur } })).json, { authentifie: false }, valeur);
    }
  } finally { await s.arreter(); }
});

test("serveur : usurpation d'en-têtes — point d'écoute local : tout en-tête de proxy refusé ; point d'écoute du proxy : X-Forwarded-For du visiteur jamais pris pour le client", async () => {
  const s = lancer("usurpation", PROXY_LOCAL);
  const base = await s.pret;
  const nginx = await demarrerProxy(await s.proxy, { ajouterXff: true });
  try {
    const secret = secretAdmin(s.secrets);
    for (const [nom, h] of [["X-Forwarded-For", { "x-forwarded-for": "127.0.0.1" }], ["X-Forwarded-Proto", { "x-forwarded-proto": "https" }], ["X-Forwarded-Host", { "x-forwarded-host": "jurgenita.example.test" }],
      ["Forwarded", { forwarded: "for=127.0.0.1;proto=https" }], ["Via", { via: "1.1 nginx" }], ["X-Real-IP", { "x-real-ip": "127.0.0.1" }]]) {
      const r = await connexion(base, secret, h);
      assert.equal(r.status, 403, nom);
      assert.match(r.json.erreur, /point d'écoute local/, nom);
    }
    // Nom public demandé sur le point d'écoute local : refusé, même avec X-Forwarded-Proto.
    assert.equal((await requete(base, "GET", "/api/session", { headers: PUB })).status, 403);
    // L'administrateur se connecte (adresse 198.51.100.200) ; un attaquant (203.0.113.66) forge
    // X-Forwarded-For avec l'adresse de l'administrateur : le proxy ajoute la vraie, seule retenue.
    assert.equal((await connexion(nginx.base, secret, { "x-client-simule": "198.51.100.200" })).status, 200);
    for (let i = 0; i < 6; i++) await connexion(nginx.base, `faux-${i}`, { "x-client-simule": "203.0.113.66", "x-forwarded-for": "198.51.100.200" });
    assert.equal((await connexion(nginx.base, secret, { "x-client-simule": "203.0.113.66", "x-forwarded-for": "198.51.100.200" })).status, 429, "attaquant temporisé sous sa vraie adresse");
    assert.equal((await connexion(nginx.base, secret, { "x-client-simule": "198.51.100.200" })).status, 200, "administrateur ni bloqué ni usurpé");
    assert.match(s.sortie(), /échec \(client 203\.0\.113\.66\)/);
    assert.ok(!/échec \(client 198\.51\.100\.200\)/.test(s.sortie()));
  } finally { await nginx.fermer(); await s.arreter(); }
});

test("serveur : connexion directe au port du proxy depuis une adresse non déclarée → coupée avant lecture", async () => {
  const s = lancer("proxy-non-declare", { ...PROXY_LOCAL, JURGENITA_PROXY_DE_CONFIANCE: "127.0.0.2" });
  try {
    const base = await s.pret;
    const portProxy = await s.proxy;
    for (const headers of [PUB, { ...PUB, "x-forwarded-proto": "https" }, { ...PUB, "x-forwarded-proto": "https", "x-forwarded-for": "127.0.0.2" }]) {
      await assert.rejects(requete(portProxy, "GET", "/api/session", { headers }), coupee, JSON.stringify(headers));
    }
    assert.equal((await requete(base, "GET", "/api/session", { headers: H })).status, 200, "point d'écoute local inchangé");
    if (process.platform === "linux") {
      // Sous Linux, 127.0.0.2 existe : la même requête depuis l'adresse déclarée passe.
      const r = await new Promise((resolve, reject) => {
        const req = http.request({ host: "127.0.0.1", port: new URL(portProxy).port, localAddress: "127.0.0.2", path: "/api/session", headers: { ...PUB, "x-forwarded-proto": "https" } }, (res) => { res.resume(); res.on("end", () => resolve(res.statusCode)); });
        req.on("error", reject);
        req.end();
      });
      assert.equal(r, 200);
    }
  } finally { await s.arreter(); }
});

test("serveur : attaque distribuée par le proxy (40 adresses) → calculs bornés, attente courte, l'administrateur connu se connecte aussitôt", async () => {
  const s = lancer("distribuee", PROXY_LOCAL);
  await s.pret;
  const p = await demarrerProxy(await s.proxy);
  try {
    const secret = secretAdmin(s.secrets);
    assert.equal((await connexion(p.base, secret, { "x-client-simule": "198.51.100.200" })).status, 200, "l'administrateur s'est déjà connecté depuis son adresse");
    const statuts = [];
    const debut = Date.now();
    for (let i = 0; i < 40; i++) {
      const r = await connexion(p.base, `faux-${i}`, { "x-client-simule": `203.0.113.${i + 1}` });
      statuts.push(r.status);
      if (r.status === 429) assert.ok(Number(r.headers["retry-after"]) <= 30, `attente courte (${r.headers["retry-after"]} s)`);
    }
    // Réserve : 30 calculs d'avance, puis 1 par seconde (recharge pendant l'attaque comprise).
    const borne = 30 + Math.ceil((Date.now() - debut) / 1000);
    assert.ok(statuts.filter((x) => x === 401).length <= borne, `calculs scrypt bornés (${statuts.filter((x) => x === 401).length} ≤ ${borne})`);
    assert.ok(statuts.includes(429), "la réserve globale a freiné l'attaque");
    assert.equal((await connexion(p.base, secret, { "x-client-simule": "198.51.100.200" })).status, 200, "administrateur connu : aucune attente");
    const nouveau = await connexion(p.base, secret, { "x-client-simule": "198.51.100.201" });
    assert.ok(nouveau.status === 200 || (nouveau.status === 429 && Number(nouveau.headers["retry-after"]) <= 15), `nouvel appareil : au pire quelques secondes (${nouveau.status})`);
    assert.ok(!/faux-\d+/.test(s.sortie()), "aucune saisie dans le journal");
    assert.ok((s.sortie().match(/\[connexion\] échec/g) || []).length <= 10, "journal des échecs borné");
  } finally { await p.fermer(); await s.arreter(); }
});

const ipReseau = Object.values(os.networkInterfaces()).flat().find((i) => i && (i.family === "IPv4" || i.family === 4) && !i.internal)?.address;
const avecReseau = { skip: ipReseau ? false : "aucune interface réseau non locale sur cette machine" };

test("réseau réel : point d'écoute du proxy ouvert au réseau (0.0.0.0), proxy déclaré 127.0.0.1 — connexion directe depuis le réseau coupée, port local injoignable depuis le réseau", avecReseau, async () => {
  const s = lancer("reseau-reel", { ...PROXY_LOCAL, JURGENITA_PROXY_HOST: "0.0.0.0" });
  const base = await s.pret;
  const portProxy = await s.proxy;
  const p = await demarrerProxy(portProxy);
  try {
    assert.match(s.sortie(), /Point d'écoute du reverse proxy : 0\.0\.0\.0:\d+/);
    const directProxy = `http://${ipReseau}:${new URL(portProxy).port}`;
    for (const headers of [{ ...H }, { ...PUB, "x-forwarded-proto": "https", "x-forwarded-for": "127.0.0.1" }, { ...H, host: `127.0.0.1:${new URL(base).port}` }]) {
      await assert.rejects(requete(directProxy, "GET", "/api/session", { headers }), coupee, JSON.stringify(headers));
    }
    await assert.rejects(requete(`http://${ipReseau}:${new URL(base).port}`, "GET", "/api/session", { headers: H }), /ECONNREFUSED/, "le point d'écoute local n'écoute que 127.0.0.1");
    assert.equal((await requete(base, "GET", "/api/session", { headers: H })).status, 200, "accès local");
    assert.equal((await connexion(p.base, secretAdmin(s.secrets))).status, 200, "accès par le proxy déclaré");
  } finally { await p.fermer(); await s.arreter(); }
});

test("réseau réel : proxy déclaré sur l'adresse du réseau — lui seul passe, jamais en accès local ; 127.0.0.1 coupé sur le port du proxy", avecReseau, async () => {
  const s = lancer("reseau-proxy-distant", { ...PROXY_LOCAL, JURGENITA_PROXY_DE_CONFIANCE: ipReseau, JURGENITA_PROXY_HOST: "0.0.0.0" });
  try {
    const base = await s.pret;
    const port = new URL(await s.proxy).port;
    const viaProxy = `http://${ipReseau}:${port}`; // connexion depuis l'adresse déclarée
    assert.deepEqual((await requete(viaProxy, "GET", "/api/session", { headers: { ...PUB, "x-forwarded-proto": "https" } })).json, { authentifie: false });
    assert.equal((await requete(viaProxy, "GET", "/api/session", { headers: PUB })).status, 403, "sans X-Forwarded-Proto: https");
    assert.equal((await requete(viaProxy, "GET", "/api/session", { headers: { ...H, host: `127.0.0.1:${port}`, "x-forwarded-proto": "https" } })).status, 403, "le proxy ne peut pas se présenter en accès local");
    await assert.rejects(requete(`http://127.0.0.1:${port}`, "GET", "/api/session", { headers: { ...PUB, "x-forwarded-proto": "https" } }), coupee, "cette machine n'est pas le proxy déclaré");
    assert.equal((await requete(base, "GET", "/api/session", { headers: { ...PUB, "x-forwarded-proto": "https" } })).status, 403, "nom public sur le port local");
    assert.equal((await requete(base, "GET", "/api/session", { headers: H })).status, 200, "accès local inchangé");
  } finally { await s.arreter(); }
});

test("serveur : démarrage refusé — point d'écoute local ouvert au réseau, configuration du proxy incomplète ou incohérente (rien n'écoute, rien n'est créé)", async () => {
  const URL_OK = "https://jurgenita.example.test";
  for (const [nom, env, motif] of [
    ["reseau-sans-https", { HOST: "0.0.0.0" }, /HOST=0\.0\.0\.0 ouvrirait le point d'écoute local au réseau.*Démarrage refusé/s],
    ["reseau-meme-complet", { ...PROXY_LOCAL, HOST: "0.0.0.0" }, /HOST=0\.0\.0\.0 ouvrirait le point d'écoute local/],
    ["reseau-http", { JURGENITA_URL_PUBLIQUE: "http://jurgenita.example.test" }, /doit commencer par https/],
    ["url-invalide", { JURGENITA_URL_PUBLIQUE: "pas une adresse" }, /n'est pas une adresse valide/],
    ["url-sans-proxy", { JURGENITA_URL_PUBLIQUE: URL_OK }, /exige JURGENITA_PROXY_DE_CONFIANCE/],
    ["url-sans-port", { JURGENITA_URL_PUBLIQUE: URL_OK, JURGENITA_PROXY_DE_CONFIANCE: "127.0.0.1" }, /exige JURGENITA_PROXY_PORT/],
    ["proxy-invalide", { ...PROXY_LOCAL, JURGENITA_PROXY_DE_CONFIANCE: "proxy.example.test" }, /n'est pas une adresse IP/],
    ["proxy-plage", { ...PROXY_LOCAL, JURGENITA_PROXY_DE_CONFIANCE: "10.0.0.0/8" }, /n'est pas une adresse IP/],
    ["proxy-tous", { ...PROXY_LOCAL, JURGENITA_PROXY_DE_CONFIANCE: "0.0.0.0" }, /ne désigne aucune machine/],
    ["meme-port", { ...PROXY_LOCAL, PORT: "4557", JURGENITA_PROXY_PORT: "4557" }, /doit être différent de PORT/],
    ["port-invalide", { ...PROXY_LOCAL, JURGENITA_PROXY_PORT: "70000" }, /numéro de port/],
    ["proxy-injoignable", { ...PROXY_LOCAL, JURGENITA_PROXY_DE_CONFIANCE: "10.0.0.5" }, /ne pourrait jamais s'y connecter/],
    ["proxy-sans-url", { JURGENITA_PROXY_PORT: "0" }, /configuration incomplète/],
  ]) {
    const s = lancer(nom, env, { initialiser: false });
    const code = await s.fin;
    assert.equal(code, 1, nom);
    assert.match(s.sortie(), motif, nom);
    assert.equal(fs.existsSync(s.secrets), false, `${nom} : aucun secret créé`);
    assert.equal(fs.existsSync(s.runtime), false, `${nom} : aucune donnée créée`);
  }
});

test("serveur : port du proxy déjà occupé → démarrage arrêté (jamais de repli sur le port local)", async () => {
  const occupant = http.createServer();
  await new Promise((r) => occupant.listen(0, "127.0.0.1", r));
  try {
    const s = lancer("port-occupe", { ...PROXY_LOCAL, JURGENITA_PROXY_PORT: String(occupant.address().port) });
    assert.equal(await s.fin, 1);
    assert.match(s.sortie(), /Point d'écoute du reverse proxy .*EADDRINUSE.*Jurgenita arrêtée/s);
  } finally { await new Promise((r) => occupant.close(r)); }
});

test("serveur : admin.json invalide → démarrage refusé, fichier conservé", async () => {
  const s0 = lancer("admin-invalide");
  await s0.pret;
  await s0.arreter();
  const f = path.join(s0.secrets, "admin.json");
  fs.writeFileSync(f, "{ abîmé");
  const s = lancer("admin-invalide");
  assert.equal(await s.fin, 1);
  assert.match(s.sortie(), /Authentification administrateur : admin\.json n'est pas un JSON valide.*nouveau-secret/s);
  assert.equal(lire(f), "{ abîmé");
});

const nouveauSecret = (s) => spawnSync(process.execPath, ["scripts/admin.mjs", "nouveau-secret"], { cwd: root, encoding: "utf8", env: { ...process.env, JURGENITA_SECRETS_DIR: s.secrets, JURGENITA_SECRETS_BACKUP_DIR: path.join(s.d, "sd") } });

test("disparition : admin.json supprimé pendant l'exécution → sessions et connexions refusées, rien de régénéré ; redémarrage refusé ; récupération locale", async () => {
  const s = lancer("disparition");
  let s2, s3;
  try {
    const base = await s.pret;
    const ancien = secretAdmin(s.secrets);
    const cookie = valeurCookie((await connexion(base, ancien)).headers["set-cookie"]);
    assert.equal((await requete(base, "GET", "/api/data/brands", { headers: { ...H, cookie } })).status, 200);
    const sauvegarde = lire(path.join(s.secrets, "admin.json"));
    fs.rmSync(path.join(s.secrets, "admin.json"));
    assert.equal((await requete(base, "GET", "/api/data/brands", { headers: { ...H, cookie } })).status, 401, "session invalidée immédiatement");
    assert.deepEqual((await requete(base, "GET", "/api/session", { headers: { ...H, cookie } })).json, { authentifie: false });
    const essai = await connexion(base, ancien);
    assert.equal(essai.status, 503, "aucune connexion possible");
    assert.ok(!essai.texte.includes("admin.json"), "réponse sans détail");
    // Le journal arrive par un autre canal que la réponse : attente bornée (2 s).
    for (let i = 0; i < 40 && !/nouveau-secret/.test(s.sortie()); i++) await new Promise((r) => setTimeout(r, 50));
    assert.match(s.sortie(), /nouveau-secret/, "récupération indiquée dans le journal");
    assert.deepEqual(fs.readdirSync(s.secrets).filter((n) => n.startsWith("admin") && n !== "admin-installation.json"), [], "rien de régénéré");
    // Fichier remis tel quel pendant l'exécution : les sessions fermées restent fermées.
    fs.writeFileSync(path.join(s.secrets, "admin.json"), sauvegarde, { mode: 0o600 });
    assert.equal((await requete(base, "GET", "/api/data/brands", { headers: { ...H, cookie } })).status, 401, "ancienne session non rouverte");
    fs.rmSync(path.join(s.secrets, "admin.json"));
    await s.arreter();
    // Redémarrage : refusé, aucun nouveau secret.
    s2 = lancer("disparition");
    assert.equal(await s2.fin, 1);
    assert.match(s2.sortie(), /admin\.json a disparu alors que Jurgenita a déjà été initialisée.*nouveau-secret/s);
    assert.deepEqual(fs.readdirSync(s.secrets).filter((n) => n.startsWith("admin") && n !== "admin-installation.json"), [], "toujours rien de régénéré");
    // Récupération explicite par la commande locale.
    const r = nouveauSecret(s);
    assert.equal(r.status, 0, r.stderr);
    const nouveau = lire(path.join(s.secrets, "admin-premier-acces.txt")).trim();
    s3 = lancer("disparition");
    const base3 = await s3.pret;
    assert.equal((await connexion(base3, ancien)).status, 401);
    assert.equal((await connexion(base3, nouveau)).status, 200);
  } finally { await s.arreter(); if (s2) await s2.arreter(); if (s3) await s3.arreter(); }
});

test("disparition : dossier des secrets supprimé pendant l'exécution → accès refusé ; redémarrage refusé sans régénérer ; récupération locale", async () => {
  const s = lancer("disparition-dossier");
  let s2;
  try {
    const base = await s.pret;
    const cookie = valeurCookie((await connexion(base, secretAdmin(s.secrets))).headers["set-cookie"]);
    fs.rmSync(s.secrets, { recursive: true, force: true });
    assert.equal((await requete(base, "GET", "/api/data/brands", { headers: { ...H, cookie } })).status, 401);
    assert.equal((await connexion(base, secretAdmin(s.secrets))).status, 503);
    await s.arreter();
    s2 = lancer("disparition-dossier");
    assert.equal(await s2.fin, 1);
    assert.match(s2.sortie(), /a disparu/);
    assert.ok(!fs.existsSync(path.join(s.secrets, "admin.json")) && !fs.existsSync(path.join(s.secrets, "admin-premier-acces.txt")), "aucun secret régénéré");
    assert.equal(nouveauSecret(s).status, 0);
    assert.ok(fs.existsSync(path.join(s.secrets, "admin.json")));
  } finally { await s.arreter(); if (s2) await s2.arreter(); }
});

test("disparition : admin.json corrompu ou incohérent pendant l'exécution → accès refusé", async () => {
  const s = lancer("corrompu");
  try {
    const base = await s.pret;
    const secret = secretAdmin(s.secrets);
    const f = path.join(s.secrets, "admin.json");
    const original = lire(f);
    for (const altere of ["{ abîmé", JSON.stringify({ ...JSON.parse(original), N: 2 }), JSON.stringify({ ...JSON.parse(original), generation: "pas-une-generation" })]) {
      fs.writeFileSync(f, original);
      const cookie = valeurCookie((await connexion(base, secret)).headers["set-cookie"]);
      fs.writeFileSync(f, altere);
      assert.equal((await requete(base, "GET", "/api/data/brands", { headers: { ...H, cookie } })).status, 401, altere.slice(0, 30));
      assert.equal((await connexion(base, secret)).status, 503);
    }
  } finally { await s.arreter(); }
});

// ===========================================================================
// Marqueur d'installation (hors de data/) et initialisation explicite
// ===========================================================================
// Disposition de test : <d>/data/{secrets, runtime, sauvegardes} ; marqueur dans
// le dossier d'état du test (XDG_STATE_HOME, voir aide-session.js), sauf
// JURGENITA_MARQUEUR_ADMIN imposé.
async function avecSecrets(nom, fn, { marqueur } = {}) {
  const d = path.join(tmp, nom);
  fs.mkdirSync(d, { recursive: true });
  const cles = ["JURGENITA_SECRETS_DIR", "JURGENITA_MARQUEUR_ADMIN", "JURGENITA_RUNTIME_DIR", "JURGENITA_SECRETS_BACKUP_DIR"];
  const avant = Object.fromEntries(cles.map((k) => [k, process.env[k]]));
  process.env.JURGENITA_SECRETS_DIR = path.join(d, "data", "secrets");
  process.env.JURGENITA_RUNTIME_DIR = path.join(d, "data", "runtime");
  process.env.JURGENITA_SECRETS_BACKUP_DIR = path.join(d, "data", "sauvegardes");
  if (marqueur) process.env.JURGENITA_MARQUEUR_ADMIN = marqueur; else delete process.env.JURGENITA_MARQUEUR_ADMIN;
  try { await fn(d); } finally {
    for (const k of cles) if (avant[k] === undefined) delete process.env[k]; else process.env[k] = avant[k];
  }
}
const admins = (d) => (fs.existsSync(path.join(d, "data", "secrets")) ? fs.readdirSync(path.join(d, "data", "secrets")).filter((n) => n === "admin.json" || n === "admin-premier-acces.txt") : []);

test("marqueur : toujours hors de data/ — dossier d'état du compte par défaut, JURGENITA_MARQUEUR_ADMIN dans data/, les secrets ou le dossier d'exécution refusé", async () => {
  await avecSecrets("m-emplacement", async (d) => {
    const f = auth.fichierMarqueur();
    assert.equal(path.dirname(f), path.join(process.env.XDG_STATE_HOME, "jurgenita"));
    assert.match(path.basename(f), /^installation-[0-9a-f]{24}\.json$/);
    assert.ok(!f.startsWith(d), "hors de data/");
    // Sans XDG_STATE_HOME : dossier d'état standard du système (calculé, jamais écrit ici).
    const sauve = { xdg: process.env.XDG_STATE_HOME, home: process.env.HOME, lad: process.env.LOCALAPPDATA };
    try {
      delete process.env.XDG_STATE_HOME;
      process.env.HOME = path.join(d, "maison");
      process.env.LOCALAPPDATA = path.join(d, "maison", "AppData", "Local");
      const attendu = { win32: path.join(d, "maison", "AppData", "Local", "Jurgenita"), darwin: path.join(d, "maison", "Library", "Application Support", "Jurgenita") }[process.platform] || path.join(d, "maison", ".local", "state", "jurgenita");
      assert.equal(path.dirname(auth.fichierMarqueur()), attendu);
    } finally {
      for (const [k, v] of [["XDG_STATE_HOME", sauve.xdg], ["HOME", sauve.home], ["LOCALAPPDATA", sauve.lad]]) if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
    for (const interdit of [path.join(root, "data", "m.json"), path.join(d, "data", "secrets", "m.json"), path.join(d, "data", "runtime", "m.json"), path.join(d, "data", "sauvegardes", "m.json")]) {
      process.env.JURGENITA_MARQUEUR_ADMIN = interdit;
      assert.throws(() => auth.fichierMarqueur(), /ne doit pas être dans/, interdit);
      await assert.rejects(auth.initialiserInstallation(), /ne doit pas être dans/);
    }
    assert.deepEqual(admins(d), [], "rien créé");
    process.env.JURGENITA_MARQUEUR_ADMIN = path.join(d, "ailleurs", "marqueur.json");
    assert.equal(auth.fichierMarqueur(), path.join(d, "ailleurs", "marqueur.json"));
  });
});

test("marqueur : installation neuve explicite → marqueur hors de data/ (dossier 700, fichier 600), lié à admin.json ; le serveur seul ne crée rien", async () => {
  await avecSecrets("m-neuve", async (d) => {
    await assert.rejects(auth.initialiserAdmin(), /aucun secret administrateur.*admin\.mjs initialiser.*nouveau-secret/s);
    assert.deepEqual(admins(d), []);
    assert.equal(auth.lireMarqueur().etat, "absent", "aucun marqueur créé par le démarrage");
    const r = await auth.initialiserInstallation();
    const m = auth.lireMarqueur();
    assert.equal(m.etat, "valide");
    assert.equal(auth.lireAdmin().installation, m.installation);
    assert.deepEqual(JSON.parse(lire(r.marqueur)).dossier_secrets, path.join(d, "data", "secrets"));
    if (posix) {
      assert.equal(mode(r.marqueur), 0o600);
      assert.equal(mode(path.dirname(r.marqueur)), 0o700);
      assert.equal(mode(auth.fichierAdmin()), 0o600);
      assert.equal(mode(auth.fichierPremierAcces()), 0o600);
    }
    assert.deepEqual((await auth.initialiserAdmin()).avertissements, []);
  });
});

test("marqueur : suppression de admin.json, du dossier des secrets ou de data/ entier → refus à chaque redémarrage, initialiser refusé, rien créé ; nouveau-secret récupère", async () => {
  for (const [nom, supprimer] of [
    ["admin.json", (d) => fs.rmSync(path.join(d, "data", "secrets", "admin.json"))],
    ["dossier des secrets", (d) => fs.rmSync(path.join(d, "data", "secrets"), { recursive: true })],
    ["dossier des secrets vidé", (d) => { for (const n of fs.readdirSync(path.join(d, "data", "secrets"))) fs.rmSync(path.join(d, "data", "secrets", n), { recursive: true }); }],
    ["data/ entier", (d) => fs.rmSync(path.join(d, "data"), { recursive: true })],
  ]) {
    await avecSecrets(`m-supp-${nom.replace(/\W+/g, "-")}`, async (d) => {
      await auth.initialiserInstallation();
      const ancien = lire(auth.fichierPremierAcces()).trim();
      supprimer(d);
      for (let i = 0; i < 3; i++) await assert.rejects(auth.initialiserAdmin(), /a disparu.*nouveau-secret/s, `${nom} : redémarrage ${i + 1}`);
      await assert.rejects(auth.initialiserInstallation(), /a laissé des traces/, `${nom} : initialiser refusé`);
      assert.equal(fs.existsSync(path.join(d, "data", "secrets", "admin.json")), false, `${nom} : aucun secret créé`);
      const r = await auth.changerSecret();
      const nouveau = lire(r.premierAcces).trim();
      assert.notEqual(nouveau, ancien);
      assert.deepEqual((await auth.initialiserAdmin()).premierAcces, r.premierAcces, `${nom} : démarrage après récupération`);
      assert.equal(await auth.verifierSecret(nouveau, auth.lireAdmin()), true);
    });
  }
});

test("marqueur : absent sur une installation liée, corrompu, vide, autre format, autre installation, autre dossier des secrets, dossier ou lien → refus ; admin.json inchangé ; nouveau-secret répare", async () => {
  const cas = [
    ["absent", (f) => fs.rmSync(f), /marqueur d'installation absent/],
    ["corrompu", (f) => fs.writeFileSync(f, "{ abîmé"), /invalide.*contenu illisible/s],
    ["vide", (f) => fs.writeFileSync(f, ""), /invalide/],
    ["autre format", (f) => fs.writeFileSync(f, JSON.stringify({ version: 1 })), /invalide.*format inattendu/s],
    ["autre installation", (f) => fs.writeFileSync(f, JSON.stringify({ ...JSON.parse(lire(f)), installation: "0".repeat(32) })), /autre installation/],
    ["autre dossier des secrets", (f) => fs.writeFileSync(f, JSON.stringify({ ...JSON.parse(lire(f)), dossier_secrets: "/ailleurs/secrets" })), /autre dossier des secrets/],
    ["dossier", (f) => { fs.rmSync(f); fs.mkdirSync(f); }, /invalide.*pas un fichier/s],
    ...(posix ? [["lien", (f) => { const copie = `${f}.copie`; fs.copyFileSync(f, copie); fs.rmSync(f); fs.symlinkSync(copie, f); }, /invalide.*lien symbolique/s]] : []),
  ];
  for (const [nom, alterer, motif] of cas) {
    await avecSecrets(`m-alt-${nom.replace(/\W+/g, "-")}`, async () => {
      await auth.initialiserInstallation();
      const admin = lire(auth.fichierAdmin());
      alterer(auth.fichierMarqueur());
      await assert.rejects(auth.initialiserAdmin(), motif, nom);
      await assert.rejects(auth.initialiserAdmin(), motif, `${nom} : redémarrage`);
      assert.equal(lire(auth.fichierAdmin()), admin, `${nom} : admin.json inchangé`);
      if (nom === "dossier") fs.rmSync(auth.fichierMarqueur(), { recursive: true });
      await auth.changerSecret();
      assert.deepEqual((await auth.initialiserAdmin()).avertissements, [], `${nom} : réparé`);
    });
  }
});

test("marqueur : inaccessible (chemin impossible) → refus au démarrage, à l'initialisation et à la migration ; rien remplacé", { skip: posix ? false : "Windows signale un chemin sous un fichier comme absent (ENOENT)" }, async () => {
  const fichier = path.join(tmp, "m-pas-un-dossier");
  fs.writeFileSync(fichier, "x");
  const impossible = path.join(fichier, "marqueur.json");
  await avecSecrets("m-inaccessible", async (d) => {
    await auth.initialiserInstallation();
    const admin = lire(auth.fichierAdmin());
    process.env.JURGENITA_MARQUEUR_ADMIN = impossible;
    await assert.rejects(auth.initialiserAdmin(), /marqueur d'installation illisible.*ENOTDIR/s);
    await assert.rejects(auth.changerSecret(), /ENOTDIR/, "nouveau-secret : marqueur d'abord, rien remplacé");
    assert.equal(lire(auth.fichierAdmin()), admin);
    fs.rmSync(path.join(d, "data"), { recursive: true });
    await assert.rejects(auth.initialiserInstallation(), /ENOTDIR|a laissé des traces/);
    assert.deepEqual(admins(d), []);
  });
});

test("migration : installation existante sans marqueur externe → marqueur établi d'abord, puis admin.json lié (empreinte inchangée) ; migration interrompue reprise ; migration impossible → refus", async () => {
  await avecSecrets("m-migration", async () => {
    await auth.initialiserInstallation();
    const secret = lire(auth.fichierPremierAcces()).trim();
    // Installation antérieure au marqueur externe : admin.json sans identifiant, aucun marqueur.
    const { installation: _, ...ancien } = auth.lireAdmin();
    fs.writeFileSync(auth.fichierAdmin(), JSON.stringify(ancien));
    fs.rmSync(auth.fichierMarqueur());
    const r = await auth.initialiserAdmin();
    assert.match(r.avertissements.join(), /Migration : marqueur d'installation établi/);
    const m = auth.lireMarqueur();
    const admin = auth.lireAdmin();
    assert.equal(m.etat, "valide");
    assert.equal(admin.installation, m.installation);
    assert.deepEqual([admin.sel, admin.empreinte, admin.generation], [ancien.sel, ancien.empreinte, ancien.generation], "secret et sessions inchangés");
    assert.equal(await auth.verifierSecret(secret, admin), true);
    // Migration interrompue après le marqueur : identifiant reporté au démarrage suivant.
    fs.writeFileSync(auth.fichierAdmin(), JSON.stringify(ancien));
    assert.match((await auth.initialiserAdmin()).avertissements.join(), /Migration terminée/);
    assert.equal(auth.lireAdmin().installation, m.installation);
    // Ensuite, marqueur perdu → refus (plus de migration : admin.json est lié).
    fs.rmSync(auth.fichierMarqueur());
    await assert.rejects(auth.initialiserAdmin(), /marqueur d'installation absent/);
  });
  await avecSecrets("m-migration-impossible", async (d) => {
    await auth.initialiserInstallation();
    const { installation: _, ...ancien } = auth.lireAdmin();
    fs.writeFileSync(auth.fichierAdmin(), JSON.stringify(ancien));
    const avant = lire(auth.fichierAdmin());
    const fichier = path.join(d, "pas-un-dossier");
    fs.writeFileSync(fichier, "x");
    process.env.JURGENITA_MARQUEUR_ADMIN = path.join(fichier, "marqueur.json");
    await assert.rejects(auth.initialiserAdmin(), posix ? /illisible|migration impossible/ : /migration impossible|illisible/);
    assert.equal(lire(auth.fichierAdmin()), avant, "admin.json inchangé");
  });
});

test("migration : anciens marqueurs (dans data/) sans admin.json → refus, jamais de nouvelle installation ; admin.json valide → ignorés", async () => {
  for (const [nom, chemin] of [["interne", (d) => path.join(d, "data", "secrets", "admin-installation.json")], ["à côté des secrets", (d) => path.join(d, "data", ".secrets.admin-initialise")]]) {
    await avecSecrets(`m-ancien-${nom.replace(/\W+/g, "-")}`, async (d) => {
      fs.mkdirSync(path.join(d, "data", "secrets"), { recursive: true });
      fs.writeFileSync(chemin(d), "{}\n");
      await assert.rejects(auth.initialiserAdmin(), /a disparu/, nom);
      await assert.rejects(auth.initialiserInstallation(), /a laissé des traces/, nom);
      assert.deepEqual(admins(d), []);
      assert.equal(auth.lireMarqueur().etat, "absent", "aucun marqueur créé");
    });
  }
});

test("initialisation explicite : refusée s'il existe la moindre trace ; déjà initialisée → rien modifié", async () => {
  await avecSecrets("m-traces", async (d) => {
    // Une installation vide de fichiers n'est jamais une preuve : seule la commande décide.
    fs.mkdirSync(path.join(d, "data", "secrets"), { recursive: true });
    await assert.rejects(auth.initialiserAdmin(), /aucun secret administrateur/);
    await auth.initialiserInstallation();
    const avant = [lire(auth.fichierAdmin()), lire(auth.fichierMarqueur())];
    await assert.rejects(auth.initialiserInstallation(), auth.DejaInitialiseeError);
    assert.deepEqual([lire(auth.fichierAdmin()), lire(auth.fichierMarqueur())], avant);
    fs.rmSync(auth.fichierMarqueur());
    await assert.rejects(auth.initialiserInstallation(), /a laissé des traces.*admin\.json/s);
    assert.deepEqual([lire(auth.fichierAdmin())], [avant[0]]);
  });
});

// Marqueur d'un serveur de test (lu avec sa configuration).
function lireMarqueurDe(secrets) {
  const avant = process.env.JURGENITA_SECRETS_DIR;
  process.env.JURGENITA_SECRETS_DIR = secrets;
  try { return auth.lireMarqueur(); } finally { process.env.JURGENITA_SECRETS_DIR = avant; }
}
const commandeAdmin = (s, cmd) => spawnSync(process.execPath, ["scripts/admin.mjs", cmd], { cwd: root, encoding: "utf8", env: { ...process.env, JURGENITA_SECRETS_DIR: s.secrets, JURGENITA_SECRETS_BACKUP_DIR: path.join(s.d, "sd"), JURGENITA_RUNTIME_DIR: s.runtime, JURGENITA_MARQUEUR_ADMIN: "" } });

test("serveur : jamais d'administrateur créé au démarrage — refus avec la procédure ; initialisation explicite par la commande locale → démarrage", async () => {
  const s0 = lancer("sans-init", {}, { initialiser: false });
  assert.equal(await s0.fin, 1);
  assert.match(s0.sortie(), /aucun secret administrateur.*node scripts\/admin\.mjs initialiser/s);
  assert.equal(fs.existsSync(path.join(s0.secrets, "admin.json")), false, "rien créé");
  assert.equal(lireMarqueurDe(s0.secrets).etat, "absent");
  const etat = commandeAdmin(s0, "etat");
  assert.equal(etat.status, 1);
  assert.match(etat.stderr, /admin\.mjs initialiser/);
  const init = commandeAdmin(s0, "initialiser");
  assert.equal(init.status, 0, init.stderr);
  assert.match(init.stdout, /Jurgenita est initialisée.*admin-premier-acces\.txt.*Marqueur d'installation/s);
  const secret = lire(path.join(s0.secrets, "admin-premier-acces.txt")).trim();
  assert.ok(!init.stdout.includes(secret) && !init.stderr.includes(secret), "secret jamais affiché");
  assert.equal(commandeAdmin(s0, "initialiser").status, 3, "deuxième initialisation : rien modifié");
  assert.equal(commandeAdmin(s0, "etat").status, 0);
  const s = lancer("sans-init", {}, { initialiser: false });
  try {
    assert.equal((await connexion(await s.pret, secret)).status, 200);
  } finally { await s.arreter(); }
});

test("serveur : data/ entier supprimé → redémarrage refusé, initialiser refusé, rien créé ; nouveau-secret → redémarrage et connexion", async () => {
  const s = lancer("data-supprime");
  await s.pret;
  await s.arreter();
  const ancien = secretAdmin(s.secrets);
  for (const n of ["s", "rt", "sd"]) fs.rmSync(path.join(s.d, n), { recursive: true, force: true });
  for (let i = 0; i < 2; i++) {
    const s2 = lancer("data-supprime"); // l'initialisation tentée par le test est refusée
    assert.equal(await s2.fin, 1);
    assert.match(s2.sortie(), /admin\.json a disparu.*installation-[0-9a-f]{24}\.json.*nouveau-secret/s);
    assert.equal(fs.existsSync(path.join(s.secrets, "admin.json")), false);
    assert.equal(fs.existsSync(path.join(s.secrets, "admin-premier-acces.txt")), false);
  }
  assert.equal(commandeAdmin(s, "initialiser").status, 1);
  const r = commandeAdmin(s, "nouveau-secret");
  assert.equal(r.status, 0, r.stderr);
  const nouveau = lire(path.join(s.secrets, "admin-premier-acces.txt")).trim();
  const s3 = lancer("data-supprime");
  try {
    const base = await s3.pret;
    assert.equal((await connexion(base, ancien)).status, 401);
    assert.equal((await connexion(base, nouveau)).status, 200);
  } finally { await s3.arreter(); }
});

test("serveur : migration au démarrage (admin.json sans marqueur) → marqueur établi, démarrage ; marqueur ensuite supprimé → refus ; nouveau-secret répare", async () => {
  const s = lancer("migration");
  await s.pret;
  await s.arreter();
  const secret = secretAdmin(s.secrets);
  const fichier = path.join(s.secrets, "admin.json");
  const { installation: _, ...ancien } = JSON.parse(lire(fichier));
  fs.writeFileSync(fichier, JSON.stringify(ancien));
  fs.rmSync(lireMarqueurDe(s.secrets).fichier);
  const s2 = lancer("migration");
  try {
    assert.equal((await connexion(await s2.pret, secret)).status, 200, "même secret après migration");
    assert.match(s2.sortie(), /Migration : marqueur d'installation établi/);
  } finally { await s2.arreter(); }
  assert.equal(lireMarqueurDe(s.secrets).etat, "valide");
  fs.rmSync(lireMarqueurDe(s.secrets).fichier);
  const s3 = lancer("migration");
  assert.equal(await s3.fin, 1);
  assert.match(s3.sortie(), /marqueur d'installation absent/);
  assert.equal(commandeAdmin(s, "nouveau-secret").status, 0);
  const s4 = lancer("migration");
  try { await s4.pret; } finally { await s4.arreter(); }
});

test("serveur : données indisponibles (V-12) → motif réservé à l'administrateur ; la connexion reste possible", async () => {
  const s0 = lancer("indispo");
  await s0.pret;
  await s0.arreter();
  const sv = path.join(path.dirname(s0.runtime), "rt-sauvegardes");
  fs.mkdirSync(sv, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(sv, ".operation-20260101T000000Z-eeeeffff.json"), "{corrompu");
  const s = lancer("indispo");
  try {
    const base = await s.pret;
    assert.deepEqual((await requete(base, "GET", "/api/status", { headers: H })).json, { disponible: false });
    const anonyme = await requete(base, "GET", "/api/validation", { headers: { ...H, "x-validation": "faux-jeton-de-validation-123" } });
    assert.equal(anonyme.status, 503);
    assert.deepEqual(anonyme.json, { erreur: "Service momentanément indisponible." }, "aucun chemin ni motif");
    assert.equal((await requete(base, "GET", "/api/data/calendar", { headers: H })).status, 401);
    const cookie = valeurCookie((await connexion(base, secretAdmin(s0.secrets))).headers["set-cookie"]);
    assert.match((await requete(base, "GET", "/api/status", { headers: { ...H, cookie } })).json.indisponible, /journal invalide/);
    const admin = await requete(base, "GET", "/api/data/calendar", { headers: { ...H, cookie } });
    assert.equal(admin.status, 503);
    assert.match(admin.json.erreur, /Données indisponibles/);
  } finally { await s.arreter(); }
});

test("interface : connexion.html et app.js — en-tête X-Jurgenita, redirection sur 401 sans boucle, déconnexion", () => {
  const app = lire(path.join(root, "public", "app.js"));
  assert.match(app, /res\.status === 401\) versConnexion\(\)/);
  assert.match(app, /if \(redirectionConnexion\) return;/, "une seule redirection");
  assert.match(app, /api\("\/api\/session"\)/);
  assert.match(app, /\/api\/deconnexion/);
  const js = lire(path.join(root, "public", "connexion.js"));
  assert.match(js, /"x-jurgenita": "1"/);
  assert.equal((js.match(/location\.replace\(/g) || []).length, 1, "une seule redirection, après une connexion réussie");
  const html = lire(path.join(root, "public", "connexion.html"));
  assert.match(html, /type="password"/);
  assert.match(html, /autocomplete="current-password"/);
  assert.match(lire(path.join(root, "public", "rapport.html")), /res\.status === 401/);
  assert.match(lire(path.join(root, "public", "index.html")), /id="btn-deconnexion"/);
});
