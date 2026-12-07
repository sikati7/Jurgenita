// Utilitaire de test (Lot 2b-1) : ouvre une VRAIE session administrateur sur
// un serveur de test, par la route de connexion, avec le secret initial que ce
// serveur a lui-même généré dans son dossier des secrets (temporaire).
//
// Le secret est gardé en mémoire par dossier des secrets : un serveur
// redémarré sur le même dossier (fichier initial déjà supprimé après la
// première connexion) reste accessible. Aucun contournement de
// l'authentification : la session est obtenue comme dans le navigateur.
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const RACINE = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");

// Marqueurs d'installation (Lot 2b-1) : jamais dans le dossier personnel
// réel pendant les tests. Chaque processus de test a son propre dossier
// d'état temporaire (hérité par les serveurs lancés), supprimé à la fin.
if (!process.env.JURGENITA_TEST_ETAT) {
  process.env.JURGENITA_TEST_ETAT = fs.mkdtempSync(path.join(os.tmpdir(), "jurgenita-etat-"));
  process.env.XDG_STATE_HOME = process.env.JURGENITA_TEST_ETAT;
  const dossier = process.env.JURGENITA_TEST_ETAT;
  process.on("exit", () => { try { fs.rmSync(dossier, { recursive: true, force: true }); } catch { /* déjà supprimé */ } });
}

// Première installation explicite, comme un utilisateur : `admin.mjs initialiser`
// avec la configuration du serveur de test. « Déjà initialisée » (code 3) : rien à faire.
export function initialiserPourTest(env, cwd = RACINE) {
  if (!env?.JURGENITA_SECRETS_DIR) throw new Error("test : JURGENITA_SECRETS_DIR temporaire obligatoire (jamais le data/ du dépôt)");
  const r = spawnSync(process.execPath, [path.join(RACINE, "scripts", "admin.mjs"), "initialiser"], { cwd, env, encoding: "utf8" });
  if (r.status !== 0 && r.status !== 3) throw new Error(`initialisation de test refusée (${r.status}) : ${r.stderr}${r.stdout}`);
  return r;
}

// Lancement d'un serveur de test : initialisation explicite, puis démarrage.
export function lancerServeur(commande, args, options) {
  initialiserPourTest(options.env, options.cwd);
  return spawn(commande, args, options);
}

const secrets = new Map();

export function secretAdmin(dossierSecrets) {
  const cle = path.resolve(dossierSecrets);
  if (!secrets.has(cle)) {
    const fichier = path.join(cle, "admin-premier-acces.txt");
    secrets.set(cle, fs.readFileSync(fichier, "utf8").trim());
  }
  return secrets.get(cle);
}

// Requête HTTP brute (node:http), indépendante d'un éventuel faux fetch du test.
export function requete(base, methode, chemin, { headers = {}, corps } = {}) {
  const u = new URL(chemin, base);
  return new Promise((resolve, reject) => {
    const texte = corps === undefined ? undefined : typeof corps === "string" ? corps : JSON.stringify(corps);
    const req = http.request({ host: u.hostname, port: u.port, method: methode, path: u.pathname + u.search, headers: { ...(texte === undefined ? {} : { "content-type": "application/json" }), ...headers } }, (res) => {
      let data = "";
      res.setEncoding("utf8");
      res.on("data", (c) => (data += c));
      res.on("end", () => {
        let json = null;
        try { json = JSON.parse(data); } catch { /* pas du JSON */ }
        resolve({ status: res.statusCode, headers: res.headers, texte: data, json });
      });
    });
    req.on("error", reject);
    if (texte !== undefined) req.write(texte);
    req.end();
  });
}

// Extrait « nom=valeur » d'un en-tête Set-Cookie.
export const valeurCookie = (setCookie) => String([].concat(setCookie || [])[0] || "").split(";")[0];

// Connexion : renvoie la valeur de l'en-tête Cookie à joindre aux requêtes.
// `secret` : nouveau secret après une rotation (il remplace celui gardé en mémoire).
export async function ouvrirSession(base, dossierSecrets, { secret } = {}) {
  if (secret) secrets.set(path.resolve(dossierSecrets), secret);
  const r = await requete(base, "POST", "/api/connexion", { headers: { "x-jurgenita": "1" }, corps: { secret: secretAdmin(dossierSecrets) } });
  if (r.status !== 200) throw new Error(`Connexion de test refusée (${r.status}) : ${r.texte}`);
  return valeurCookie(r.headers["set-cookie"]);
}

// Variante pour les tests qui ne gardent que l'adresse du serveur : la session
// est mémorisée par adresse (`connecter` renvoie l'adresse, pour s'enchaîner
// à la promesse de démarrage), puis retrouvée avec `cookiePour`.
const parAdresse = new Map();
export async function connecter(base, dossierSecrets) {
  parAdresse.set(base, await ouvrirSession(base, dossierSecrets));
  return base;
}
export const cookiePour = (base) => parAdresse.get(base);
