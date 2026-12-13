// J2.0-01A — TLS réel (A2, A3) : négociation avec un faux serveur PostgreSQL
// local qui répond à la demande TLS (SSLRequest) avec des certificats de test
// FICTIFS (test/fixtures/tls-fictif : autorité de test dont la clé privée a
// été détruite après génération ; certificats pour 127.0.0.1/localhost et
// pour autre.invalid). Aucune base de données ni connexion externe.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import tls from "node:tls";
import { fileURLToPath } from "node:url";
import { lireConfiguration, ouvrirClient, ErreurBase } from "../src/db.js";

const ici = path.dirname(fileURLToPath(import.meta.url));
const F = path.join(ici, "fixtures", "tls-fictif");
const lire = (n) => fs.readFileSync(path.join(F, n), "utf8");
const CA = path.join(F, "ca.pem");
const SERVEUR = { cert: lire("serveur.pem"), key: lire("serveur-cle.pem") }; // SAN : IP 127.0.0.1, DNS localhost
const AUTRE = { cert: lire("autre.pem"), key: lire("autre-cle.pem") }; // SAN : DNS autre.invalid
const MDP = "MotDePasse-Fictif-Tls-51";
const CODES_CERTIFICAT_NON_RECONNU = ["SELF_SIGNED_CERT_IN_CHAIN", "UNABLE_TO_VERIFY_LEAF_SIGNATURE", "UNABLE_TO_GET_ISSUER_CERT_LOCALLY", "DEPTH_ZERO_SELF_SIGNED_CERT"];

// Avertissements émis par ce processus (DEP0123 : SNI sur une adresse IP).
const avertissements = [];
process.on("warning", (w) => avertissements.push(`${w.code ?? ""} ${w.message}`));

// Faux serveur : accepte la demande TLS (« S »), termine la négociation, note
// le nom de serveur (SNI) reçu, puis ferme. Sans demande TLS : « clair ».
async function serveurPg(identite) {
  const evenements = [];
  const serveur = net.createServer((socket) => {
    socket.on("error", () => {});
    socket.once("data", (tampon) => {
      if (tampon.length >= 8 && tampon.readInt32BE(4) === 80877103) {
        socket.write("S");
        const securise = new tls.TLSSocket(socket, { isServer: true, ...identite });
        securise.on("error", () => evenements.push("tls-refuse"));
        securise.on("secure", () => {
          evenements.push(`tls-ok sni=${securise.servername || "aucun"}`);
          securise.destroy();
        });
      } else {
        evenements.push("clair");
        socket.destroy();
      }
    });
  });
  await new Promise((ok) => serveur.listen(0, "127.0.0.1", ok));
  return { port: serveur.address().port, evenements, fermer: () => new Promise((ok) => serveur.close(ok)) };
}

async function essai({ identite, hote = "127.0.0.1", params = "", env = {} }) {
  const s = await serveurPg(identite);
  try {
    const config = lireConfiguration({ DATABASE_URL: `postgres://u_fictif:${MDP}@${hote}:${s.port}/base_test${params}`, DATABASE_CONNECT_TIMEOUT_MS: "5000", ...env });
    let erreur;
    try {
      const client = await ouvrirClient(config);
      await client.end();
    } catch (err) {
      erreur = err;
    }
    // Laisser le serveur noter la fin de la négociation.
    await new Promise((ok) => setTimeout(ok, 50));
    return { config, erreur, evenements: s.evenements };
  } finally {
    await s.fermer();
  }
}

after(async () => {
  await new Promise((ok) => setImmediate(ok));
});

test("TLS1 — verify-full sur une ADRESSE IP : certificat vérifié (SAN IP), aucun SNI, aucun avertissement DEP0123", async () => {
  const r = await essai({ identite: SERVEUR, env: { DATABASE_SSL: "verify-full", DATABASE_SSL_CA_FILE: CA } });
  assert.equal(r.config.tls, "verify-full");
  assert.deepEqual(r.evenements, ["tls-ok sni=aucun"], "négociation TLS réussie, sans nom de serveur pour une IP");
  // La connexion échoue ensuite (le faux serveur ferme), mais pas pour une raison TLS.
  assert.ok(r.erreur instanceof ErreurBase);
  assert.ok(!CODES_CERTIFICAT_NON_RECONNU.includes(r.erreur.code) && r.erreur.code !== "ERR_TLS_CERT_ALTNAME_INVALID", `${r.erreur.code} ${r.erreur.message}`);
  await new Promise((ok) => setImmediate(ok));
  assert.deepEqual(avertissements.filter((a) => a.includes("DEP0123")), []);
});

test("TLS2 — verify-full sur un NOM d'hôte : SNI envoyé, certificat vérifié", async () => {
  const r = await essai({ identite: SERVEUR, hote: "localhost", env: { DATABASE_SSL: "verify-full", DATABASE_SSL_CA_FILE: CA } });
  assert.deepEqual(r.evenements, ["tls-ok sni=localhost"]);
  assert.ok(!CODES_CERTIFICAT_NON_RECONNU.includes(r.erreur?.code));
});

test("TLS3 — verify-full sans l'autorité de test : certificat refusé (la vérification est active pour une IP)", async () => {
  const r = await essai({ identite: SERVEUR, env: { DATABASE_SSL: "verify-full" } });
  assert.ok(r.erreur instanceof ErreurBase);
  assert.ok(CODES_CERTIFICAT_NON_RECONNU.includes(r.erreur.code), `${r.erreur.code} ${r.erreur.message}`);
  assert.ok(!r.evenements.some((e) => e.startsWith("tls-ok")));
  assert.ok(!r.erreur.message.includes(MDP));
});

test("TLS4 — verify-full avec un certificat d'un AUTRE nom : refusé (identité vérifiée, pas seulement la chaîne)", async () => {
  const r = await essai({ identite: AUTRE, env: { DATABASE_SSL: "verify-full", DATABASE_SSL_CA_FILE: CA } });
  assert.equal(r.erreur?.code, "ERR_TLS_CERT_ALTNAME_INVALID", r.erreur?.message);
  const n = await essai({ identite: AUTRE, hote: "localhost", env: { DATABASE_SSL: "verify-full", DATABASE_SSL_CA_FILE: CA } });
  assert.equal(n.erreur?.code, "ERR_TLS_CERT_ALTNAME_INVALID", n.erreur?.message);
});

test("TLS5 — sslmode=require dans l'adresse n'affaiblit pas la vérification (traité comme verify-full)", async () => {
  const sansCa = await essai({ identite: SERVEUR, hote: "localhost", params: "?sslmode=require" });
  assert.equal(sansCa.config.tls, "verify-full");
  assert.ok(CODES_CERTIFICAT_NON_RECONNU.includes(sansCa.erreur?.code), `${sansCa.erreur?.code}`);
  const avecCa = await essai({ identite: SERVEUR, hote: "localhost", params: "?sslmode=require&channel_binding=require", env: { DATABASE_SSL_CA_FILE: CA } });
  assert.deepEqual(avecCa.evenements, ["tls-ok sni=localhost"]);
  assert.equal(avecCa.config.liaisonCanal, true);
  const systeme = await essai({ identite: SERVEUR, hote: "localhost", params: "?sslmode=verify-full&sslrootcert=system" });
  assert.ok(CODES_CERTIFICAT_NON_RECONNU.includes(systeme.erreur?.code), "l'autorité de test n'est pas une autorité reconnue");
});

test("TLS6 — DATABASE_SSL=require (choix explicite) : chiffré SANS vérification ; disable : pas de TLS", async () => {
  const r = await essai({ identite: SERVEUR, env: { DATABASE_SSL: "require" } });
  assert.deepEqual(r.evenements, ["tls-ok sni=aucun"], "certificat non reconnu accepté : c'est la limite documentée de require");
  const d = await essai({ identite: SERVEUR, env: { DATABASE_SSL: "disable" } });
  assert.deepEqual(d.evenements, ["clair"]);
});

test("TLS7 — témoin : un SNI forcé sur une adresse IP produit bien l'avertissement DEP0123", () => {
  // Témoin positif dans un processus séparé : prouve que TLS1 saurait voir
  // l'avertissement s'il était encore produit.
  const code = `
    const tls = require("node:tls");
    process.on("warning", (w) => { console.log("AVERTISSEMENT " + w.code); process.exit(0); });
    const s = tls.connect({ host: "127.0.0.1", port: 9, servername: "127.0.0.1" });
    s.on("error", () => {});
    setTimeout(() => process.exit(0), 2000);
  `;
  const r = spawnSync(process.execPath, ["-e", code], { encoding: "utf8", timeout: 10000 });
  assert.match(r.stdout, /AVERTISSEMENT DEP0123/);
});
