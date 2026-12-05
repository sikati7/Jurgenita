// V-03 : les accès du .env ne sont jamais attribués à une marque d'après sa
// position dans la liste. Ils ne vont qu'à la marque désignée explicitement par
// JURGENITA_ENV_MARQUE ; en cas de doute, à aucune marque.
// Données fictives uniquement, dossiers temporaires, aucun appel réseau.
import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "jurgenita-v03-"));
const runtimeDir = path.join(tmp, "runtime");
const secretsDir = path.join(tmp, "secrets");
Object.assign(process.env, {
  JURGENITA_RUNTIME_DIR: runtimeDir,
  JURGENITA_SECRETS_DIR: secretsDir,
  JURGENITA_SECRETS_BACKUP_DIR: path.join(tmp, "sauvegardes"),
});

// Accès fictifs du .env (jamais de vraies valeurs).
const ENV_FICTIF = {
  META_ACCESS_TOKEN: "EAAFICTIFV03JETONENVXXXXXXXXXXXXXX",
  META_IG_USER_ID: "ig-fictif-env",
  META_PAGE_ID: "page-fictive-env",
  META_AD_ACCOUNT_ID: "act_999",
  GOOGLE_BUSINESS_LOCATION: "accounts/0/locations/0",
  TIKTOK_ACCESS_TOKEN: "tiktok-fictif-env-0000",
  LINKEDIN_ACCESS_TOKEN: "linkedin-fictif-env-0000",
  LINKEDIN_ORG_ID: "000",
};
const TOUTES = [...Object.keys(ENV_FICTIF), "JURGENITA_ENV_MARQUE"];

let store;
let brands;
const avertissements = [];
const warnOrigine = console.warn;

before(async () => {
  store = await import("../src/store.js");
  brands = await import("../src/brands.js");
  console.warn = (...a) => avertissements.push(a.join(" "));
});

after(() => {
  console.warn = warnOrigine;
  for (const v of TOUTES) delete process.env[v];
  fs.rmSync(tmp, { recursive: true, force: true });
});

// Chaque test part de la liste de démo (resto-afrik puis kora), sans accès enregistrés.
beforeEach(() => {
  store.reset();
  fs.rmSync(secretsDir, { recursive: true, force: true });
  for (const v of TOUTES) delete process.env[v];
  avertissements.length = 0;
});

const envFictif = (marque) => Object.assign(process.env, ENV_FICTIF, marque === undefined ? {} : { JURGENITA_ENV_MARQUE: marque });

// Aucun des accès du .env n'apparaît dans la configuration de cette marque.
function sansAccesEnv(id) {
  const c = brands.config(id);
  assert.equal(c.meta.token, "", `${id} : jeton Meta`);
  assert.equal(c.meta.igUserId, "", `${id} : compte Instagram`);
  assert.equal(c.meta.pageId, "", `${id} : page Facebook`);
  assert.equal(c.meta.adAccountId, "", `${id} : compte publicitaire`);
  assert.equal(c.googleBusinessLocation, "", `${id} : établissement Google`);
  assert.equal(c.tiktok.token, "", `${id} : TikTok`);
  assert.equal(c.linkedin.token, "", `${id} : LinkedIn`);
  assert.equal(c.linkedin.orgId, "", `${id} : page LinkedIn`);
  const s = brands.connectionStatus(id);
  assert.deepEqual([s.meta, s.meta_ads, s.google_business, s.tiktok, s.linkedin], [false, false, false, false, false], `${id} : aucune connexion`);
}

function avecAccesEnv(id) {
  const c = brands.config(id);
  assert.equal(c.meta.token, ENV_FICTIF.META_ACCESS_TOKEN);
  assert.equal(c.meta.pageId, ENV_FICTIF.META_PAGE_ID);
  assert.equal(c.meta.adAccountId, "999");
  assert.equal(c.googleBusinessLocation, ENV_FICTIF.GOOGLE_BUSINESS_LOCATION);
  assert.equal(c.tiktok.token, ENV_FICTIF.TIKTOK_ACCESS_TOKEN);
  assert.equal(c.linkedin.token, ENV_FICTIF.LINKEDIN_ACCESS_TOKEN);
}

test("V-03 : une marque A ne récupère jamais les accès de la marque B (.env ou fichier d'accès)", async () => {
  envFictif("kora");
  await brands.saveConfig("kora", { meta_token: "EAAFICTIFV03JETONKORAXXXXXXXXXXXXX", meta_page_id: "page-fictive-kora" });
  sansAccesEnv("resto-afrik"); // première marque, mais ni le .env ni le fichier de kora ne la concernent
  const kora = brands.config("kora");
  assert.equal(kora.meta.token, "EAAFICTIFV03JETONKORAXXXXXXXXXXXXX", "le fichier d'accès de kora prime");
  assert.equal(kora.meta.pageId, "page-fictive-kora");
  assert.equal(kora.tiktok.token, ENV_FICTIF.TIKTOK_ACCESS_TOKEN, "le .env complète kora, sa marque désignée");
});

test("V-03 : retirer la première marque ne transfère aucun accès à la suivante", async () => {
  envFictif("resto-afrik");
  avecAccesEnv("resto-afrik");
  sansAccesEnv("kora");
  await brands.remove("resto-afrik");
  assert.equal(brands.defaultId(), "kora", "kora devient la marque par défaut");
  sansAccesEnv("kora"); // avant la correction : jeton et page de resto-afrik
  assert.equal(brands.envCredentials().etat, "marque_inconnue");
});

test("V-03 : sans désignation explicite (ancienne configuration), aucune marque, première comprise, ne reçoit les accès du .env", async () => {
  envFictif(); // JURGENITA_ENV_MARQUE absent
  sansAccesEnv("resto-afrik");
  sansAccesEnv("kora");
  await brands.remove("resto-afrik");
  sansAccesEnv("kora");
});

test("V-03 : réordonner les marques ne change aucune association", () => {
  envFictif("kora");
  avecAccesEnv("kora");
  sansAccesEnv("resto-afrik");
  store.write("brands", [...brands.list()].reverse()); // kora passe en tête, puis revient en second
  avecAccesEnv("kora");
  sansAccesEnv("resto-afrik");
  store.write("brands", [...brands.list()].reverse());
  avecAccesEnv("kora");
  sansAccesEnv("resto-afrik");
});

test("V-03 : une nouvelle marque ne reçoit aucun accès existant, même sous l'identifiant d'une marque retirée", async () => {
  envFictif("resto-afrik");
  const nouvelle = brands.create({ nom: "Nouvelle Marque" });
  sansAccesEnv(nouvelle.id);
  await brands.remove("resto-afrik");
  // Recréée sous le même nom, elle ne reprend pas l'identifiant désigné dans le .env.
  const recreee = brands.create({ nom: "Resto-Afrik" });
  assert.notEqual(recreee.id, "resto-afrik");
  sansAccesEnv(recreee.id);
  sansAccesEnv("kora");
});

test("V-03 : configuration ambiguë (absente, mal formée, marque inconnue) : aucune association, avertissement sans valeur secrète", () => {
  for (const [valeur, etat] of [[undefined, "non_associe"], ["", "non_associe"], ["Resto Afrik!", "invalide"], ["../kora", "invalide"], ["marque-inexistante", "marque_inconnue"]]) {
    for (const v of TOUTES) delete process.env[v];
    envFictif(valeur);
    assert.equal(brands.envCredentials().etat, etat, `JURGENITA_ENV_MARQUE=${valeur}`);
    sansAccesEnv("resto-afrik");
    sansAccesEnv("kora");
  }
  assert.ok(avertissements.length >= 3, "chaque situation est signalée");
  const journal = avertissements.join("\n");
  assert.match(journal, /ne sont associés à aucune marque/);
  for (const secret of [ENV_FICTIF.META_ACCESS_TOKEN, ENV_FICTIF.TIKTOK_ACCESS_TOKEN, ENV_FICTIF.LINKEDIN_ACCESS_TOKEN]) {
    assert.ok(!journal.includes(secret), "aucune valeur secrète dans l'avertissement");
  }
});

test("V-03 : les accès explicitement associés restent accessibles à leur marque, et à elle seule", () => {
  envFictif("resto-afrik");
  assert.deepEqual(brands.envCredentials(), { etat: "associe", marque: "resto-afrik", variables: Object.keys(ENV_FICTIF) });
  avecAccesEnv("resto-afrik");
  assert.equal(brands.connectionStatus("resto-afrik").meta, true);
  sansAccesEnv("kora");
  envFictif("kora"); // l'association suit la désignation, pas la position
  avecAccesEnv("kora");
  sansAccesEnv("resto-afrik");
  assert.equal(avertissements.length, 0, "aucun avertissement quand l'association est claire");
});

test("V-03 : sans aucun accès dans le .env, rien n'est signalé", () => {
  sansAccesEnv("resto-afrik");
  assert.equal(brands.envCredentials().etat, "aucun");
  assert.equal(avertissements.length, 0);
});
