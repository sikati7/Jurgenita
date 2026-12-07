// Sous-étape 2b.4 : protection des dossiers de secrets.
//
// Trois familles de tests :
// - PORTABLES (toutes plateformes) : logique Linux, macOS et Windows sur des
//   données simulées (vue de fichiers, annuaires, ACL, modèle d'ACL Windows en
//   mémoire pour l'ordre des opérations et de la restauration) ;
// - Linux et macOS RÉELS : vrais droits, vrais dossiers temporaires ;
// - macOS SEUL : ACL étendues réelles.
// Les vraies ACL NTFS sont testées dans windows.test.js. Chaque test distingue
// les situations sûres, incertaines et dangereuses.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { ouvrirSession, lancerServeur, initialiserPourTest } from "./aide-session.js";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { fileURLToPath, pathToFileURL } from "node:url";
import * as sd from "../src/secret-dir.js";
import * as win from "../src/secret-dir-windows.js";
import * as af from "../src/atomic-file.js";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const srcUrl = (...parts) => pathToFileURL(path.join(root, "src", ...parts)).href;
const posix = process.platform !== "win32";
const estRoot = posix && process.getuid() === 0;
const surPosix = { skip: posix ? false : "réservé à Linux et macOS" };
const surPosixNonRoot = { skip: !posix ? "réservé à Linux et macOS" : estRoot ? "en root, les droits ne s'appliquent pas" : false };
const surPosixRoot = { skip: estRoot ? false : "nécessite root (propriétaire différent réel)" };
const surMac = { skip: process.platform === "darwin" ? false : "réservé à macOS" };
const dossiers = [];
after(() => dossiers.forEach((d) => { spawnSync(posix ? "chmod" : "cmd", posix ? ["-R", "u+rwx", d] : ["/c", "rem"]); fs.rmSync(d, { recursive: true, force: true }); }));
function base(nom) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), `jurgenita-2b4-${nom}-`));
  dossiers.push(d);
  return d;
}
const mode = (p) => fs.lstatSync(p).mode & 0o7777;
const empreinte = (p) => createHash("sha256").update(fs.readFileSync(p)).digest("hex");
const niveaux = (ps) => [...new Set(ps.map((p) => p.niveau))].sort();

// ===========================================================================
// PORTABLES
// ===========================================================================

test("mode de protection : corriger par défaut, verifier, valeur inconnue = vérification", () => {
  const avant = process.env.JURGENITA_SECRETS_PERMISSIONS;
  try {
    for (const [v, attendu] of [[undefined, { mode: "corriger" }], ["corriger", { mode: "corriger" }], ["verifier", { mode: "verifier" }], ["VERIFIER", { mode: "verifier" }], ["oui", { mode: "verifier", inconnu: "oui" }]]) {
      if (v === undefined) delete process.env.JURGENITA_SECRETS_PERMISSIONS; else process.env.JURGENITA_SECRETS_PERMISSIONS = v;
      assert.deepEqual(sd.modeProtection(), attendu, String(v));
    }
  } finally {
    if (avant === undefined) delete process.env.JURGENITA_SECRETS_PERMISSIONS; else process.env.JURGENITA_SECRETS_PERMISSIONS = avant;
  }
});

test("chemins centralisés : marques, sources et google.js visent le même dossier ; sauvegardes à côté, jamais dedans", () => {
  const b = base("chemins");
  const secrets = path.join(b, "data", "secrets");
  fs.mkdirSync(secrets, { recursive: true });
  fs.writeFileSync(path.join(secrets, "google-token.json"), JSON.stringify({ refresh_token: "1//valeur-factice-de-test", scope: "" }));
  const script = `
    const sd = await import(${JSON.stringify(srcUrl("secret-dir.js"))});
    const sources = await import(${JSON.stringify(srcUrl("sources.js"))});
    const google = await import(${JSON.stringify(srcUrl("connectors", "google.js"))});
    process.stdout.write(JSON.stringify({ racine: sd.secretsRoot(), marques: sd.brandsDir(), jeton: sd.googleTokenFile(), sauvegardes: sd.backupsDir(), googleConnecte: google.connected(), sourcesConnecte: sources.googleState().connecte }));`;
  const run = spawnSync(process.execPath, ["--input-type=module", "-e", script], {
    encoding: "utf8", cwd: root,
    env: { ...process.env, JURGENITA_SECRETS_DIR: secrets, JURGENITA_RUNTIME_DIR: path.join(b, "rt"), GOOGLE_CLIENT_ID: "faux", GOOGLE_CLIENT_SECRET: "faux" },
  });
  assert.equal(run.status, 0, run.stderr);
  const r = JSON.parse(run.stdout);
  assert.equal(r.racine, secrets);
  assert.equal(r.marques, path.join(secrets, "brands"));
  assert.equal(r.jeton, path.join(secrets, "google-token.json"));
  assert.equal(r.sauvegardes, path.join(b, "data", sd.NOM_SAUVEGARDES), "à côté du dossier des secrets");
  assert.equal(r.googleConnecte, true, "google.js lit le jeton au même endroit");
  assert.equal(r.sourcesConnecte, true, "sources.js lit le jeton au même endroit");
});

test("configuration : un dossier des sauvegardes placé dans le dossier des secrets interrompt tout (aucune écriture)", async () => {
  const b = base("config");
  const secrets = path.join(b, "secrets");
  fs.mkdirSync(secrets, { mode: 0o755 });
  const avant = { ...process.env };
  process.env.JURGENITA_SECRETS_DIR = secrets;
  process.env.JURGENITA_SECRETS_BACKUP_DIR = path.join(secrets, "sauvegardes");
  try {
    const r = await sd.ensureSecretsDir();
    assert.equal(r.etat, "correction_interrompue");
    assert.ok(r.problemes.some((p) => p.code === "configuration"));
    assert.equal(r.niveau, "incertain");
    assert.ok(!fs.existsSync(path.join(secrets, "sauvegardes")));
    if (posix) assert.equal(mode(secrets), 0o755, "rien n'a été modifié");
  } finally {
    for (const k of ["JURGENITA_SECRETS_DIR", "JURGENITA_SECRETS_BACKUP_DIR"]) if (avant[k] === undefined) delete process.env[k]; else process.env[k] = avant[k];
  }
});

test("EACCES : refus immédiat sous Linux et macOS, reprises de la 2b.3 inchangées sous Windows et pour EPERM", async () => {
  const refus = () => Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" });
  const lecture = { ...fs, readFileSync: () => { throw refus(); } };
  assert.equal(af.readJsonFile("x.json", { fsImpl: lecture, platform: "linux" }).erreur.diagnostic.categorie, "acces_refuse");
  assert.equal(af.readJsonFile("x.json", { fsImpl: lecture, platform: "darwin" }).erreur.diagnostic.categorie, "acces_refuse");
  assert.equal(af.readJsonFile("x.json", { fsImpl: lecture, platform: "win32" }).erreur.diagnostic.categorie, "verrouille");
  const b = base("eacces");
  const fichier = path.join(b, "kora.json");
  let essais = 0;
  const renommage = (code) => ({ ...fs, promises: { ...fs.promises, rename: async () => { essais++; throw Object.assign(new Error(code), { code }); } } });
  let t0 = Date.now();
  essais = 0;
  await assert.rejects(af.writeJsonAtomicAsync(fichier, { v: 1 }, { fsImpl: renommage("EACCES"), platform: "linux", budgetMs: 3000 }), (e) => e instanceof af.AccessDeniedError && e.status === 409);
  assert.equal(essais, 1, "aucune reprise : le refus est permanent");
  assert.ok(Date.now() - t0 < 1000, "immédiat");
  t0 = Date.now();
  essais = 0;
  await assert.rejects(af.writeJsonAtomicAsync(fichier, { v: 1 }, { fsImpl: renommage("EACCES"), platform: "win32", budgetMs: 400 }), af.FileBusyError);
  assert.ok(essais > 1 && Date.now() - t0 >= 350, "Windows : reprises de la 2b.3 conservées");
  essais = 0;
  await assert.rejects(af.writeJsonAtomicAsync(fichier, { v: 1 }, { fsImpl: renommage("EPERM"), platform: "linux", budgetMs: 400 }), af.FileBusyError);
  assert.ok(essais > 1, "EPERM : toujours repris (verrou passager possible)");
  assert.deepEqual(af.leftoverTemps(b), []);
});

// --- Linux et macOS, simulés -------------------------------------------------

// Vue de fichiers simulée : { chemin réel: { mode, uid, gid, type: "d"|"f"|"l", cible? } }.
// Comme le vrai système : les liens des composants intermédiaires sont suivis,
// le dernier composant ne l'est pas (lstat).
function vueSimulee(arbre) {
  const reel = (p) => {
    let res = "/";
    for (const m of p.split("/").filter(Boolean)) {
      const c = path.posix.join(res, m);
      const e = arbre[c];
      if (!e) return null;
      res = e.type === "l" ? e.cible : c;
    }
    return res === "/" || arbre[res] ? res : null;
  };
  const entree = (p) => {
    if (p === "/") return arbre["/"];
    const parent = reel(path.posix.dirname(p));
    return parent ? arbre[path.posix.join(parent, path.posix.basename(p))] : undefined;
  };
  return {
    lstat(p) { const e = entree(p); return e ? { mode: e.mode, uid: e.uid, gid: e.gid ?? e.uid, dossier: e.type === "d", fichier: e.type === "f", lien: e.type === "l" } : null; },
    realpath: reel,
    readdir(p) { const r = reel(p); return Object.keys(arbre).filter((k) => k !== r && path.posix.dirname(k) === r).map((k) => path.posix.basename(k)); },
    access() { return true; },
  };
}
const MOI = { uid: 1000, gid: 1000, nom: "moi" };
const ACL_AUCUNE = () => ({ lisible: true, presente: false, entrees: [] });
const GROUPE_SEUL = () => ({ certain: true, autres: [] });
const chaine = (arbre, opts = {}) => sd.analyserChainePosix({ sensible: "/home/moi/projet/data/secrets", vue: vueSimulee(arbre), moi: MOI, groupe: GROUPE_SEUL, acl: ACL_AUCUNE, plateforme: "linux", ...opts });
const arbreSain = () => ({
  "/": { mode: 0o755, uid: 0, type: "d" },
  "/home": { mode: 0o755, uid: 0, type: "d" },
  "/home/moi": { mode: 0o750, uid: 1000, type: "d" },
  "/home/moi/projet": { mode: 0o755, uid: 1000, type: "d" },
  "/home/moi/projet/data": { mode: 0o755, uid: 1000, type: "d" },
  "/home/moi/projet/data/secrets": { mode: 0o700, uid: 1000, type: "d" },
});

test("POSIX (simulé) : resserrement seulement — jamais un droit ajouté", () => {
  const arbre = {
    "/s": { mode: 0o755, uid: 1000, type: "d" },
    "/s/a.json": { mode: 0o644, uid: 1000, type: "f" },
    "/s/b.json": { mode: 0o666, uid: 1000, type: "f" },
    "/s/c.json": { mode: 0o444, uid: 1000, type: "f" },
    "/s/d.json": { mode: 0o600, uid: 1000, type: "f" },
    "/s/e.json": { mode: 0o400, uid: 1000, type: "f" },
    "/s/f": { mode: 0o2775, uid: 1000, type: "d" },
    "/s/g": { mode: 0o555, uid: 1000, type: "d" },
    "/s/h.json": { mode: 0o640, uid: 1000, type: "f" },
  };
  const a = sd.analyserArbrePosix({ racine: "/s", vue: vueSimulee(arbre), moi: MOI, plateforme: "linux", acl: ACL_AUCUNE });
  const plan = Object.fromEntries(a.aCorriger.map((c) => [c.chemin, (c.apres).toString(8)]));
  assert.deepEqual(plan, { "/s": "700", "/s/a.json": "600", "/s/b.json": "600", "/s/c.json": "400", "/s/f": "700", "/s/g": "500", "/s/h.json": "600" });
  for (const c of a.aCorriger) assert.equal(c.apres & ~c.avant, 0, `${c.chemin} : aucun bit ajouté`);
});

test("POSIX (simulé) : propriétaire étranger, lien symbolique, élément inattendu → pas de correction (dangereux / incertain)", () => {
  const a = sd.analyserArbrePosix({ racine: "/s", vue: vueSimulee({ "/s": { mode: 0o755, uid: 1001, type: "d" } }), moi: MOI, plateforme: "linux", acl: ACL_AUCUNE });
  assert.deepEqual(a.aCorriger, []);
  assert.ok(a.problemes.some((p) => p.code === "proprietaire_etranger" && p.niveau === "dangereux" && p.bloquant));
  const l = sd.analyserArbrePosix({ racine: "/s", vue: vueSimulee({ "/s": { mode: 0o777, uid: 1000, type: "l", cible: "/x" }, "/x": { mode: 0o755, uid: 1000, type: "d" } }), moi: MOI, plateforme: "linux", acl: ACL_AUCUNE });
  assert.ok(l.problemes.some((p) => p.code === "lien_symbolique" && p.niveau === "incertain"));
  assert.deepEqual(l.aCorriger, [], "aucune correction à travers un lien");
  // Élément inaccessible : à vous (droits à rendre) ou à un autre compte, root compris (propriété à reprendre).
  for (const [uid, etranger] of [[1000, false], [0, true]]) {
    const v = vueSimulee({ "/s": { mode: 0o000, uid, type: "d" } });
    v.access = () => false;
    const r = sd.analyserArbrePosix({ racine: "/s", vue: v, moi: MOI, plateforme: "linux", acl: ACL_AUCUNE });
    assert.ok(r.problemes.some((p) => p.code === "acces_refuse" && p.acces));
    assert.equal(r.inaccessiblesEtrangers, etranger, `uid ${uid}`);
  }
});

test("POSIX (simulé) : chaîne sûre (dossier personnel)", () => {
  assert.deepEqual(chaine(arbreSain()), []);
});

test("POSIX (simulé) : parent modifiable par tous sans bit sticky → dangereux ; avec bit sticky → sûr", () => {
  const a = arbreSain();
  a["/home/moi/projet"].mode = 0o777;
  const p = chaine(a);
  assert.deepEqual(niveaux(p), ["dangereux"]);
  assert.ok(p.some((x) => x.code === "parent_modifiable_par_tous" && x.message.includes("/home/moi/projet")));
  a["/home/moi/projet"].mode = 0o1777;
  assert.deepEqual(chaine(a), [], "bit sticky : seuls les propriétaires peuvent renommer");
});

test("POSIX (simulé) : bit sticky mais élément ou dossier appartenant à un autre compte → dangereux", () => {
  const a = arbreSain();
  a["/home/moi/projet"].mode = 0o1777;
  a["/home/moi/projet/data"].uid = 1001;
  assert.ok(chaine(a).some((x) => x.code === "parent_proprietaire" && x.niveau === "dangereux"));
  const b = arbreSain();
  b["/home/moi/projet"] = { mode: 0o1777, uid: 1001, type: "d" };
  assert.ok(chaine(b).some((x) => x.code === "parent_proprietaire" && x.message.includes("uid 1001")));
});

test("POSIX (simulé) : parent modifiable par un groupe — seul vous (sûr), autres membres (dangereux), membres inconnus (incertain)", () => {
  const a = arbreSain();
  a["/home/moi/projet/data"].mode = 0o775;
  assert.deepEqual(chaine(a), []);
  const d = chaine(a, { groupe: () => ({ certain: true, autres: ["bob"] }) });
  assert.ok(d.some((x) => x.code === "parent_modifiable_par_groupe" && x.niveau === "dangereux" && x.message.includes("bob")));
  const i = chaine(a, { groupe: () => ({ certain: false, raison: "annuaire passwd non local (sss)" }) });
  assert.deepEqual(niveaux(i), ["incertain"]);
  assert.ok(i.some((x) => x.code === "groupe_incertain"));
});

test("POSIX (simulé) : ACL Linux — illisible (incertain), utilisateur nommé (dangereux), masque sans écriture (sûr)", () => {
  const a = arbreSain();
  a["/home/moi/projet/data"].mode = 0o775;
  assert.deepEqual(niveaux(chaine(a, { acl: () => ({ lisible: false, presente: true, raison: "ACL présente mais getfacl indisponible" }) })), ["incertain"]);
  const nomme = { lisible: true, presente: true, entrees: [{ type: "user", nom: "", droits: "rwx" }, { type: "user", nom: "bob", droits: "rwx" }, { type: "group", nom: "", droits: "r-x" }, { type: "mask", nom: "", droits: "rwx" }, { type: "other", nom: "", droits: "r-x" }] };
  assert.ok(chaine(a, { acl: () => nomme }).some((x) => x.code === "parent_acl" && x.message.includes("bob")));
  const masque = { ...nomme, entrees: nomme.entrees.map((e) => (e.type === "mask" ? { ...e, droits: "r-x" } : e)) };
  assert.deepEqual(chaine(a, { acl: () => masque }), [], "le masque empêche toute écriture des entrées nommées");
});

test("POSIX (simulé) : lien symbolique dans le chemin — évalué dans le dossier qui le contient", () => {
  const a = arbreSain();
  a["/home/moi/lien"] = { mode: 0o777, uid: 1000, type: "l", cible: "/home/moi/projet" };
  const sensible = "/home/moi/lien/data/secrets";
  assert.deepEqual(sd.analyserChainePosix({ sensible, vue: vueSimulee(a), moi: MOI, groupe: GROUPE_SEUL, acl: ACL_AUCUNE, plateforme: "linux" }), []);
  a["/home/moi"].mode = 0o777;
  assert.ok(sd.analyserChainePosix({ sensible, vue: vueSimulee(a), moi: MOI, groupe: GROUPE_SEUL, acl: ACL_AUCUNE, plateforme: "linux" }).some((x) => x.code === "parent_modifiable_par_tous"));
});

test("POSIX (simulé) : ACL macOS — autorisation à un autre compte (dangereux), refus ignoré (sûr), illisible (incertain)", () => {
  const a = arbreSain();
  const mac = (entrees) => () => ({ lisible: true, presente: entrees.length > 0, entrees });
  assert.deepEqual(chaine(a, { plateforme: "darwin", acl: mac([{ principal: "group", nom: "everyone", autoriser: false, droits: ["delete"], heritageSeul: false }]) }), []);
  assert.ok(chaine(a, { plateforme: "darwin", acl: mac([{ principal: "group", nom: "everyone", autoriser: true, droits: ["add_subdirectory"], heritageSeul: false }]) }).some((x) => x.code === "parent_acl" && x.niveau === "dangereux"));
  assert.deepEqual(niveaux(chaine(a, { plateforme: "darwin", acl: () => ({ lisible: false, raison: "ACL illisible" }) })), ["incertain"]);
});

test("annuaires Linux : locaux = certain ; sss/ldap, entrées NIS, userdb = incertain ; membres comptés", () => {
  const fichiers = (nss, groupe = "moi:x:1000:\nprojet:x:2000:moi,bob\n", passwd = "root:x:0:0::/root:/bin/sh\nmoi:x:1000:1000::/home/moi:/bin/sh\nalice:x:1001:2000::/home/alice:/bin/sh\n", userdb = []) => sd.groupesLinux({
    lire: (f) => ({ "/etc/nsswitch.conf": nss, "/etc/group": groupe, "/etc/passwd": passwd })[f] ?? (() => { throw new Error("absent"); })(),
    lister: (d) => (d === "/etc/userdb" ? userdb : (() => { throw new Error("absent"); })()),
  });
  assert.deepEqual(fichiers("passwd: files systemd\ngroup: files systemd\n")(1000, MOI), { certain: true, autres: [] });
  assert.deepEqual(fichiers("passwd: files\ngroup: files\n")(2000, MOI), { certain: true, autres: ["bob", "alice"] });
  assert.equal(fichiers("passwd: files sss\ngroup: files sss\n")(1000, MOI).certain, false);
  assert.equal(fichiers("passwd: compat\ngroup: compat\n", "+@netgroup\n")(1000, MOI).certain, false);
  assert.equal(fichiers("passwd: files systemd\ngroup: files systemd\n", undefined, undefined, ["moi.membership"])(1000, MOI).certain, false);
});

test("annuaires macOS : recherche locale = certain ; Active Directory, LDAP, groupes imbriqués, sortie illisible = incertain", () => {
  const sorties = (recherche, groupe = "name: projet\npassword: *\ngid: 2000\nusers: moi bob\n", fiche = "RecordName: projet\nPrimaryGroupID: 2000\n") => (c, a) => {
    if (c === "dscl" && a[0] === "/Search") return recherche;
    if (c === "dscacheutil") return groupe;
    if (c === "dscl" && a[1] === "-read") return fiche;
    if (c === "dscl" && a[1] === "-list") return "moi 20\nalice 2000\nroot 0\n";
    throw new Error("commande inattendue");
  };
  const g = (...s) => sd.groupesMac({ executer: sorties(...s) })(2000, MOI);
  assert.deepEqual(g("CSPSearchPath: /Local/Default /BSD/local\n"), { certain: true, autres: ["bob", "alice"] });
  assert.equal(g("CSPSearchPath:\n /Local/Default\n /BSD/local\n /Active Directory/EXEMPLE/All Domains\n").certain, false);
  assert.match(g("CSPSearchPath: /Local/Default /LDAPv3/ldap.exemple.fr\n").raison, /LDAPv3/);
  assert.equal(g("CSPSearchPath: /Local/Default\n", undefined, "RecordName: projet\nNestedGroups: ABCDEF01-0000\n").certain, false);
  assert.equal(g("illisible").certain, false);
});

test("outils Linux et macOS : chemin complet quand il existe, PATH en dernier recours", () => {
  assert.equal(sd.outil("ls", (p) => p === "/bin/ls"), "/bin/ls");
  assert.equal(sd.outil("ls", (p) => p === "/usr/bin/ls"), "/usr/bin/ls");
  assert.equal(sd.outil("dscl", (p) => p === "/usr/bin/dscl"), "/usr/bin/dscl");
  assert.equal(sd.outil("ls", () => false), "ls");
  if (process.platform === "darwin") assert.equal(sd.outil("ls"), "/bin/ls", "le ls de macOS, jamais un ls GNU du PATH");
});

test("lecture des ACL : getfacl (Linux) et ls -le (macOS)", () => {
  const linux = sd.aclLinux({ executer: (c) => (c === "ls" ? "drwxrwxr-x+ 2 moi moi 4096 nov. 13 08:00 /p\n" : "user::rwx\nuser:bob:rwx\t#effective:r-x\ngroup::r-x\nmask::r-x\nother::r-x\n") })("/p");
  assert.deepEqual(linux.entrees.find((e) => e.nom === "bob"), { type: "user", nom: "bob", droits: "r-x" }, "droits effectifs (masque) retenus");
  assert.equal(sd.aclLinux({ executer: () => "drwxr-xr-x 2 moi moi 4096 nov. 13 08:00 /p\n" })("/p").presente, false);
  const mac = sd.aclMac({ executer: () => "drwx------+ 3 moi staff 96 13 nov 08:00 /p\n 0: group:everyone deny delete\n 1: user:bob allow list,add_file,file_inherit,only_inherit\n" })("/p");
  assert.equal(mac.entrees.length, 2);
  assert.equal(mac.entrees[1].heritageSeul, true);
  assert.equal(sd.aclMac({ executer: () => "drwx------+ 3 moi staff 96 /p\n 0: ???\n" })("/p").lisible, false);
});

// --- Windows, simulé ---------------------------------------------------------

const U = "S-1-5-21-1111111111-2222222222-3333333333-1001";
const AUTRE = "S-1-5-21-1111111111-2222222222-3333333333-1002";
const { SID, DROIT } = win;
const OI = 1, CI = 2, IO = 8, ID = 0x10;
const jetonSimule = (extra = {}) => ({ utilisateur: U, actifs: [SID.TOUT_LE_MONDE, SID.UTILISATEURS_AUTHENTIFIES, SID.UTILISATEURS], refus: [SID.ADMINISTRATEURS], tous: [SID.TOUT_LE_MONDE, SID.UTILISATEURS_AUTHENTIFIES, SID.UTILISATEURS, SID.ADMINISTRATEURS], certain: true, problemes: [], ...extra });
const ace = (type, sid, masque, drapeaux = 0) => ({ type, sid, masque, drapeaux });
const cible = (u = U) => [ace(0, u, DROIT.CONTROLE_TOTAL, OI | CI), ace(0, SID.SYSTEME, DROIT.CONTROLE_TOTAL, OI | CI), ace(0, SID.ADMINISTRATEURS, DROIT.CONTROLE_TOTAL, OI | CI)];

test("Windows (simulé) : droits effectifs calculés comme Windows", () => {
  const j = jetonSimule();
  const sec = (entrees, proprietaire = AUTRE) => ({ proprietaire, protegee: true, nulle: false, entrees });
  assert.equal(win.droitsEffectifs(sec([ace(0, U, DROIT.CONTROLE_TOTAL)]), j), DROIT.CONTROLE_TOTAL);
  assert.equal(win.droitsEffectifs(sec([ace(1, SID.TOUT_LE_MONDE, DROIT.AJOUT_FICHIER), ace(0, U, DROIT.CONTROLE_TOTAL)]), j) & DROIT.AJOUT_FICHIER, 0, "refus prioritaire");
  assert.equal(win.droitsEffectifs(sec([ace(0, U, DROIT.CONTROLE_TOTAL), ace(1, SID.TOUT_LE_MONDE, DROIT.AJOUT_FICHIER)]), j), DROIT.CONTROLE_TOTAL, "ordre de la liste : déjà accordé");
  assert.equal(win.droitsEffectifs(sec([ace(0, SID.ADMINISTRATEURS, DROIT.CONTROLE_TOTAL)]), j), 0, "Administrateurs réservé au refus : n'accorde rien");
  assert.equal(win.droitsEffectifs(sec([ace(1, SID.ADMINISTRATEURS, DROIT.LECTURE_DONNEES), ace(0, U, DROIT.CONTROLE_TOTAL)]), j) & DROIT.LECTURE_DONNEES, 0, "mais un refus sur Administrateurs s'applique");
  assert.equal(win.droitsEffectifs(sec([], U), j), DROIT.LECTURE_ACL | DROIT.MODIFICATION_ACL, "droits implicites du propriétaire");
  assert.equal(win.droitsEffectifs(sec([ace(0, SID.DROITS_DU_PROPRIETAIRE, DROIT.LECTURE_DONNEES)], U), j), DROIT.LECTURE_DONNEES, "OWNER RIGHTS remplace les droits implicites");
  assert.equal(win.droitsEffectifs(sec([ace(0, U, 0x80000000)]), j), 0x120089, "GENERIC_READ converti");
  assert.equal(win.droitsEffectifs(sec([ace(0, U, DROIT.CONTROLE_TOTAL, IO | OI)]), j), 0, "héritage seulement : ignoré pour l'objet");
  assert.equal(win.droitsEffectifs({ nulle: true }, j), DROIT.CONTROLE_TOTAL, "liste nulle : tout est permis");
});

test("Windows (simulé) : jeton — lectures réunies (certain) ; illisible ou utilisateur différent (incertain)", () => {
  const net = { utilisateur: U, actifs: [SID.TOUT_LE_MONDE, SID.UTILISATEURS], refus: [SID.ADMINISTRATEURS], refusConnu: true };
  const user = `"PC\\moi","${U}"\r\n`;
  const groupes = [`"Tout le monde","Groupe bien connu","${SID.TOUT_LE_MONDE}","Groupe obligatoire, Activé par défaut, Groupe activé"`, `"BUILTIN\\Utilisateurs","Alias","${SID.UTILISATEURS}","Groupe obligatoire"`, `"BUILTIN\\Administrateurs","Alias","${SID.ADMINISTRATEURS}","Groupe utilisé uniquement pour refuser"`, `"Étiquette obligatoire\\Niveau obligatoire moyen","Étiquette","S-1-16-8192",""`, `"AUTORITE NT\\Session","Groupe","S-1-5-5-0-123","Groupe obligatoire"`].join("\r\n");
  const j = win.construireJeton(net, user, groupes);
  assert.equal(j.certain, true, j.problemes.join(";"));
  assert.ok(j.refus.includes(SID.ADMINISTRATEURS));
  assert.ok(!j.tous.includes("S-1-16-8192") && !j.tous.includes("S-1-5-5-0-123"));
  // Groupe lu par .NET mais non affiché par whoami (cas réel : groupe local « Aucun », RID 513) : réuni, pas une incertitude.
  const aucun = "S-1-5-21-1111111111-2222222222-3333333333-513";
  const j2 = win.construireJeton({ ...net, actifs: [...net.actifs, aucun] }, user, groupes);
  assert.equal(j2.certain, true, j2.problemes.join(";"));
  assert.ok(j2.tous.includes(aucun) && j2.actifs.includes(aucun));
  assert.match(j2.notes.join(), /513/);
  assert.equal(win.construireJeton(net, null, groupes).certain, false, "whoami illisible");
  assert.equal(win.construireJeton(net, `"PC\\autre","${AUTRE}"`, groupes).certain, false, "utilisateur différent");
});

test("Windows (simulé) : conformité de la cible (dossier principal protégé, contenu en héritage pur)", () => {
  const j = jetonSimule();
  assert.equal(win.racineConforme({ protegee: true, entrees: cible() }, j), true);
  assert.equal(win.racineConforme({ protegee: false, entrees: cible() }, j), false, "héritage actif");
  assert.equal(win.racineConforme({ protegee: true, entrees: [...cible(), ace(0, SID.UTILISATEURS, 0x1200a9, OI | CI)] }, j), false, "un compte de trop");
  assert.equal(win.racineConforme({ protegee: true, entrees: cible().slice(0, 2) }, j), false, "Administrateurs manquant");
  const herite = cible().map((x) => ({ ...x, drapeaux: ID }));
  assert.equal(win.enfantConforme({ protegee: false, entrees: herite }, j), true);
  assert.equal(win.enfantConforme({ protegee: false, entrees: [...herite, ace(0, SID.TOUT_LE_MONDE, 0x120089)] }, j), false, "entrée explicite");
  assert.equal(win.enfantConforme({ protegee: true, entrees: herite }, j), false, "héritage coupé");
});

// Éléments simulés d'une inspection : chemin → sécurité.
const el = (chemin, securite, extra = {}) => ({ chemin, existe: true, dossier: true, reparse: false, securite: { nulle: false, ...securite }, ...extra });
const parentsSains = () => [
  el("C:\\", { proprietaire: SID.TRUSTED_INSTALLER, protegee: true, entrees: [ace(0, SID.ADMINISTRATEURS, DROIT.CONTROLE_TOTAL, OI | CI), ace(0, SID.SYSTEME, DROIT.CONTROLE_TOTAL, OI | CI), ace(0, SID.UTILISATEURS, 0x1200a9, OI | CI), ace(0, SID.UTILISATEURS_AUTHENTIFIES, 0x1301bf, OI | CI | IO), ace(0, SID.UTILISATEURS_AUTHENTIFIES, 0x4)] }),
  el("C:\\Users", { proprietaire: SID.SYSTEME, protegee: true, entrees: [ace(0, SID.SYSTEME, DROIT.CONTROLE_TOTAL, OI | CI), ace(0, SID.ADMINISTRATEURS, DROIT.CONTROLE_TOTAL, OI | CI), ace(0, SID.UTILISATEURS, 0x1200a9), ace(0, SID.TOUT_LE_MONDE, 0x1200a9)] }),
  el("C:\\Users\\moi", { proprietaire: SID.SYSTEME, protegee: true, entrees: cible() }),
  el("C:\\Users\\moi\\jurgenita", { proprietaire: U, protegee: false, entrees: cible().map((x) => ({ ...x, drapeaux: OI | CI | ID })) }),
  el("C:\\Users\\moi\\jurgenita\\data", { proprietaire: U, protegee: false, entrees: cible().map((x) => ({ ...x, drapeaux: OI | CI | ID })) }),
];
const SENSIBLE = "C:\\Users\\moi\\jurgenita\\data\\secrets";

test("Windows (simulé) : chaîne sûre dans le profil (C:\\ par défaut, C:\\Users, profil protégé)", () => {
  assert.deepEqual(win.analyserChaine({ sensible: SENSIBLE, elements: parentsSains(), jeton: jetonSimule(), noms: {} }), []);
});

test("Windows (simulé) : chaîne dangereuse — DELETE hérité, DELETE_CHILD, WRITE_DAC, WRITE_OWNER, propriétaire non fiable", () => {
  const sous = (modif) => { const e = parentsSains(); modif(e); return win.analyserChaine({ sensible: SENSIBLE, elements: e, jeton: jetonSimule(), noms: {} }); };
  const projets = sous((e) => { e[3].securite.entrees.push(ace(0, SID.UTILISATEURS_AUTHENTIFIES, 0x1301bf, OI | CI | ID)); });
  assert.ok(projets.some((p) => p.code === "parent_droits" && p.message.includes("(hérité)") && p.message.includes("DELETE")));
  const dc = sous((e) => { e[4].securite.entrees.push(ace(0, SID.UTILISATEURS, DROIT.SUPPRESSION_CONTENU)); });
  assert.ok(dc.some((p) => p.code === "parent_suppression_contenu" && p.message.includes("(explicite)")));
  assert.ok(sous((e) => { e[3].securite.entrees.push(ace(0, AUTRE, DROIT.MODIFICATION_ACL)); }).some((p) => p.message.includes("WRITE_DAC")));
  assert.ok(sous((e) => { e[3].securite.entrees.push(ace(0, AUTRE, DROIT.PRISE_PROPRIETE)); }).some((p) => p.message.includes("WRITE_OWNER")));
  assert.ok(sous((e) => { e[3].securite.proprietaire = AUTRE; }).some((p) => p.code === "parent_proprietaire"));
  for (const r of [projets, dc]) assert.deepEqual(niveaux(r), ["dangereux"]);
});

test("Windows (simulé) : chaîne incertaine — jonction, entrée conditionnelle, autorisations illisibles", () => {
  const sous = (modif) => { const e = parentsSains(); modif(e); return win.analyserChaine({ sensible: SENSIBLE, elements: e, jeton: jetonSimule(), noms: {} }); };
  assert.ok(sous((e) => { e[3].reparse = true; }).some((p) => p.code === "chaine_lien" && p.niveau === "incertain"));
  assert.ok(sous((e) => { e[4].securite.entrees.push({ type: 9, drapeaux: 0, masque: 0x1200a9, sid: SID.TOUT_LE_MONDE }); }).some((p) => p.code === "chaine_entree_inconnue"));
  assert.ok(sous((e) => { e[4] = { chemin: e[4].chemin, existe: true, erreur: "UnauthorizedAccessException" }; }).some((p) => p.code === "chaine_illisible"));
  assert.deepEqual(sous((e) => { e[4].securite.entrees.push(ace(0, SID.CREATEUR_PROPRIETAIRE, DROIT.CONTROLE_TOTAL)); }), [], "CREATOR OWNER ne correspond à aucun jeton");
});

test("Windows (simulé) : dossier sensible — toute règle de refus arrête (vous concerne ou non), accès d'autres comptes listés", () => {
  const j = jetonSimule();
  const items = (entreesFichier) => [el(SENSIBLE, { proprietaire: U, protegee: false, entrees: cible().map((x) => ({ ...x, drapeaux: OI | CI | ID })) }), el(`${SENSIBLE}\\brands`, { proprietaire: U, protegee: false, entrees: cible().map((x) => ({ ...x, drapeaux: OI | CI | ID })) }), el(`${SENSIBLE}\\brands\\kora.json`, { proprietaire: U, protegee: false, entrees: entreesFichier }, { dossier: false })];
  const herites = cible().map((x) => ({ ...x, drapeaux: ID }));
  const vous = win.analyserArbre({ racine: SENSIBLE, elements: items([ace(1, SID.UTILISATEURS, DROIT.AJOUT_FICHIER), ...herites]), jeton: j, noms: {} });
  assert.equal(vous.bloquant, true);
  assert.ok(vous.problemes.some((p) => p.code === "regle_de_refus" && p.vous === true));
  const autre = win.analyserArbre({ racine: SENSIBLE, elements: items([ace(1, "S-1-5-32-546", DROIT.LECTURE_DONNEES), ...herites]), jeton: j, noms: {} });
  assert.equal(autre.bloquant, true, "même un refus visant un autre compte arrête la correction");
  assert.ok(autre.problemes.some((p) => p.code === "regle_de_refus" && p.vous === false));
  const conditionnelle = win.analyserArbre({ racine: SENSIBLE, elements: items([{ type: 9, drapeaux: 0, masque: 0x1200a9, sid: SID.TOUT_LE_MONDE }, ...herites]), jeton: j, noms: {} });
  assert.ok(conditionnelle.problemes.some((p) => p.code === "entree_inconnue") && conditionnelle.bloquant);
  const ouvert = win.analyserArbre({ racine: SENSIBLE, elements: items([ace(0, SID.TOUT_LE_MONDE, 0x120089), ...herites]), jeton: j, noms: {} });
  assert.equal(ouvert.bloquant, false);
  assert.ok(ouvert.exposition.some((x) => x.sid === SID.TOUT_LE_MONDE));
  assert.ok(ouvert.aCorriger.includes(`${SENSIBLE}\\brands\\kora.json`));
});

// Modèle d'ACL Windows en mémoire : héritage, opérations, inspections, pannes.
function modeleWindows(initial, jeton) {
  const etat = new Map(Object.entries(initial).map(([k, v]) => [k, structuredClone(v)]));
  const wp = path.win32;
  let reordonner = false;
  let restaure = false;
  const effectives = (p) => {
    const it = etat.get(p);
    const herites = [];
    const parent = wp.dirname(p);
    if (!it.protegee && parent !== p && (etat.has(parent) || it.heritesExternes)) {
      const source = etat.has(parent) ? effectives(parent) : it.heritesExternes;
      for (const a of source) {
        if (a.drapeaux & (it.dossier ? CI : OI)) herites.push({ ...a, drapeaux: (it.dossier ? a.drapeaux & (OI | CI) : 0) | ID });
      }
    }
    // Après une restauration, Windows peut recalculer les entrées héritées dans un autre ordre.
    return [...it.explicites, ...(reordonner && restaure ? herites.reverse() : herites)];
  };
  const securite = (p) => ({ proprietaire: etat.get(p).proprietaire, protegee: etat.get(p).protegee, nulle: false, entrees: effectives(p), sddl: `JSON:${JSON.stringify({ protegee: etat.get(p).protegee, explicites: etat.get(p).explicites })}` });
  const journal = [];
  let panne = () => false;
  const ps = async (nom, env) => {
    if (nom === "inspecter") {
      const e = JSON.parse(env.JG_ENTREE);
      return { ok: true, jeton: { utilisateur: jeton.utilisateur, actifs: jeton.actifs, refus: jeton.refus }, chemins: [], noms: {}, arbres: e.arbres.map((r) => ({ racine: r, volume: { format: "NTFS", type: "Fixed" }, elements: [...etat.keys()].filter((k) => k === r || k.startsWith(`${r}\\`)).map((k) => ({ chemin: k, existe: true, dossier: etat.get(k).dossier, reparse: false, id: `sim:${k}`, securite: securite(k) })) })) };
    }
    const { ops } = JSON.parse(env.JG_OPERATIONS);
    const resultats = [];
    // Interprète un SDDL d'autorisations (cible, héritage pur ou restauration
    // explicite) comme le ferait Windows : état « protégé » + entrées explicites.
    const analyserSddl = (sddl) => {
      const protegee = sddl.startsWith("D:P");
      const explicites = [];
      const re = /\(([AD]);([A-Za-z]*);([^;]+);;;([^)]+)\)/g;
      let m;
      while ((m = re.exec(sddl))) {
        let d = 0;
        if (m[2].includes("OI")) d |= OI;
        if (m[2].includes("CI")) d |= CI;
        if (m[2].includes("IO")) d |= IO;
        explicites.push(ace(m[1] === "A" ? 0 : 1, m[4], m[3] === "FA" ? DROIT.CONTROLE_TOTAL : parseInt(m[3], 16), d));
      }
      return { protegee, explicites };
    };
    for (const op of ops) {
      const genre = op.action === "proprietaire" ? "proprietaire"
        : op.phase === "restauration" ? "restauration"
        : op.sddl === win.SDDL_HERITAGE_SEUL ? "heritage" : "cible";
      journal.push(`${op.action}:${genre}:${op.chemin}`);
      if (panne(op)) { resultats.push({ ok: false, erreur: "PanneSimulee" }); break; }
      const it = etat.get(op.chemin);
      if (op.action === "proprietaire") it.proprietaire = op.sid;
      else { Object.assign(it, analyserSddl(op.sddl)); if (genre === "restauration") restaure = true; }
      resultats.push({ ok: true });
    }
    return { ok: true, resultats };
  };
  const instantane = () => Object.fromEntries([...etat.keys()].map((k) => [k, securite(k)]));
  return { ps, etat, journal, instantane, definirPanne: (f) => { panne = f; }, reordonnerApresRestauration: () => { reordonner = true; } };
}
const FS_NUL = { readdirSync: () => [], readFileSync: () => "", openSync: () => 1, closeSync: () => {}, unlinkSync: () => {} };
function scenarioWindows() {
  const j = jetonSimule();
  const R = "C:\\Users\\moi\\jurgenita\\data\\secrets";
  const externes = [...cible().map((x) => ({ ...x, drapeaux: OI | CI })), ace(0, SID.UTILISATEURS, 0x1200a9, OI | CI)];
  const m = modeleWindows({
    [R]: { dossier: true, proprietaire: U, protegee: false, explicites: [ace(0, SID.TOUT_LE_MONDE, 0x120089, OI | CI)], heritesExternes: externes },
    [`${R}\\brands`]: { dossier: true, proprietaire: AUTRE, protegee: true, explicites: [ace(0, U, DROIT.CONTROLE_TOTAL, OI | CI), ace(0, AUTRE, DROIT.CONTROLE_TOTAL, OI | CI)] },
    [`${R}\\brands\\kora.json`]: { dossier: false, proprietaire: U, protegee: false, explicites: [ace(0, "S-1-5-32-546", 0x120089)] },
    [`${R}\\google-token.json`]: { dossier: false, proprietaire: U, protegee: false, explicites: [] },
  }, j);
  return { j, R, m };
}
async function elementsDe(m, R) { return (await win.inspecter(m.ps, { arbres: [R] })).arbres[0].elements; }

test("Windows (simulé) : application dans l'ordre (propriétaires, dossier principal, contenu du haut vers le bas) puis vérification", async () => {
  const { j, R, m } = scenarioWindows();
  const r = await win.protegerArbre({ racine: R, elements: await elementsDe(m, R), jeton: j, ps: m.ps, fsImpl: FS_NUL });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.deepEqual(m.journal, [`proprietaire:proprietaire:${R}\\brands`, `dacl:cible:${R}`, `dacl:heritage:${R}\\brands`, `dacl:heritage:${R}\\google-token.json`, `dacl:heritage:${R}\\brands\\kora.json`]);
  const apres = m.instantane();
  assert.equal(win.racineConforme(apres[R], j), true);
  for (const k of Object.keys(apres).filter((k) => k !== R)) assert.equal(win.enfantConforme(apres[k], j), true, k);
});

test("Windows (simulé) : panne après le dossier principal → restauration (contenu d'abord, du plus profond, puis dossier principal) à l'identique", async () => {
  const { j, R, m } = scenarioWindows();
  const origine = m.instantane();
  m.definirPanne((op) => op.chemin === `${R}\\brands\\kora.json` && op.sddl === win.SDDL_HERITAGE_SEUL);
  const r = await win.protegerArbre({ racine: R, elements: await elementsDe(m, R), jeton: j, ps: m.ps, fsImpl: FS_NUL });
  assert.equal(r.ok, false);
  assert.equal(r.restauration.ok, true, JSON.stringify(r.restauration));
  const restaurations = m.journal.slice(m.journal.indexOf(`dacl:heritage:${R}\\brands\\kora.json`) + 1);
  assert.deepEqual(restaurations, [
    `dacl:restauration:${R}\\brands\\kora.json`, // le plus profond d'abord
    `proprietaire:proprietaire:${R}\\brands`, // propriétaire modifié : rétabli avant ses droits
    `dacl:restauration:${R}\\brands`,
    `dacl:restauration:${R}\\google-token.json`,
    `dacl:restauration:${R}`, // dossier principal en dernier
  ]);
  const apres = m.instantane();
  for (const k of Object.keys(origine)) assert.ok(win.memesDroits(apres[k], origine[k]), `${k} restauré à l'identique (entrées héritées comprises)`);
});

test("Windows (simulé) : panne pendant la restauration d'un élément contenu → dossier principal NON restauré, resté protégé", async () => {
  const { j, R, m } = scenarioWindows();
  m.definirPanne((op) => (op.chemin === `${R}\\brands` && op.sddl === win.SDDL_HERITAGE_SEUL) || (op.chemin === `${R}\\brands\\kora.json` && op.phase === "restauration"));
  const r = await win.protegerArbre({ racine: R, elements: await elementsDe(m, R), jeton: j, ps: m.ps, fsImpl: FS_NUL });
  assert.equal(r.ok, false);
  assert.equal(r.restauration.etat, "restauration_partielle");
  assert.ok(!m.journal.includes(`dacl:restauration:${R}`), "le dossier principal n'est pas restauré");
  assert.equal(win.racineConforme(m.instantane()[R], j), true, "il reste protégé : vous gardez l'accès");
});

test("Windows (simulé) : panne pendant la restauration du dossier principal → état critique signalé", async () => {
  const { j, R, m } = scenarioWindows();
  m.definirPanne((op) => (op.chemin === `${R}\\brands\\kora.json` && op.sddl === win.SDDL_HERITAGE_SEUL) || (op.chemin === R && op.phase === "restauration"));
  const r = await win.protegerArbre({ racine: R, elements: await elementsDe(m, R), jeton: j, ps: m.ps, fsImpl: FS_NUL });
  assert.equal(r.restauration.etat, "critique");
});

test("Windows (simulé) : diagnostic en fin de reprise — refus permanent, verrou, incertitude", async () => {
  const j = { utilisateur: U, actifs: [SID.UTILISATEURS], refus: [], refusConnu: true };
  const who = async (a) => (a[0] === "/user" ? `"PC\\moi","${U}"` : `"BUILTIN\\Utilisateurs","Alias","${SID.UTILISATEURS}","x"`);
  const dossier = (entrees) => el("C:\\s\\brands", { proprietaire: SID.SYSTEME, protegee: false, entrees });
  const fichier = el("C:\\s\\brands\\kora.json", { proprietaire: U, protegee: false, entrees: [ace(0, U, DROIT.CONTROLE_TOTAL, ID)] }, { dossier: false });
  const ps = (r) => async () => ({ ok: true, jeton: j, fichier, ...r });
  assert.equal(await win.diagnostiquerAcces("C:\\s\\brands\\kora.json", { ps: ps({ dossier: dossier([ace(1, U, DROIT.AJOUT_FICHIER), ace(0, U, DROIT.CONTROLE_TOTAL, ID)]), ouverture: "ok" }), whoami: who }), "refuse");
  assert.equal(await win.diagnostiquerAcces("C:\\s\\brands\\kora.json", { ps: ps({ dossier: dossier([ace(0, U, DROIT.CONTROLE_TOTAL, ID)]), ouverture: "occupe" }), whoami: who }), "verrou");
  assert.equal(await win.diagnostiquerAcces("C:\\s\\brands\\kora.json", { ps: ps({ dossier: dossier([ace(0, U, DROIT.CONTROLE_TOTAL, ID)]), ouverture: "refuse" }), whoami: who }), "incertain", "calcul et noyau en désaccord");
  assert.equal(await win.diagnostiquerAcces("C:\\x", { ps: async () => ({ ok: false }), whoami: who }), "incertain");
});

test("outils Windows : chemins complets sous SystemRoot, jamais résolus par le PATH", () => {
  const avant = { SystemRoot: process.env.SystemRoot, windir: process.env.windir };
  try {
    process.env.SystemRoot = "D:\\Win";
    assert.equal(win.cheminWhoami(), "D:\\Win\\System32\\whoami.exe");
    assert.equal(win.cheminPowerShell(), "D:\\Win\\System32\\WindowsPowerShell\\v1.0\\powershell.exe");
    delete process.env.SystemRoot;
    delete process.env.windir;
    assert.equal(win.cheminWhoami(), "C:\\Windows\\System32\\whoami.exe");
  } finally {
    for (const [k, v] of Object.entries(avant)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
  }
});

test("scripts PowerShell : aucun guillemet double, aucun accent grave, ASCII, taille compatible avec la ligne de commande", () => {
  for (const [nom, script] of Object.entries(win.SCRIPTS)) {
    assert.equal((script.match(/"/g) || []).length, 0, nom);
    assert.equal((script.match(/`/g) || []).length, 0, nom);
    assert.equal((script.match(/[^\x00-\x7f]/g) || []).length, 0, nom);
    assert.ok(script.length < 16000, nom);
  }
});

test("Windows (simulé) : échec de la sauvegarde → aucune opération appliquée, autorisations inchangées", async () => {
  const { j, R, m } = scenarioWindows();
  const origine = m.instantane();
  const r = await win.protegerArbre({ racine: R, elements: await elementsDe(m, R), jeton: j, ps: m.ps, fsImpl: FS_NUL, sauvegarder: async () => { throw Object.assign(new Error("disque plein"), { code: "ENOSPC" }); } });
  assert.equal(r.ok, false);
  assert.equal(r.etape, "sauvegarde");
  assert.deepEqual(m.journal, [], "aucune opération sur les autorisations");
  const apres = m.instantane();
  for (const k of Object.keys(origine)) assert.ok(win.memesDroits(apres[k], origine[k]), k);
});

test("Windows (simulé) : entrées héritées réordonnées par Windows après restauration → restauration validée, droits effectifs identiques", async () => {
  const { j, R, m } = scenarioWindows();
  const origine = m.instantane();
  m.reordonnerApresRestauration();
  m.definirPanne((op) => op.chemin === `${R}\\brands\\kora.json` && op.sddl === win.SDDL_HERITAGE_SEUL);
  const r = await win.protegerArbre({ racine: R, elements: await elementsDe(m, R), jeton: j, ps: m.ps, fsImpl: FS_NUL });
  assert.equal(r.restauration.etat, "restaure", JSON.stringify(r.restauration));
  const apres = m.instantane();
  const ordre = (sec) => sec.entrees.filter((x) => x.drapeaux & ID).map((x) => x.sid).join(",");
  assert.notEqual(ordre(apres[R]), ordre(origine[R]), "l'ordre des entrées héritées a bien changé");
  for (const k of Object.keys(origine)) {
    assert.ok(win.memesDroits(apres[k], origine[k]), `${k} : mêmes entrées`);
    assert.ok(win.memesDroitsEffectifs(apres[k], origine[k], j), `${k} : mêmes droits effectifs`);
  }
});

test("droits effectifs comparés compte par compte : l'ordre des autorisations n'y change rien, une différence de droits si", () => {
  const herites = [ace(0, U, DROIT.CONTROLE_TOTAL, ID), ace(0, SID.UTILISATEURS, 0x1200a9, ID), ace(0, SID.SYSTEME, DROIT.CONTROLE_TOTAL, ID)];
  const sec = (entrees, proprietaire = U) => ({ proprietaire, protegee: false, nulle: false, entrees });
  const j = jetonSimule();
  assert.ok(win.memesDroitsEffectifs(sec(herites), sec([...herites].reverse()), j), "ordre différent, mêmes droits");
  assert.ok(!win.memesDroitsEffectifs(sec(herites), sec(herites.slice(0, 2)), j), "un compte a perdu ses droits");
  assert.ok(!win.memesDroitsEffectifs(sec(herites), sec([...herites, ace(0, SID.TOUT_LE_MONDE, 0x120089, ID)]), j), "un compte a gagné des droits");
  assert.ok(!win.memesDroitsEffectifs(sec(herites), sec(herites, AUTRE), j), "propriétaire différent : droits implicites différents");
  const refusAvant = [ace(1, U, DROIT.AJOUT_FICHIER), ace(0, U, DROIT.CONTROLE_TOTAL)];
  assert.ok(!win.memesDroitsEffectifs(sec(refusAvant), sec([...refusAvant].reverse()), j), "un refus déplacé après l'autorisation change les droits");
});

test("Windows (simulé) : chaque opération porte l'identité et le type ; identité absente → correction interrompue (point 1)", async () => {
  const { j, R, m } = scenarioWindows();
  const opsVues = [];
  const psEspion = async (nom, env) => { if (nom === "appliquer") opsVues.push(...JSON.parse(env.JG_OPERATIONS).ops); return m.ps(nom, env); };
  const ok = await win.protegerArbre({ racine: R, elements: await elementsDe(m, R), jeton: j, ps: psEspion, fsImpl: FS_NUL });
  assert.equal(ok.ok, true, JSON.stringify(ok));
  assert.ok(opsVues.length > 0 && opsVues.every((o) => typeof o.id === "string" && o.id.length > 0 && typeof o.dossier === "boolean"), "chaque opération porte id + dossier");
  // Identité indisponible (type natif non compilé) → interruption avant toute opération.
  const sansId = (await elementsDe(m, R)).map((e) => ({ ...e, id: undefined }));
  const avant = m.journal.length;
  const r = await win.protegerArbre({ racine: R, elements: sansId, jeton: j, ps: m.ps, fsImpl: FS_NUL });
  assert.equal(r.ok, false);
  assert.equal(r.etape, "preparation");
  assert.equal(m.journal.length, avant, "aucune opération appliquée");
});

test("Windows (simulé) : résultat d'application inconnu → tous les propriétaires sont restaurés (point 6)", async () => {
  const { j, R, m } = scenarioWindows();
  let premier = true;
  // La première application échoue au niveau du processus : sort inconnu.
  const psInconnu = async (nom, env) => {
    if (nom === "appliquer" && premier) { premier = false; return { ok: false, code: "delai_depasse" }; }
    return m.ps(nom, env);
  };
  const r = await win.protegerArbre({ racine: R, elements: await elementsDe(m, R), jeton: j, ps: psInconnu, fsImpl: FS_NUL });
  assert.equal(r.ok, false);
  // Le propriétaire de brands (seul possiblement modifié) a été restauré malgré le sort inconnu.
  assert.ok(m.journal.some((l) => l === `proprietaire:proprietaire:${R}\\brands`), m.journal.join("\n"));
});

test("Windows (simulé) : propriétaire non rétabli pendant la restauration → journalisé (point 7)", async () => {
  const { j, R, m } = scenarioWindows();
  const instantane = (await elementsDe(m, R)).map((e) => ({ chemin: e.chemin, dossier: e.dossier, id: e.id, securite: e.securite }));
  // ps dont TOUTE opération « propriétaire » échoue (droits d'administrateur manquants).
  const psOwnerKO = async (nom, env) => {
    if (nom === "appliquer") {
      const { ops } = JSON.parse(env.JG_OPERATIONS);
      if (ops.some((o) => o.action === "proprietaire")) return { ok: true, resultats: ops.map((o) => (o.action === "proprietaire" ? { ok: false, erreur: "AccessDenied" } : { ok: true })) };
    }
    return m.ps(nom, env);
  };
  const r = await win.restaurer({ racine: R, instantane, ps: psOwnerKO, proprietairesModifies: [`${R}\\brands`], jeton: j });
  assert.ok((r.journal || []).some((x) => x.code === "proprietaire_non_retabli" && x.chemin === `${R}\\brands`), JSON.stringify(r.journal));
});

test("sddlExplicite : ne garde que les entrées explicites, conserve l'état protégé (restauration, point 1)", () => {
  // Tout hérité → liste vide (héritage pur) ; Windows recalcule l'héritage.
  assert.equal(win.sddlExplicite({ protegee: false, entrees: [ace(0, U, DROIT.CONTROLE_TOTAL, OI | CI | ID)] }), "D:AI");
  // Protégé : entrées explicites conservées.
  assert.equal(win.sddlExplicite({ protegee: true, entrees: [ace(0, U, DROIT.CONTROLE_TOTAL, OI | CI), ace(0, SID.SYSTEME, DROIT.CONTROLE_TOTAL, OI | CI)] }),
    `D:P(A;OICI;0x1f01ff;;;${U})(A;OICI;0x1f01ff;;;${SID.SYSTEME})`);
  // Non protégé : explicite gardée, héritée retirée.
  assert.equal(win.sddlExplicite({ protegee: false, entrees: [ace(0, "S-1-5-32-545", 0x1200a9, OI | CI), ace(0, U, DROIT.CONTROLE_TOTAL, OI | CI | ID)] }),
    "D:AI(A;OICI;0x1200a9;;;S-1-5-32-545)");
  // Refus explicite conservé (type 1 = deny).
  assert.equal(win.sddlExplicite({ protegee: false, entrees: [ace(1, U, 0x120089, 0)] }), `D:AI(D;;0x120089;;;${U})`);
  assert.equal(win.sddlExplicite(null), "D:AI");
});

test("sauvegarde : jamais écrasée — nom déjà pris = autre nom, sinon échec ; l'existante reste intacte ; aucun temporaire laissé", () => {
  const d = base("ecriture");
  const existante = path.join(d, "pris.json");
  fs.writeFileSync(existante, "ORIGINAL");
  const noms = ["pris", "libre"];
  const f = sd.ecrireSauvegarde(d, "droits", (chemin) => ({ fichier: path.basename(chemin) }), { nommer: () => noms.shift() });
  assert.equal(path.basename(f), "libre.json");
  assert.deepEqual(JSON.parse(fs.readFileSync(f, "utf8")), { fichier: "libre.json" }, "le contenu porte son propre nom");
  assert.equal(fs.readFileSync(existante, "utf8"), "ORIGINAL", "sauvegarde existante intacte");
  if (posix) assert.equal(mode(f), 0o600);
  assert.throws(() => sd.ecrireSauvegarde(d, "droits", () => ({}), { nommer: () => "pris" }), (e) => e.code === "EEXIST", "aucun nom libre : échec, jamais d'écrasement");
  assert.throws(() => sd.ecrireSauvegarde(d, "droits", () => ({ a: 1 }), { nommer: () => "relu", fsImpl: { ...fs, readFileSync: () => "autre" } }), (e) => e.code === "EVERIF");
  assert.equal(fs.readFileSync(existante, "utf8"), "ORIGINAL");
  assert.deepEqual(fs.readdirSync(d).sort(), ["libre.json", "pris.json"], "aucun temporaire ni sauvegarde partielle");
});

test("sauvegarde altérée ou invalide : refusée avant toute restauration (chemins, types, droits, autorisations Windows incohérentes)", () => {
  const posixOk = { version: 1, plateforme: "linux", racine: "/s", elements: [{ chemin: ".", type: "dossier", mode: "755" }, { chemin: "brands/kora.json", type: "fichier", mode: "644" }] };
  const sec = { proprietaire: U, protegee: false, nulle: false, entrees: [ace(0, U, DROIT.CONTROLE_TOTAL, OI | CI | ID)], sddl: "O:S-1-5-21-1D:AI(A;OICIID;FA;;;S-1-5-21-1)" };
  const winOk = { version: 1, plateforme: "win32", racine: "C:\\s", elements: [{ chemin: ".", type: "dossier", sddl: sec.sddl, securite: sec }, { chemin: "brands/kora.json", type: "fichier", sddl: sec.sddl, securite: sec }] };
  const verifier = (b, plateforme = "linux", racine = "/s") => sd.validerSauvegarde(b, { racine, plateforme });
  const v = verifier(posixOk);
  assert.equal(v.ok, true, v.erreurs.join(" ; "));
  assert.deepEqual(v.elements.map((e) => e.absolu), ["/s", "/s/brands/kora.json"]);
  const altere = (modifier, plateforme, racine) => { const b = structuredClone(plateforme === "win32" ? winOk : posixOk); modifier(b); return verifier(b, plateforme, racine); };
  for (const chemin of ["../hors", "/etc/passwd", "brands/../../hors", "a//b", "a/./b", "C:x", "a\\b", ""]) assert.equal(altere((b) => { b.elements[1].chemin = chemin; }).ok, false, `chemin ${JSON.stringify(chemin)}`);
  assert.equal(altere((b) => { b.elements[1].mode = "999"; }).ok, false, "droits impossibles");
  assert.equal(altere((b) => { b.elements[1].mode = 420; }).ok, false, "droits non textuels");
  // Point 8 : setuid (4000) et setgid (2000) interdits ; sticky (1000) toléré.
  assert.equal(altere((b) => { b.elements[1].mode = "4600"; }).ok, false, "setuid interdit");
  assert.equal(altere((b) => { b.elements[1].mode = "2700"; }).ok, false, "setgid interdit");
  assert.equal(altere((b) => { b.elements[0].mode = "1755"; }).ok, true, "sticky toléré");
  assert.equal(altere((b) => { b.elements[1].type = "lien"; }).ok, false, "type inconnu");
  assert.equal(altere((b) => { b.elements.push({ ...b.elements[1] }); }).ok, false, "élément en double");
  assert.equal(altere((b) => { b.racine = "/autre"; }).ok, false, "autre dossier des secrets");
  assert.equal(altere((b) => { b.version = 2; }).ok, false, "version inconnue");
  assert.equal(altere((b) => { b.elements = []; }).ok, false, "aucun élément");
  assert.equal(verifier(null).ok, false);
  // Windows : autorisations à appliquer (SDDL) et description enregistrée.
  assert.equal(verifier(winOk, "win32", "C:\\S").ok, true, "dossier des secrets comparé sans tenir compte de la casse");
  assert.equal(altere((b) => { b.elements[0].sddl = "D:PAI(A;OICI;FA;;;WD)"; }, "win32", "C:\\s").ok, false, "deux versions différentes des autorisations");
  assert.equal(altere((b) => { delete b.elements[1].sddl; delete b.elements[1].securite.sddl; }, "win32", "C:\\s").ok, false, "autorisations à appliquer absentes");
  assert.equal(altere((b) => { b.elements[1].securite.proprietaire = "pirate"; }, "win32", "C:\\s").ok, false, "propriétaire invalide");
  assert.equal(altere((b) => { b.elements[1].securite.entrees.push({ type: 9, sid: U, masque: 1, drapeaux: 0 }); }, "win32", "C:\\s").ok, false, "entrée non standard");
  assert.equal(altere((b) => { b.elements[1].chemin = "brands\\kora.json"; }, "win32", "C:\\s").ok, false, "séparateur Windows dans le chemin");
});


// ===========================================================================
// LINUX ET MACOS RÉELS
// ===========================================================================

// `apresInitialisation` : exécuté entre l'initialisation explicite (admin.mjs
// initialiser, qui protège déjà le dossier) et le démarrage du serveur, pour
// placer l'état que le serveur lui-même doit traiter.
const optionsServeur = ({ secrets, rt, env = {} }) => ({
  cwd: root,
  env: { ...process.env, PORT: "0", JURGENITA_DEMO: "1", JURGENITA_NO_SCHEDULER: "1", JURGENITA_SECRETS_DIR: secrets, JURGENITA_RUNTIME_DIR: rt, META_ACCESS_TOKEN: "", TIKTOK_ACCESS_TOKEN: "", LINKEDIN_ACCESS_TOKEN: "", TELEGRAM_BOT_TOKEN: "", GOOGLE_CLIENT_ID: "", GOOGLE_CLIENT_SECRET: "", JURGENITA_SECRETS_PERMISSIONS: "", ...env },
});
async function demarrer(i, { apresInitialisation } = {}) {
  const options = optionsServeur(i);
  let enfant;
  if (apresInitialisation) {
    initialiserPourTest(options.env, options.cwd);
    await apresInitialisation();
    enfant = spawn(process.execPath, ["server.js"], options);
  } else enfant = lancerServeur(process.execPath, ["server.js"], options);
  let journal = "";
  enfant.stdout.on("data", (c) => (journal += c));
  enfant.stderr.on("data", (c) => (journal += c));
  const port = await new Promise((resolve, reject) => {
    enfant.stdout.on("data", () => { const m = journal.match(/http:\/\/[\d.]+:(\d+)/); if (m) resolve(Number(m[1])); });
    enfant.on("exit", (code) => reject(new Error(`serveur arrêté (${code}) :\n${journal}`)));
  });
  sessionsParPort.set(port, await ouvrirSession(`http://127.0.0.1:${port}`, i.secrets)); // Lot 2b-1 : vraie session
  return { port, journal: () => journal, arreter: () => enfant.kill() };
}
const sessionsParPort = new Map();
function appel(port, methode, chemin, corps, marque = "kora") {
  return new Promise((resolve, reject) => {
    const t0 = Date.now();
    const req = http.request({ host: "127.0.0.1", port, method: methode, path: chemin, headers: { "x-jurgenita": "1", cookie: sessionsParPort.get(port), "content-type": "application/json", "x-marque": marque } }, (res) => {
      let d = ""; res.on("data", (c) => (d += c)); res.on("end", () => { let json = null; try { json = JSON.parse(d); } catch { /* */ } resolve({ status: res.statusCode, corps: json, texte: d, ms: Date.now() - t0 }); });
    });
    req.on("error", reject);
    if (corps) req.write(JSON.stringify(corps));
    req.end();
  });
}
const protection = async (port) => (await appel(port, "GET", "/api/status")).corps.connexions.protection_secrets;
function installation(nom) {
  const b = base(nom);
  const data = path.join(b, "data");
  fs.mkdirSync(data, { mode: 0o755 });
  fs.chmodSync(data, 0o755);
  return { b, data, secrets: path.join(data, "secrets"), sauvegardes: path.join(data, sd.NOM_SAUVEGARDES), rt: path.join(b, "rt") };
}

test("POSIX (réel) : première exécution — dossier des secrets créé en 700, accès en 600, aucune sauvegarde inutile", surPosix, async () => {
  const i = installation("neuf");
  const srv = await demarrer(i);
  try {
    assert.equal(mode(i.secrets), 0o700);
    const p = await protection(srv.port);
    assert.equal(p.niveau, "sur");
    assert.equal(p.etat, "protege");
    assert.equal((await appel(srv.port, "PUT", "/api/brand/connexions", { meta_page_id: "page-1" })).status, 200);
    assert.equal(mode(path.join(i.secrets, "brands")), 0o700);
    assert.equal(mode(path.join(i.secrets, "brands", "kora.json")), 0o600);
    assert.equal(fs.existsSync(i.sauvegardes), false, "rien à corriger : aucune sauvegarde");
  } finally { srv.arreter(); }
});

test("POSIX (réel) : droits trop larges — resserrés au démarrage, contenu identique, sauvegarde écrite avant, en 700/600", surPosix, async () => {
  const i = installation("ouvert");
  const kora = path.join(i.secrets, "brands", "kora.json");
  const jeton = path.join(i.secrets, "google-token.json");
  let avant;
  // Droits élargis APRÈS l'initialisation : c'est le serveur qui doit les resserrer.
  const srv = await demarrer(i, { apresInitialisation: () => {
    fs.mkdirSync(path.join(i.secrets, "brands"), { recursive: true });
    fs.writeFileSync(kora, JSON.stringify({ tiktok_token: "tkFactice2b4AbCdEfGh" }));
    fs.writeFileSync(jeton, JSON.stringify({ refresh_token: "1//factice2b4" }));
    fs.chmodSync(i.secrets, 0o777); fs.chmodSync(path.join(i.secrets, "brands"), 0o755); fs.chmodSync(kora, 0o666); fs.chmodSync(jeton, 0o644);
    avant = { kora: empreinte(kora), jeton: empreinte(jeton) };
  } });
  try {
    assert.equal(mode(i.secrets), 0o700);
    assert.equal(mode(path.join(i.secrets, "brands")), 0o700);
    assert.equal(mode(kora), 0o600);
    assert.equal(mode(jeton), 0o600);
    assert.deepEqual({ kora: empreinte(kora), jeton: empreinte(jeton) }, avant, "contenu identique");
    assert.equal(mode(i.sauvegardes), 0o700);
    const [sauvegarde] = fs.readdirSync(i.sauvegardes).filter((f) => f.endsWith(".json"));
    assert.equal(mode(path.join(i.sauvegardes, sauvegarde)), 0o600);
    const contenu = JSON.parse(fs.readFileSync(path.join(i.sauvegardes, sauvegarde), "utf8"));
    assert.deepEqual(Object.fromEntries(contenu.elements.map((e) => [e.chemin, e.mode])), { ".": "777", brands: "755", "brands/kora.json": "666", "google-token.json": "644" });
    assert.ok(!JSON.stringify(contenu).includes("tkFactice2b4"), "aucun secret dans la sauvegarde");
    const p = await protection(srv.port);
    assert.equal(p.etat, "corrige");
    assert.equal(p.niveau, "sur");
    assert.equal(p.corrections.length, 4);
    assert.ok(!JSON.stringify(p).includes("tkFactice2b4") && !srv.journal().includes("tkFactice2b4"), "aucun secret dans le rapport ni le journal");
  } finally { srv.arreter(); }
});

test("POSIX (réel) : lecture seule respectée — 444 devient 400, aucun droit ajouté", surPosix, async () => {
  const i = installation("lecture-seule");
  fs.mkdirSync(i.secrets, { mode: 0o700 });
  fs.chmodSync(i.secrets, 0o700);
  const f = path.join(i.secrets, "fige.json");
  fs.writeFileSync(f, "{}");
  fs.chmodSync(f, 0o444);
  const r = await sdAvec(i, () => sd.ensureSecretsDir());
  assert.equal(r.etat, "corrige");
  assert.equal(mode(f), 0o400);
});

async function sdAvec(i, fn, env = {}) {
  const avant = { ...process.env };
  Object.assign(process.env, { JURGENITA_SECRETS_DIR: i.secrets, JURGENITA_SECRETS_PERMISSIONS: "", ...env });
  delete process.env.JURGENITA_SECRETS_BACKUP_DIR;
  try { return await fn(); } finally {
    for (const k of ["JURGENITA_SECRETS_DIR", "JURGENITA_SECRETS_PERMISSIONS", "JURGENITA_SECRETS_BACKUP_DIR"]) if (avant[k] === undefined) delete process.env[k]; else process.env[k] = avant[k];
  }
}

test("POSIX (réel) : mode verifier — aucune écriture, situation dangereuse signalée", surPosix, async () => {
  const i = installation("verifier");
  fs.mkdirSync(i.secrets);
  const f = path.join(i.secrets, "kora.json");
  fs.writeFileSync(f, "{}");
  fs.chmodSync(i.secrets, 0o755); fs.chmodSync(f, 0o644);
  const avant = { dossier: fs.statSync(i.secrets).mtimeMs, fichier: fs.statSync(f).mtimeMs };
  const r = await sdAvec(i, () => sd.ensureSecretsDir(), { JURGENITA_SECRETS_PERMISSIONS: "verifier" });
  assert.equal(r.etat, "verification_seule");
  assert.equal(r.niveau, "dangereux");
  assert.ok(r.problemes.some((p) => p.code === "droits_trop_larges"));
  assert.equal(mode(i.secrets), 0o755);
  assert.equal(mode(f), 0o644);
  assert.deepEqual({ dossier: fs.statSync(i.secrets).mtimeMs, fichier: fs.statSync(f).mtimeMs }, avant);
  assert.equal(fs.existsSync(i.sauvegardes), false, "pas de dossier des sauvegardes créé");
});

test("POSIX (réel) : parent modifiable par tous sans bit sticky → correction interrompue, parent jamais modifié", surPosix, async () => {
  const i = installation("parent-ouvert");
  fs.mkdirSync(i.secrets);
  fs.chmodSync(i.secrets, 0o755);
  fs.chmodSync(i.data, 0o777);
  const r = await sdAvec(i, () => sd.ensureSecretsDir());
  assert.equal(r.etat, "correction_interrompue");
  assert.equal(r.niveau, "dangereux");
  assert.ok(r.problemes.some((p) => p.code === "parent_modifiable_par_tous"));
  assert.equal(mode(i.data), 0o777, "parent intact");
  assert.equal(mode(i.secrets), 0o755, "rien corrigé");
  assert.ok(r.fonctionnalites.some((f) => f.includes("remplacer le dossier des secrets")));
});

test("POSIX (réel) : parent partagé avec bit sticky → pas vulnérable en soi, correction faite", surPosix, async () => {
  const i = installation("sticky");
  fs.mkdirSync(i.secrets);
  fs.chmodSync(i.secrets, 0o755);
  fs.chmodSync(i.data, 0o1777);
  const r = await sdAvec(i, () => sd.ensureSecretsDir());
  assert.equal(r.etat, "corrige", JSON.stringify(r.problemes));
  assert.equal(mode(i.secrets), 0o700);
  assert.equal(mode(i.data), 0o1777, "parent intact");
});

test("POSIX (réel) : lien symbolique à la place du dossier des secrets → aucune correction à travers lui", surPosix, async () => {
  const i = installation("lien");
  const vrai = path.join(i.b, "ailleurs");
  fs.mkdirSync(vrai, { mode: 0o755 });
  fs.chmodSync(vrai, 0o755);
  fs.symlinkSync(vrai, i.secrets);
  const r = await sdAvec(i, () => sd.ensureSecretsDir());
  assert.equal(r.etat, "correction_interrompue");
  assert.ok(r.problemes.some((p) => p.code === "lien_symbolique" && p.niveau === "incertain"));
  assert.equal(mode(vrai), 0o755);
});

// Accès des marques interdit (admin.json lisible) : le serveur démarre, la
// session administrateur est valide, et l'enregistrement des accès est refusé
// tout de suite (409, jamais « verrouillé »), sans élargir aucun droit.
test("POSIX (réel) : dossier interdit (accès des marques) — démarrage normal, 409 immédiat (pas « verrouillé »), droits jamais élargis", surPosixNonRoot, async () => {
  const i = installation("interdit");
  const brands = path.join(i.secrets, "brands");
  const srv = await demarrer(i, { apresInitialisation: () => {
    fs.mkdirSync(brands, { recursive: true });
    fs.writeFileSync(path.join(brands, "kora.json"), "{}");
    fs.chmodSync(path.join(brands, "kora.json"), 0o600);
    fs.chmodSync(brands, 0o000);
  } });
  try {
    const p = await protection(srv.port);
    assert.equal(p.acces, "refuse");
    assert.ok(p.fonctionnalites.some((f) => f.includes("Indisponibles")));
    const r = await appel(srv.port, "PUT", "/api/brand/connexions", { meta_page_id: "x" });
    assert.equal(r.status, 409, r.texte);
    assert.ok(r.ms < 2000, `réponse en ${r.ms} ms`);
    assert.match(r.corps.erreur, /Accès refusé/);
    assert.doesNotMatch(r.corps.erreur, /verrouill/);
    assert.equal(mode(brands), 0o000, "aucun droit ajouté automatiquement");
    assert.equal(mode(i.secrets), 0o700);
    assert.ok(p.actions.some((x) => x.includes("chmod -R u+rwX")), "le dossier est à vous : rendre ses droits au propriétaire");
    assert.ok(!p.actions.some((x) => x.includes("chown")), JSON.stringify(p.actions));
  } finally { srv.arreter(); fs.chmodSync(brands, 0o700); }
});

// Lot 2b-1 : dossier des secrets entièrement interdit → admin.json illisible.
// Aucune session administrateur ne peut être vérifiée : le démarrage est
// refusé (jamais un serveur ouvert sans authentification possible), rien n'est
// créé, remplacé ni régénéré, et aucun droit n'est élargi.
test("POSIX (réel) : dossier interdit (dossier des secrets entier, admin.json illisible) — démarrage refusé, message explicite, rien créé ni régénéré, droits jamais élargis", surPosixNonRoot, async () => {
  const i = installation("interdit-total");
  const options = optionsServeur(i);
  initialiserPourTest(options.env, options.cwd);
  const contenu = () => Object.fromEntries(fs.readdirSync(i.secrets, { recursive: true }).sort()
    .map((n) => path.join(i.secrets, n)).filter((p) => fs.lstatSync(p).isFile())
    .map((p) => [path.relative(i.secrets, p), { mode: mode(p), empreinte: empreinte(p) }]));
  const avant = contenu();
  assert.ok(avant["admin.json"], "installation initialisée");
  fs.chmodSync(i.secrets, 0o000);
  let r;
  try {
    r = spawnSync(process.execPath, ["server.js"], { ...options, encoding: "utf8", timeout: 30000 });
    assert.equal(mode(i.secrets), 0o000, "aucun droit ajouté automatiquement");
  } finally { fs.chmodSync(i.secrets, 0o700); }
  assert.equal(r.error, undefined, String(r.error));
  assert.equal(r.status, 1, `${r.stdout}${r.stderr}`);
  assert.match(r.stderr, /Authentification administrateur : admin\.json illisible \(EACCES\)/);
  assert.match(r.stderr, /aucun nouveau secret n'est créé automatiquement/);
  assert.match(r.stderr, /Jurgenita arrêtée/);
  assert.doesNotMatch(r.stdout, /http:\/\/[\d.]+:\d+/, "jamais à l'écoute");
  assert.deepEqual(contenu(), avant, "rien créé, remplacé ni régénéré dans le dossier des secrets");
  assert.ok(!fs.existsSync(i.sauvegardes), "aucune correction tentée : pas de sauvegarde");
  // Récupération : droits rendus par le propriétaire → démarrage normal, même secret.
  const srv = await demarrer(i, { apresInitialisation: () => {} });
  try {
    assert.equal((await appel(srv.port, "PUT", "/api/brand/connexions", { meta_page_id: "p" })).status, 200);
  } finally { srv.arreter(); }
});

test("POSIX (réel, root) : dossier des secrets appartenant à un autre compte → dangereux, aucune correction", surPosixRoot, async () => {
  const i = installation("etranger");
  fs.mkdirSync(i.secrets);
  fs.chmodSync(i.secrets, 0o755);
  fs.chownSync(i.secrets, 65534, 65534);
  const r = await sdAvec(i, () => sd.ensureSecretsDir());
  assert.equal(r.etat, "correction_interrompue");
  assert.ok(r.problemes.some((p) => p.code === "proprietaire_etranger" && p.niveau === "dangereux"));
  assert.equal(mode(i.secrets), 0o755);
  assert.ok(r.actions.some((a) => a.includes("chown")));
});

test("POSIX (réel) : .env — contrôle informatif seulement, jamais modifié", surPosix, async () => {
  const i = installation("env");
  const env = path.join(i.b, ".env");
  fs.writeFileSync(env, "ANTHROPIC_API_KEY=sk-ant-factice\n");
  fs.chmodSync(env, 0o644);
  const avant = { mode: mode(env), contenu: empreinte(env), mtime: fs.statSync(env).mtimeMs };
  const r = await sdAvec(i, () => sd.ensureSecretsDir({ env }));
  assert.equal(r.env.niveau, "info");
  assert.match(r.env.message, /644/);
  assert.match(r.env.action, /chmod 600 \.env/);
  assert.match(r.env.action, /non appliqué automatiquement/);
  assert.deepEqual({ mode: mode(env), contenu: empreinte(env), mtime: fs.statSync(env).mtimeMs }, avant);
  assert.ok(!JSON.stringify(r).includes("sk-ant-factice"));
});

// Lot 2b-1 : la suppression du dossier des secrets emporte admin.json → les
// sessions sont refusées et rien n'est régénéré ; la récupération passe par
// la commande locale. La recréation protégée avant écriture (avantEcriture)
// reste vérifiée ici, sur le serveur, après cette récupération explicite.
test("POSIX (réel) : dossier supprimé pendant l'exécution → accès refusé, puis récupération locale ; dossier recréé protégé avant d'écrire", surPosix, async () => {
  const i = installation("recree");
  const srv = await demarrer(i);
  try {
    fs.rmSync(i.secrets, { recursive: true, force: true });
    assert.equal((await appel(srv.port, "PUT", "/api/brand/connexions", { meta_page_id: "p" })).status, 401, "session refusée : admin.json a disparu");
    assert.equal(fs.existsSync(i.secrets), false, "rien recréé ni régénéré par une requête refusée");
    const r = spawnSync(process.execPath, [path.join(root, "scripts", "admin.mjs"), "nouveau-secret"], { encoding: "utf8", env: { ...process.env, JURGENITA_SECRETS_DIR: i.secrets, JURGENITA_SECRETS_BACKUP_DIR: i.sauvegardes, JURGENITA_SECRETS_PERMISSIONS: "" } });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(mode(i.secrets), 0o700, "recréé protégé par la commande locale");
    sessionsParPort.set(srv.port, await ouvrirSession(`http://127.0.0.1:${srv.port}`, i.secrets, { secret: fs.readFileSync(path.join(i.secrets, "admin-premier-acces.txt"), "utf8").trim() }));
    fs.rmSync(path.join(i.secrets, "brands"), { recursive: true, force: true });
    assert.equal((await appel(srv.port, "PUT", "/api/brand/connexions", { meta_page_id: "p" })).status, 200);
    assert.equal(mode(path.join(i.secrets, "brands")), 0o700);
    assert.equal(mode(path.join(i.secrets, "brands", "kora.json")), 0o600);
  } finally { srv.arreter(); }
});

test("POSIX (réel) : avantEcriture — dossier des secrets disparu → recréé protégé (700) avant toute écriture", surPosix, async () => {
  const i = installation("avant-ecriture");
  await sdAvec(i, async () => {
    assert.equal(fs.existsSync(i.secrets), false);
    await sd.avantEcriture();
    assert.equal(mode(i.secrets), 0o700);
  });
});

test("POSIX (réel) : restauration manuelle — aperçu sans effet, application dans l'ordre, refus si la sauvegarde est exposée", surPosix, async () => {
  const i = installation("restauration");
  fs.mkdirSync(path.join(i.secrets, "brands"), { recursive: true });
  const f = path.join(i.secrets, "brands", "kora.json");
  fs.writeFileSync(f, "{}");
  fs.chmodSync(i.secrets, 0o755); fs.chmodSync(path.join(i.secrets, "brands"), 0o755); fs.chmodSync(f, 0o644);
  await sdAvec(i, () => sd.ensureSecretsDir());
  const [nom] = fs.readdirSync(i.sauvegardes);
  const script = (...a) => spawnSync(process.execPath, [path.join(root, "scripts", "restaurer-droits-secrets.mjs"), path.join(i.sauvegardes, nom), ...a], { encoding: "utf8", env: { ...process.env, JURGENITA_SECRETS_DIR: i.secrets } });
  const apercu = script();
  assert.equal(apercu.status, 0, apercu.stderr);
  assert.match(apercu.stdout, /Aperçu seulement/);
  assert.equal(mode(f), 0o600, "aperçu : rien modifié");
  const lignes = apercu.stdout.split("\n").filter((l) => l.includes("→ droits"));
  assert.deepEqual(lignes.map((l) => l.trim().split(" ")[1]), ["brands/kora.json", "brands", "."], "contenu d'abord, dossier principal en dernier");
  const app = script("--appliquer");
  assert.equal(app.status, 0, app.stderr);
  assert.deepEqual([mode(i.secrets), mode(path.join(i.secrets, "brands")), mode(f)], [0o755, 0o755, 0o644]);
  fs.chmodSync(i.sauvegardes, 0o755);
  const refus = script("--appliquer");
  assert.equal(refus.status, 4);
  assert.match(refus.stderr, /Restauration refusée par prudence/);
});

// Installation corrigée une fois : secrets 755/755/644 resserrés, une sauvegarde écrite.
async function installationCorrigee(nom) {
  const i = installation(nom);
  const brandsDir = path.join(i.secrets, "brands");
  const kora = path.join(brandsDir, "kora.json");
  fs.mkdirSync(brandsDir, { recursive: true });
  fs.writeFileSync(kora, "{}");
  fs.chmodSync(i.secrets, 0o755); fs.chmodSync(brandsDir, 0o755); fs.chmodSync(kora, 0o644);
  const r = await sdAvec(i, () => sd.ensureSecretsDir());
  assert.equal(r.etat, "corrige", JSON.stringify(r.problemes));
  const [nomSauvegarde] = fs.readdirSync(i.sauvegardes);
  return { i, brandsDir, kora, sauvegarde: path.join(i.sauvegardes, nomSauvegarde) };
}
const restaurerAvec = (i, fichier, ...a) => spawnSync(process.execPath, [path.join(root, "scripts", "restaurer-droits-secrets.mjs"), fichier, ...a], { encoding: "utf8", env: { ...process.env, JURGENITA_SECRETS_DIR: i.secrets, JURGENITA_SECRETS_BACKUP_DIR: "" } });
// Copie (modifiable) d'une sauvegarde, dans le dossier des sauvegardes, en 600.
function copieSauvegarde(origine, nom, modifier) {
  const c = path.join(path.dirname(origine), nom);
  const v = JSON.parse(fs.readFileSync(origine, "utf8"));
  modifier?.(v);
  fs.writeFileSync(c, JSON.stringify(v), { mode: 0o600 });
  if (posix) fs.chmodSync(c, 0o600);
  return c;
}

test("POSIX (réel) : une sauvegarde existante n'est jamais écrasée — chaque correction en crée une nouvelle", surPosix, async () => {
  const { i, kora, sauvegarde } = await installationCorrigee("sans-ecrasement");
  const avant = empreinte(sauvegarde);
  fs.chmodSync(kora, 0o644);
  const r = await sdAvec(i, () => sd.ensureSecretsDir());
  assert.equal(r.etat, "corrige");
  const fichiers = fs.readdirSync(i.sauvegardes).filter((f) => f.endsWith(".json"));
  assert.equal(fichiers.length, 2, "une nouvelle sauvegarde, à côté de la première");
  assert.equal(empreinte(sauvegarde), avant, "première sauvegarde intacte");
  assert.deepEqual(fs.readdirSync(i.sauvegardes).filter((f) => f.includes(".tmp-jurgenita")), [], "aucun temporaire laissé");
});

test("POSIX (réel) : échec d'écriture de la sauvegarde → aucune permission du dossier des secrets modifiée", surPosix, async () => {
  const i = installation("sauvegarde-echec");
  const brandsDir = path.join(i.secrets, "brands");
  const kora = path.join(brandsDir, "kora.json");
  fs.mkdirSync(brandsDir, { recursive: true });
  fs.writeFileSync(kora, "{}");
  fs.chmodSync(i.secrets, 0o755); fs.chmodSync(brandsDir, 0o755); fs.chmodSync(kora, 0o644);
  const panne = { ...fs, linkSync: () => { throw Object.assign(new Error("panne simulée du disque"), { code: "EIO" }); } };
  const r = await sdAvec(i, () => sd.ensureSecretsDir({ fsImpl: panne }));
  assert.equal(r.etat, "correction_interrompue");
  assert.ok(r.problemes.some((p) => p.code === "sauvegarde_impossible" && /rien n'a été modifié/.test(p.message)), JSON.stringify(r.problemes));
  assert.deepEqual([mode(i.secrets), mode(brandsDir), mode(kora)], [0o755, 0o755, 0o644], "droits du dossier des secrets inchangés");
  assert.deepEqual(fs.readdirSync(i.sauvegardes), [], "ni sauvegarde partielle ni temporaire");
  assert.equal(r.sauvegarde, null);
});

test("POSIX (réel) : dossier des sauvegardes non inscriptible → aucune permission modifiée, accès aux secrets non déclaré refusé", surPosixNonRoot, async () => {
  const i = installation("sauvegardes-figees");
  fs.mkdirSync(i.secrets);
  fs.chmodSync(i.secrets, 0o755);
  fs.mkdirSync(i.sauvegardes);
  fs.chmodSync(i.sauvegardes, 0o500);
  try {
    const r = await sdAvec(i, () => sd.ensureSecretsDir());
    assert.equal(r.etat, "correction_interrompue");
    assert.equal(mode(i.secrets), 0o755, "rien corrigé sans sauvegarde possible");
    assert.equal(r.acces, "ok", "les secrets restent accessibles : seul le dossier des sauvegardes est en cause");
    assert.ok(r.problemes.some((p) => p.message.startsWith("Dossier des sauvegardes")), JSON.stringify(r.problemes));
  } finally { fs.chmodSync(i.sauvegardes, 0o700); }
});

test("POSIX (réel) : sauvegarde altérée refusée — fichier exposé, chemin hors du dossier des secrets, droits invalides, type changé ; rien n'est modifié", surPosix, async () => {
  const { i, brandsDir, kora, sauvegarde } = await installationCorrigee("alteree");
  const etat = () => [mode(i.secrets), mode(brandsDir), mode(kora)];
  const avant = etat();
  const essais = [
    ["fichier exposé", () => { const c = copieSauvegarde(sauvegarde, "expose.json"); fs.chmodSync(c, 0o644); return c; }, 4, /Sauvegarde altérée : le fichier est accessible à d'autres comptes/],
    ["chemin hors du dossier des secrets", () => copieSauvegarde(sauvegarde, "hors.json", (v) => { v.elements[0].chemin = "../../hors"; }), 3, /Sauvegarde altérée ou invalide[\s\S]*chemin interdit/],
    ["droits invalides", () => copieSauvegarde(sauvegarde, "droits.json", (v) => { v.elements[0].mode = "9999"; }), 3, /droits invalides/],
    ["type changé", () => copieSauvegarde(sauvegarde, "type.json", (v) => { v.elements.find((e) => e.chemin === "brands/kora.json").type = "dossier"; }), 4, /n'est plus un dossier/],
  ];
  for (const [nom, preparer, code, message] of essais) {
    const copie = preparer();
    const r = restaurerAvec(i, copie, "--appliquer");
    assert.equal(r.status, code, `${nom} :\n${r.stdout}${r.stderr}`);
    assert.match(r.stderr, message, nom);
    assert.deepEqual(etat(), avant, `${nom} : rien n'a été modifié`);
    fs.rmSync(copie);
  }
  assert.equal(restaurerAvec(i, sauvegarde).status, 0, "la sauvegarde d'origine reste utilisable");
});

test("POSIX (réel, root) : sauvegarde appartenant à un autre compte → refusée", surPosixRoot, async () => {
  const { i, sauvegarde } = await installationCorrigee("alteree-proprietaire");
  const copie = copieSauvegarde(sauvegarde, "etrangere.json");
  fs.chownSync(copie, 65534, 65534);
  const r = restaurerAvec(i, copie, "--appliquer");
  assert.equal(r.status, 4, r.stdout + r.stderr);
  assert.match(r.stderr, /Sauvegarde altérée : le fichier appartient à un autre compte/);
});

test("POSIX (réel) : resserrer refuse un objet remplacé (lien, type ou identité), sans repli par chemin (point 5)", surPosix, async () => {
  const b = base("resserrer-id");
  const cible = path.join(b, "f.json");
  const externe = path.join(b, "externe.json");
  fs.writeFileSync(externe, "SECRET");
  fs.chmodSync(externe, 0o644);
  fs.writeFileSync(cible, "{}");
  fs.chmodSync(cible, 0o666);
  const st = fs.lstatSync(cible);
  const c = { chemin: cible, dossier: false, avant: 0o666, apres: 0o600, dev: st.dev, ino: st.ino };
  // Remplacé par un lien : O_NOFOLLOW fait échouer l'ouverture, aucun chmod par chemin.
  fs.rmSync(cible);
  fs.symlinkSync(externe, cible);
  assert.throws(() => sd.resserrer(c, fs), (e) => e.code === "EMODIFIE", "lien refusé");
  assert.equal(fs.lstatSync(externe).mode & 0o7777, 0o644, "cible extérieure intacte");
  // Identité enregistrée différente de l'objet réel → refus (le numéro d'inode
  // peut être réutilisé après suppression : on vérifie avec un ino explicite).
  fs.rmSync(cible);
  fs.writeFileSync(cible, "{}");
  fs.chmodSync(cible, 0o666);
  const vrai = fs.lstatSync(cible);
  assert.throws(() => sd.resserrer({ chemin: cible, dossier: false, avant: 0o666, apres: 0o600, dev: vrai.dev, ino: vrai.ino + 1 }, fs), (e) => e.code === "EMODIFIE", "identité différente refusée");
  assert.equal(fs.lstatSync(cible).mode & 0o7777, 0o666, "non modifié quand l'identité ne correspond pas");
  // Type changé (dossier à la place d'un fichier) : refusé.
  fs.rmSync(cible);
  fs.mkdirSync(cible, { mode: 0o755 });
  assert.throws(() => sd.resserrer({ ...c, dev: undefined, ino: undefined }, fs), (e) => e.code === "EMODIFIE", "type changé refusé");
});

test("POSIX (réel) : parent du dossier des secrets exposé → restauration refusée, même avec un dossier des sauvegardes sûr (point 3)", surPosixNonRoot, async () => {
  const b = base("p3");
  const coffre = path.join(b, "coffre");
  const secrets = path.join(coffre, "secrets");
  const sauvegardes = path.join(b, "sv"); // ailleurs ; son parent (b) reste sûr
  fs.mkdirSync(secrets, { recursive: true });
  fs.mkdirSync(sauvegardes, { mode: 0o700 });
  fs.writeFileSync(path.join(secrets, "google-token.json"), "{}");
  fs.chmodSync(coffre, 0o755); fs.chmodSync(secrets, 0o755); fs.chmodSync(sauvegardes, 0o700);
  const env = { ...process.env, JURGENITA_SECRETS_DIR: secrets, JURGENITA_SECRETS_BACKUP_DIR: sauvegardes, JURGENITA_SECRETS_PERMISSIONS: "" };
  const corr = spawnSync(process.execPath, ["--input-type=module", "-e", `const sd=await import(${JSON.stringify(srcUrl("secret-dir.js"))});const r=await sd.ensureSecretsDir();process.stdout.write(r.etat);`], { encoding: "utf8", cwd: root, env });
  assert.equal(corr.stdout, "corrige", corr.stderr);
  const [nom] = fs.readdirSync(sauvegardes).filter((f) => f.endsWith(".json"));
  // Le parent du dossier des secrets devient modifiable par tous ; les sauvegardes restent sûres.
  fs.chmodSync(coffre, 0o777);
  const r = spawnSync(process.execPath, [path.join(root, "scripts", "restaurer-droits-secrets.mjs"), path.join(sauvegardes, nom), "--appliquer"], { encoding: "utf8", env });
  assert.equal(r.status, 4, r.stdout + r.stderr);
  assert.match(r.stderr, /Restauration refusée par prudence/);
  assert.match(r.stderr, /modifiable par tous|appartient|écrire/);
});

test("POSIX (réel) : fichier de sauvegarde remplacé par un lien → lecture refusée sans suivre le lien (point 4)", surPosix, async () => {
  const { i, sauvegarde } = await installationCorrigee("p4-lien");
  const externe = path.join(i.b, "externe.json");
  fs.writeFileSync(externe, JSON.stringify({ secret: "ne doit pas être lu comme sauvegarde" }));
  const lien = path.join(i.sauvegardes, "lien.json");
  fs.symlinkSync(externe, lien);
  const r = restaurerAvec(i, lien, "--appliquer");
  assert.equal(r.status, 3, r.stdout + r.stderr);
  assert.match(r.stderr, /illisible/i);
  assert.equal(fs.readFileSync(externe, "utf8").includes("ne doit pas"), true, "cible du lien jamais traitée comme sauvegarde");
  // Le lien retiré, la sauvegarde d'origine reste utilisable.
  fs.rmSync(lien);
  assert.equal(restaurerAvec(i, sauvegarde).status, 0);
});

test("nettoyage : les sauvegardes créées par un test sont supprimées même quand ce test échoue", async () => {
  const b = base("nettoyage");
  const fixture = path.join(b, "echec-volontaire.test.mjs");
  const rapport = path.join(b, "rapport.json");
  fs.writeFileSync(fixture, [
    'import { test, after } from "node:test";',
    'import assert from "node:assert/strict";',
    'import fs from "node:fs";',
    'import path from "node:path";',
    `const racine = ${JSON.stringify(b)};`,
    'const secrets = fs.mkdtempSync(path.join(racine, "secrets-"));',
    'const sauvegardes = fs.mkdtempSync(path.join(racine, "sauvegardes-"));',
    'after(() => { for (const d of [secrets, sauvegardes]) fs.rmSync(d, { recursive: true, force: true }); });',
    'test("échoue après avoir créé une vraie sauvegarde", async () => {',
    '  Object.assign(process.env, { JURGENITA_SECRETS_DIR: secrets, JURGENITA_SECRETS_BACKUP_DIR: sauvegardes, JURGENITA_SECRETS_PERMISSIONS: "" });',
    '  const jeton = path.join(secrets, "google-token.json");',
    '  fs.writeFileSync(jeton, "{}");',
    '  if (process.platform !== "win32") { fs.chmodSync(secrets, 0o755); fs.chmodSync(jeton, 0o644); }',
    `  const sd = await import(${JSON.stringify(srcUrl("secret-dir.js"))});`,
    '  const r = await sd.ensureSecretsDir();',
    `  fs.writeFileSync(${JSON.stringify(rapport)}, JSON.stringify({ sauvegardes, fichiers: fs.readdirSync(sauvegardes), etat: r.etat, problemes: r.problemes }));`,
    '  assert.fail("échec volontaire");',
    '});',
  ].join("\n"));
  // Lancé comme un test ordinaire : sans le contexte du lanceur de tests en cours.
  const run = spawnSync(process.execPath, ["--test", fixture], { encoding: "utf8", cwd: root, timeout: 120_000, env: { ...process.env, NODE_TEST_CONTEXT: undefined } });
  assert.notEqual(run.status, 0, `le test volontairement en échec a bien échoué :\n${run.stdout}`);
  const info = JSON.parse(fs.readFileSync(rapport, "utf8"));
  assert.equal(info.etat, "corrige", JSON.stringify(info));
  assert.ok(info.fichiers.some((f) => /^(droits|acl)-.*\.json$/.test(f)), `une vraie sauvegarde a été créée : ${JSON.stringify(info.fichiers)}`);
  assert.equal(fs.existsSync(info.sauvegardes), false, "dossier des sauvegardes du test supprimé malgré l'échec");
});

// ===========================================================================
// MACOS SEUL
// ===========================================================================

test("macOS (réel) : ACL étendue accordant la lecture à un autre compte → signalée, jamais retirée", surMac, async () => {
  const i = installation("acl-mac");
  fs.mkdirSync(i.secrets, { mode: 0o700 });
  fs.chmodSync(i.secrets, 0o700);
  const f = path.join(i.secrets, "kora.json");
  fs.writeFileSync(f, "{}");
  fs.chmodSync(f, 0o600);
  assert.equal(spawnSync("chmod", ["+a", "group:everyone allow read", f]).status, 0);
  const r = await sdAvec(i, () => sd.ensureSecretsDir());
  assert.ok(r.problemes.some((p) => p.code === "acl_macos" && p.niveau === "dangereux"), JSON.stringify(r.problemes));
  assert.match(spawnSync("ls", ["-le", f], { encoding: "utf8" }).stdout, /everyone allow read/, "ACL conservée");
});
