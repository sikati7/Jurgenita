// V-09 — injection dans les en-têtes des brouillons Gmail.
// Réponses Google simulées (aucune requête ne sort vers Internet), dossiers
// temporaires, adresses fictives (mail.example) : aucun email envoyé, aucune
// donnée réelle touchée.
import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { connecter, cookiePour, lancerServeur } from "./aide-session.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "jurgenita-v09-"));
const secretsDir = path.join(tmp, "secrets");
fs.mkdirSync(secretsDir, { recursive: true });
Object.assign(process.env, {
  JURGENITA_RUNTIME_DIR: path.join(tmp, "runtime"),
  JURGENITA_SECRETS_DIR: secretsDir,
  JURGENITA_SECRETS_BACKUP_DIR: path.join(tmp, "sauvegardes-droits"),
  GOOGLE_CLIENT_ID: "faux-client.apps.googleusercontent.com", GOOGLE_CLIENT_SECRET: "faux-secret-v09",
});
fs.writeFileSync(path.join(secretsDir, "google-token.json"), JSON.stringify({ refresh_token: "faux-rafraichissement-v09", scope: "" }));

// Google simulé : seuls le jeton et les brouillons répondent ; tout autre hôte échoue.
const appels = [];
const realFetch = globalThis.fetch;
globalThis.fetch = async (url, options = {}) => {
  const u = new URL(String(url));
  if (u.hostname === "oauth2.googleapis.com") return { ok: true, status: 200, json: async () => ({ access_token: "faux-acces", expires_in: 3600 }) };
  if (u.hostname === "gmail.googleapis.com" && u.pathname.endsWith("/drafts")) {
    appels.push(JSON.parse(options.body));
    return { ok: true, status: 200, json: async () => ({ id: "brouillon-fictif" }) };
  }
  throw new Error(`appel réseau inattendu : ${u.hostname}`);
};

let google;
before(async () => { google = await import("../src/connectors/google.js"); });
after(() => { globalThis.fetch = realFetch; fs.rmSync(tmp, { recursive: true, force: true }); });
beforeEach(() => { appels.length = 0; });

const VALIDE = { to: "ana@mail.example", subject: "Re: Devis été", body: "Bonjour Ana", threadId: "t1", inReplyTo: "<abc@mail.example>" };
const decoder = (appel) => Buffer.from(appel.message.raw, "base64url").toString("utf8");
const enTetes = (raw) => raw.slice(0, raw.indexOf("\r\n\r\n")).split("\r\n");

async function refuse(champs, motif) {
  await assert.rejects(google.createDraft({ ...VALIDE, ...champs }), (e) => {
    assert.equal(e.status, 400, e.message);
    if (motif) assert.match(e.message, motif);
    return true;
  });
  assert.equal(appels.length, 0, "aucun appel à Gmail");
}

// ---------------------------------------------------------------------------
// Connecteur
// ---------------------------------------------------------------------------
test("V-09 cas valide : en-têtes exacts, sujet accentué encodé, References = identifiant validé", async () => {
  await google.createDraft(VALIDE);
  assert.equal(appels.length, 1);
  assert.equal(appels[0].message.threadId, "t1");
  const raw = decoder(appels[0]);
  assert.deepEqual(enTetes(raw).map((l) => l.slice(0, l.indexOf(":"))), ["To", "Subject", "MIME-Version", "Content-Type", "Content-Transfer-Encoding", "In-Reply-To", "References"]);
  assert.match(raw, /^To: ana@mail\.example\r\n/);
  assert.match(raw, /^Subject: =\?UTF-8\?B\?/m);
  assert.equal(Buffer.from(raw.match(/^Subject: =\?UTF-8\?B\?(.+)\?=$/m)[1], "base64").toString("utf8"), "Re: Devis été");
  assert.match(raw, /^In-Reply-To: <abc@mail\.example>\r\nReferences: <abc@mail\.example>$/m);
  assert.match(raw, /\r\n\r\nBonjour Ana$/);
});

test("V-09 cas valide sans fil ni réponse : 5 en-têtes, pas de threadId", async () => {
  await google.createDraft({ to: "ana@mail.example", subject: "Bonjour", body: "Texte" });
  const raw = decoder(appels[0]);
  assert.equal(enTetes(raw).length, 5);
  assert.ok(!("threadId" in appels[0].message));
  assert.match(raw, /^Subject: Bonjour$/m);
});

test("V-09 destinataire : CR/LF, liste, nom affiché, espace, contrôle ou type incorrect → 400, aucun appel", async () => {
  for (const to of [
    "ana@mail.example\r\nBcc: espion@mail.example", "ana@mail.example\nBcc: espion@mail.example", "ana@mail.example\rBcc: espion@mail.example",
    "ana@mail.example, espion@mail.example", "ana@mail.example;espion@mail.example", "Ana <ana@mail.example>", "\"Ana\" <ana@mail.example>",
    "ana @mail.example", " ana@mail.example", "ana@mail.example\t", "ana@mail.example\u0000", "ana@mail.example Bcc: x@mail.example",
    "", "ana", "@mail.example", "ana@", "ana@mail", `${"a".repeat(250)}@mail.example`,
  ]) await refuse({ to }, /Destinataire invalide/);
  for (const to of [undefined, null, 42, ["ana@mail.example"], { to: "ana@mail.example" }]) await refuse({ to }, /Destinataire invalide/);
});

test("V-09 objet : CR/LF ou contrôle → 400 ; type incorrect → 400 ; trop long → 400", async () => {
  for (const subject of ["Devis\r\nBcc: espion@mail.example", "Devis\nBcc: x", "Devis\rX", "Devis\tX", "Devis\u0000", "Devis X", "x".repeat(999)]) await refuse({ subject }, /Objet invalide/);
  for (const subject of [42, {}, ["a"]]) await refuse({ subject }, /Objet invalide/);
});

test("V-09 identifiants : In-Reply-To et threadId malformés → 400, aucun appel", async () => {
  for (const inReplyTo of ["<abc@mail.example>\r\nBcc: espion@mail.example", "<abc@mail.example>\nX: y", "abc@mail.example", "<a> <b>", "<a<b>", "<a b>", "<>", 42, `<${"a".repeat(997)}>`]) {
    await refuse({ inReplyTo }, /Identifiant du message/);
  }
  for (const threadId of ["t1\r\nBcc: x", "t 1", "t1/../x", "x".repeat(65), 42, {}]) await refuse({ threadId }, /conversation Gmail/);
});

test("V-09 corps : jamais interprété comme un en-tête ; type incorrect → 400", async () => {
  await google.createDraft({ ...VALIDE, body: "Bonjour\r\nBcc: espion@mail.example\r\n\r\nTo: autre@mail.example" });
  const raw = decoder(appels[0]);
  assert.ok(!enTetes(raw).some((l) => /^(Bcc|Cc):/i.test(l)), "aucun Bcc/Cc dans les en-têtes");
  assert.equal(enTetes(raw).filter((l) => l.startsWith("To:")).length, 1);
  assert.ok(raw.endsWith("\r\n\r\nBonjour\r\nBcc: espion@mail.example\r\n\r\nTo: autre@mail.example"), "le texte reste dans le corps");
  appels.length = 0;
  for (const body of [undefined, null, 42, {}]) await refuse({ body }, /Texte du brouillon/);
});

test("V-09 validerBrouillon : le message d'erreur ne recopie jamais la valeur refusée", () => {
  const SECRET = "valeur-privee-fictive-v09";
  assert.throws(() => google.validerBrouillon({ ...VALIDE, to: `${SECRET}\r\nBcc: x@mail.example` }), (e) => !e.message.includes(SECRET));
  assert.throws(() => google.validerBrouillon({ ...VALIDE, subject: `${SECRET}\n` }), (e) => !e.message.includes(SECRET));
});

// ---------------------------------------------------------------------------
// Route HTTP POST /api/drafts (serveur réel, Google simulé dans le serveur)
// ---------------------------------------------------------------------------
// Module préchargé dans le serveur : Google simulé ; chaque brouillon reçu par
// le faux Gmail est noté dans le fichier V09_APPELS. Tout autre hôte échoue.
const FAUX_GOOGLE = `data:text/javascript,${encodeURIComponent(`
import fs from "node:fs";
const reel = globalThis.fetch;
globalThis.fetch = async (url, options = {}) => {
  const u = new URL(String(url));
  if (u.hostname === "127.0.0.1" || u.hostname === "localhost") return reel(url, options);
  if (u.hostname === "oauth2.googleapis.com") return new Response(JSON.stringify({ access_token: "faux-acces", expires_in: 3600 }), { status: 200 });
  if (u.hostname === "gmail.googleapis.com" && u.pathname.endsWith("/drafts")) {
    fs.appendFileSync(process.env.V09_APPELS, options.body + "\\n");
    return new Response(JSON.stringify({ id: "brouillon-fictif" }), { status: 200 });
  }
  throw new Error("appel réseau inattendu : " + u.hostname);
};`)}`;

function lancer({ connecte }) {
  const base = fs.mkdtempSync(path.join(tmp, "srv-"));
  const secrets = path.join(base, "secrets");
  fs.mkdirSync(secrets, { recursive: true });
  if (connecte) fs.writeFileSync(path.join(secrets, "google-token.json"), JSON.stringify({ refresh_token: "faux-rafraichissement-v09", scope: "" }));
  const journal = path.join(base, "appels-gmail.jsonl");
  const runtime = path.join(base, "runtime");
  const proc = lancerServeur(process.execPath, ["--import", FAUX_GOOGLE, "server.js"], {
    cwd: root,
    env: {
      ...process.env, PORT: "0", JURGENITA_DEMO: "1", JURGENITA_NO_SCHEDULER: "1",
      JURGENITA_RUNTIME_DIR: runtime, JURGENITA_SECRETS_DIR: secrets, JURGENITA_SECRETS_BACKUP_DIR: path.join(base, "sd"),
      GOOGLE_CLIENT_ID: "faux-client.apps.googleusercontent.com", GOOGLE_CLIENT_SECRET: "faux-secret-v09",
      META_ACCESS_TOKEN: "", TELEGRAM_BOT_TOKEN: "", TIKTOK_ACCESS_TOKEN: "", LINKEDIN_ACCESS_TOKEN: "", GOOGLE_BUSINESS_LOCATION: "", ANTHROPIC_API_KEY: "",
      V09_APPELS: journal,
    },
  });
  let sortie = "";
  const pret = new Promise((resolve, reject) => {
    proc.stdout.on("data", (c) => { sortie += c; const m = String(sortie).match(/http:\/\/[\d.]+:(\d+)/); if (m) resolve(`http://127.0.0.1:${m[1]}`); });
    proc.stderr.on("data", (c) => { sortie += c; });
    proc.on("exit", (code) => reject(new Error(`arrêt (code ${code}) : ${sortie}`)));
  }).then((b) => connecter(b, secrets)); // Lot 2b-1 : vraie session
  const brouillonsGmail = () => (fs.existsSync(journal) ? fs.readFileSync(journal, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []);
  const brouillonsLocaux = () => { const f = path.join(runtime, "drafts.json"); return fs.existsSync(f) ? JSON.parse(fs.readFileSync(f, "utf8")) : null; };
  return { proc, pret, brouillonsGmail, brouillonsLocaux };
}
const arreter = (proc) => new Promise((r) => { if (proc.exitCode !== null || proc.signalCode !== null) return r(); proc.on("exit", r); proc.kill(); });
const poster = (url, corps) => realFetch(`${url}/api/drafts`, { method: "POST", headers: { "x-jurgenita": "1", cookie: cookiePour(url), "content-type": "application/json" }, body: JSON.stringify(corps) });

const INJECTIONS = [
  { destinataire: "ana@mail.example\r\nBcc: espion@mail.example" },
  { destinataire: "ana@mail.example, espion@mail.example" },
  { destinataire: "Ana <ana@mail.example>" },
  { objet: "Devis\r\nBcc: espion@mail.example" },
  { messageId: "<abc@mail.example>\r\nBcc: espion@mail.example" },
  { threadId: "t1\r\nX: y" },
  { texte: 42 },
];
const EMAIL = { canal: "email", destinataire: "ana@mail.example", objet: "Re: Devis été", texte: "Bonjour Ana", threadId: "t1", messageId: "<abc@mail.example>" };

for (const connecte of [true, false]) {
  test(`V-09 HTTP (Gmail ${connecte ? "connecté" : "non connecté"}) : injection → 400, aucun brouillon local ni appel Gmail ; cas valide accepté`, async () => {
    const s = lancer({ connecte });
    try {
      const url = await s.pret;
      const avant = s.brouillonsLocaux();
      for (const champs of INJECTIONS) {
        const r = await poster(url, { ...EMAIL, ...champs });
        assert.equal(r.status, 400, JSON.stringify(champs));
        const corps = await r.text();
        assert.ok(!corps.includes("espion@mail.example"), "valeur refusée non recopiée");
      }
      assert.deepEqual(s.brouillonsLocaux(), avant, "aucun brouillon local enregistré");
      assert.deepEqual(s.brouillonsGmail(), [], "aucun appel à Gmail");
      const ok = await poster(url, EMAIL);
      assert.equal(ok.status, 200);
      assert.equal((await ok.json()).gmail === true, connecte);
      assert.equal(s.brouillonsLocaux().length, (avant?.length || 0) + 1);
      const gmail = s.brouillonsGmail();
      assert.equal(gmail.length, connecte ? 1 : 0);
      if (connecte) {
        const raw = Buffer.from(gmail[0].message.raw, "base64url").toString("utf8");
        assert.deepEqual(enTetes(raw).map((l) => l.slice(0, l.indexOf(":"))), ["To", "Subject", "MIME-Version", "Content-Type", "Content-Transfer-Encoding", "In-Reply-To", "References"]);
        assert.match(raw, /^To: ana@mail\.example\r\n/);
      }
    } finally { await arreter(s.proc); }
  });
}

test("V-09 HTTP : les autres canaux que l'email ne sont pas affectés", async () => {
  const s = lancer({ connecte: true });
  try {
    const url = await s.pret;
    const r = await poster(url, { canal: "Instagram", destinataire: "@nadia, @lea", objet: "commentaire", texte: "Merci !\nÀ bientôt" });
    assert.equal(r.status, 200);
    assert.equal((await r.json()).gmail, undefined);
    assert.equal(s.brouillonsLocaux().at(-1).destinataire, "@nadia, @lea");
    assert.deepEqual(s.brouillonsGmail(), []);
  } finally { await arreter(s.proc); }
});

// ---------------------------------------------------------------------------
// Interface : extraction de l'adresse de l'expéditeur (public/app.js)
// ---------------------------------------------------------------------------
// La fonction est extraite du fichier réellement servi au navigateur, puis
// exécutée isolément (aucun DOM nécessaire).
function chargerAdresseExpediteur() {
  // Fins de ligne normalisées : sous Windows, Git peut extraire le fichier en CRLF.
  const source = fs.readFileSync(path.join(root, "public", "app.js"), "utf8").replace(/\r\n/g, "\n");
  const m = source.match(/^function adresseExpediteur\(de\) \{\n[\s\S]*?\n\}$/m);
  assert.ok(m, "fonction adresseExpediteur introuvable dans public/app.js");
  assert.match(source, /const address = adresseExpediteur\(m\.de\);/, "l'interface utilise bien cette fonction");
  return vm.runInNewContext(`(${m[0].replace(/^function adresseExpediteur/, "function")})`);
}

test("V-09 interface : adresse de l'expéditeur extraite de façon sûre", () => {
  const adresse = chargerAdresseExpediteur();
  // Nom affiché piégé : seul le chevron final compte.
  assert.equal(adresse('"<autre@x.fr>" <vrai@y.fr>'), "vrai@y.fr");
  // Liste d'adresses : refusée.
  assert.equal(adresse("a@x.fr, b@y.fr"), "");
  assert.equal(adresse("a@x.fr; b@y.fr"), "");
  // Adresses simples valides.
  assert.equal(adresse("ana@mail.example"), "ana@mail.example");
  assert.equal(adresse(" ana@mail.example "), "ana@mail.example");
  assert.equal(adresse("Ana <ana@mail.example>"), "ana@mail.example");
  // En-têtes malformés : chaîne vide.
  for (const de of ["Ana", "", "<>", "Ana <ana@mail.example", "ana@mail.example>", "Ana <ana@mail.example> suite", "<a@x.fr> <b@y.fr> ,", "a b@x.fr", undefined, null, 42]) {
    assert.equal(adresse(de), "", JSON.stringify(de));
  }
});
