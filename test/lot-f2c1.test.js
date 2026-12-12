// Lot F2c-1 — module de temps côté serveur (src/temps.js).
// Données fictives uniquement ; aucun appel réseau ; aucune lecture de data/.
// T22 lit seulement la base des fuseaux du système (/usr/share/zoneinfo), en
// lecture seule, quand elle existe. Aucun test ne mesure une durée.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath, pathToFileURL } from "node:url";
import * as T from "../src/temps.js";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const MODULE = path.join(root, "src", "temps.js");
const MODULE_URL = pathToFileURL(MODULE).href;
const S = 1000;
const MN = 60 * S;
const HR = 60 * MN;
const Z = (iso) => Date.parse(iso);
const ISO = (t) => new Date(t).toISOString();
const deux = (n) => String(n).padStart(2, "0");

// ---------------------------------------------------------------------------
// Oracle Intl INDÉPENDANT du module (son propre formateur).
// ---------------------------------------------------------------------------
const oracles = new Map();
function oracleParties(t, tz) {
  let f = oracles.get(tz);
  if (!f) oracles.set(tz, (f = new Intl.DateTimeFormat("en-US", { timeZone: tz, calendar: "gregory", numberingSystem: "latn", hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit" })));
  const p = {};
  for (const x of f.formatToParts(t)) if (x.type !== "literal") p[x.type] = Number(x.value);
  return p;
}
const oracleDecalage = (tz) => (t) => {
  const p = oracleParties(t, tz);
  const d = new Date(0);
  d.setUTCFullYear(p.year, p.month - 1, p.day);
  d.setUTCHours(p.hour, p.minute, p.second, 0);
  return d.getTime() - t;
};
const oracleCle = (t, tz) => {
  const p = oracleParties(t, tz);
  return `${String(p.year).padStart(4, "0")}-${deux(p.month)}-${deux(p.day)} ${deux(p.hour)}:${deux(p.minute)}`;
};
// Minute civile « naïve » (ms) → « AAAA-MM-JJ », « HH:MM ».
const dh = (naif) => {
  const d = new Date(naif);
  return [`${String(d.getUTCFullYear()).padStart(4, "0")}-${deux(d.getUTCMonth() + 1)}-${deux(d.getUTCDate())}`, `${deux(d.getUTCHours())}:${deux(d.getUTCMinutes())}`];
};
// Transitions réelles d'un fuseau (trouvées par l'oracle, indépendamment du module).
function transitionsOracle(tz, debut, fin) {
  const d = oracleDecalage(tz);
  const out = [];
  let prev = d(debut);
  for (let t = debut + HR; t <= fin; t += HR) {
    const o = d(t);
    if (o === prev) continue;
    let lo = t - HR;
    let hi = t;
    while (hi - lo > S) {
      const m = lo + Math.floor((hi - lo) / S / 2) * S;
      if (d(m) === prev) lo = m;
      else hi = m;
    }
    out.push({ T: hi, avant: prev, apres: o });
    prev = o;
  }
  return out;
}

// Fuseau synthétique : décalage initial o0, puis [[instant, décalage], …] triés.
function synth(o0, transitions) {
  return (t) => {
    let o = o0;
    for (const [instant, v] of transitions) {
      if (t >= instant) o = v;
      else break;
    }
    return o;
  };
}
// Lance un programme dans un sous-processus (ESM), sans hérédité de NODE_OPTIONS.
function lancer(programme, env = {}, cwd = root) {
  const base = { ...process.env, NODE_OPTIONS: "" };
  delete base.SONDE_LOG;
  return spawnSync(process.execPath, ["--input-type=module", "-e", programme], { cwd, env: { ...base, ...env }, encoding: "utf8", timeout: 60_000 });
}
const lancerJson = (programme, env) => {
  const r = lancer(programme, env);
  assert.equal(r.status, 0, `sous-processus en échec : ${r.stderr}`);
  return JSON.parse(r.stdout);
};

// ---------------------------------------------------------------------------
// T1 — fuseau valide et repli
// ---------------------------------------------------------------------------
test("F2c-1 T1 : fuseaux IANA acceptés, valeurs refusées, repli sur Africa/Douala", () => {
  assert.equal(T.FUSEAU_PAR_DEFAUT, "Africa/Douala");
  for (const f of ["Africa/Douala", "Europe/Paris", "UTC", "America/Argentina/Buenos_Aires", "Etc/GMT+1", "Etc/GMT-14", "Pacific/Apia"]) {
    assert.equal(T.fuseauValide(f), true, f);
    assert.equal(T.fuseauMarque(f), f);
  }
  for (const f of ["", "Paris", "Europe/Nowhere", "../etc", " Europe/Paris", "Europe/Paris ", "Europe/Paris\n", `Europe/${"a".repeat(94)}`, null, undefined, 42, {}, []]) {
    assert.equal(T.fuseauValide(f), false, String(f));
    assert.equal(T.fuseauMarque(f), "Africa/Douala");
  }
  // Un fuseau refusé n'est jamais un échec : calcul fait à Douala.
  assert.deepEqual(T.instantCivil("2026-12-10", "18:00", "Pas/Un_Fuseau"), T.instantCivil("2026-12-10", "18:00", "Africa/Douala"));
});

// ---------------------------------------------------------------------------
// T2 — parties civiles et date civile
// ---------------------------------------------------------------------------
test("F2c-1 T2 : partiesCiviles et dateCivile (fuseau, minuit = 00, troncature, décalage à la seconde)", () => {
  assert.deepEqual(T.partiesCiviles(Z("2026-12-09T23:30:00Z"), "Africa/Douala"), { annee: 2026, mois: 12, jour: 10, heure: 0, minute: 30 });
  assert.equal(T.dateCivile(Z("2026-12-09T23:30:00Z"), "Africa/Douala"), "2026-12-10");
  assert.equal(T.dateCivile(Z("2026-12-09T23:30:00Z"), "UTC"), "2026-12-09");
  assert.equal(T.partiesCiviles(Z("2026-12-09T23:00:00Z"), "Africa/Douala").heure, 0, "minuit noté 0, jamais 24");
  assert.deepEqual(T.partiesCiviles(Z("2026-06-01T16:59:59.999Z"), "Africa/Douala"), { annee: 2026, mois: 6, jour: 1, heure: 17, minute: 59 }, "secondes et ms tronquées");
  assert.deepEqual(T.partiesCiviles(new Date(Z("2026-06-01T16:59:59.999Z")), "Africa/Douala"), { annee: 2026, mois: 6, jour: 1, heure: 17, minute: 59 }, "objet Date accepté");
  assert.deepEqual(T.partiesCiviles(Z("1971-06-01T12:00:00Z"), "Africa/Monrovia"), { annee: 1971, mois: 6, jour: 1, heure: 11, minute: 15 }, "−0:44:30, secondes tronquées");
  assert.equal(T.dateCivile(Z("2026-07-01T22:30:00Z"), "Europe/Paris"), "2026-07-02");
  assert.equal(T.dateCivile(Z("2026-07-01T22:30:00Z"), "America/New_York"), "2026-07-01");
});

// ---------------------------------------------------------------------------
// T3 — jourCivil
// ---------------------------------------------------------------------------
test("F2c-1 T3 : jourCivil (fin d'année, 29 février, n négatif, changements d'heure)", () => {
  assert.equal(T.jourCivil("Africa/Douala", Z("2026-12-31T22:59:00Z"), 1), "2027-01-01");
  assert.equal(T.jourCivil("UTC", Z("2028-02-28T12:00:00Z"), 1), "2028-02-29");
  assert.equal(T.jourCivil("UTC", Z("2028-02-28T12:00:00Z"), 2), "2028-03-01");
  assert.equal(T.jourCivil("UTC", Z("2027-02-28T12:00:00Z"), 1), "2027-03-01");
  assert.equal(T.jourCivil("Africa/Douala", Z("2026-03-01T12:00:00Z"), -1), "2026-02-28");
  assert.equal(T.jourCivil("Africa/Douala", Z("2026-03-01T12:00:00Z"), 0), "2026-03-01");
  assert.equal(T.jourCivil("Africa/Douala", Z("2026-03-01T12:00:00Z")), "2026-03-01", "n = 0 par défaut");
  assert.equal(T.jourCivil("Africa/Douala", Z("2026-03-01T12:00:00Z"), 14), "2026-03-15");
  for (const [tz, debut] of [["Europe/Paris", "2026-10-20T10:00:00Z"], ["America/New_York", "2026-10-25T15:00:00Z"], ["Europe/Paris", "2026-03-22T10:00:00Z"]]) {
    const jours = Array.from({ length: 14 }, (_, n) => T.jourCivil(tz, Z(debut), n));
    assert.equal(new Set(jours).size, 14, `${tz} : 14 dates distinctes`);
    for (let n = 1; n < 14; n++) assert.equal(Z(`${jours[n]}T00:00:00Z`) - Z(`${jours[n - 1]}T00:00:00Z`), 24 * HR, `${tz} : dates consécutives`);
  }
});

// ---------------------------------------------------------------------------
// T4 — instantCivil, cas normaux
// ---------------------------------------------------------------------------
test("F2c-1 T4 : instantCivil, cas normaux (Douala, Paris, New York, UTC, Katmandou, Monrovia)", () => {
  const cas = [
    ["2026-12-10", "18:00", "Africa/Douala", "2026-12-10T17:00:00.000Z"],
    ["2026-12-10", "18:00", "Europe/Paris", "2026-12-10T17:00:00.000Z"],
    ["2026-07-10", "18:00", "Europe/Paris", "2026-07-10T16:00:00.000Z"],
    ["2026-07-10", "18:00", "Africa/Douala", "2026-07-10T17:00:00.000Z"],
    ["2026-12-10", "18:00", "America/New_York", "2026-12-10T23:00:00.000Z"],
    ["2026-12-10", "18:00", "UTC", "2026-12-10T18:00:00.000Z"],
    ["2026-12-10", "18:00", "Asia/Kathmandu", "2026-12-10T12:15:00.000Z"],
    ["1971-06-01", "11:15", "Africa/Monrovia", "1971-06-01T11:59:30.000Z"],
  ];
  for (const [date, heure, tz, attendu] of cas) {
    const r = T.instantCivil(date, heure, tz);
    assert.deepEqual({ ...r, instant: ISO(r.instant) }, { instant: attendu, ajustement: null, date, heure }, `${tz} ${date} ${heure}`);
  }
  assert.notEqual(T.instantCivil("1971-06-01", "11:15", "Africa/Monrovia").instant % MN, 0, "Monrovia : instant exact, non multiple de 60 000 ms");
});

// ---------------------------------------------------------------------------
// T5 — heures inexistantes réelles (D-b)
// ---------------------------------------------------------------------------
test("F2c-1 T5 : heures inexistantes réelles → première minute valide suivante (Paris, New York, Lord Howe)", () => {
  const cas = [
    ["2026-03-29", "02:00", "Europe/Paris", "2026-03-29T01:00:00.000Z", "inexistante", "2026-03-29", "03:00"],
    ["2026-03-29", "02:30", "Europe/Paris", "2026-03-29T01:00:00.000Z", "inexistante", "2026-03-29", "03:00"],
    ["2026-03-29", "02:59", "Europe/Paris", "2026-03-29T01:00:00.000Z", "inexistante", "2026-03-29", "03:00"],
    ["2026-03-29", "01:59", "Europe/Paris", "2026-03-29T00:59:00.000Z", null, "2026-03-29", "01:59"],
    ["2026-03-29", "03:00", "Europe/Paris", "2026-03-29T01:00:00.000Z", null, "2026-03-29", "03:00"],
    ["2026-03-08", "02:15", "America/New_York", "2026-03-08T07:00:00.000Z", "inexistante", "2026-03-08", "03:00"],
    ["2026-10-04", "02:10", "Australia/Lord_Howe", "2026-10-03T15:30:00.000Z", "inexistante", "2026-10-04", "02:30"],
    ["2026-10-04", "02:30", "Australia/Lord_Howe", "2026-10-03T15:30:00.000Z", null, "2026-10-04", "02:30"],
  ];
  for (const [date, heure, tz, instant, ajustement, d2, h2] of cas) {
    const r = T.instantCivil(date, heure, tz);
    assert.deepEqual({ ...r, instant: ISO(r.instant) }, { instant, ajustement, date: d2, heure: h2 }, `${tz} ${date} ${heure}`);
  }
});

// ---------------------------------------------------------------------------
// T6 — Apia : journée entière supprimée
// ---------------------------------------------------------------------------
test("F2c-1 T6 : Apia, 30 décembre 2011 supprimé → 31 décembre 00:00, la date change", () => {
  for (const heure of ["00:00", "12:00", "23:59"]) {
    const r = T.instantCivil("2011-12-30", heure, "Pacific/Apia");
    assert.deepEqual({ ...r, instant: ISO(r.instant) }, { instant: "2011-12-30T10:00:00.000Z", ajustement: "inexistante", date: "2011-12-31", heure: "00:00" }, heure);
  }
  const avant = T.instantCivil("2011-12-29", "23:59", "Pacific/Apia");
  assert.deepEqual({ ...avant, instant: ISO(avant.instant) }, { instant: "2011-12-30T09:59:00.000Z", ajustement: null, date: "2011-12-29", heure: "23:59" });
  const apres = T.instantCivil("2011-12-31", "00:00", "Pacific/Apia");
  assert.deepEqual({ ...apres, instant: ISO(apres.instant) }, { instant: "2011-12-30T10:00:00.000Z", ajustement: null, date: "2011-12-31", heure: "00:00" });
});

// ---------------------------------------------------------------------------
// T7 — heures répétées réelles (D-b)
// ---------------------------------------------------------------------------
test("F2c-1 T7 : heures répétées réelles → première occurrence (Paris, New York, Lord Howe)", () => {
  const cas = [
    ["2026-10-25", "02:00", "Europe/Paris", "2026-10-25T00:00:00.000Z", "repetee"],
    ["2026-10-25", "02:30", "Europe/Paris", "2026-10-25T00:30:00.000Z", "repetee"],
    ["2026-10-25", "03:00", "Europe/Paris", "2026-10-25T02:00:00.000Z", null],
    ["2026-10-25", "01:59", "Europe/Paris", "2026-10-24T23:59:00.000Z", null],
    ["2026-11-01", "01:30", "America/New_York", "2026-11-01T05:30:00.000Z", "repetee"],
    ["2026-11-01", "02:00", "America/New_York", "2026-11-01T07:00:00.000Z", null],
    ["2026-04-05", "01:45", "Australia/Lord_Howe", "2026-04-04T14:45:00.000Z", "repetee"],
  ];
  for (const [date, heure, tz, instant, ajustement] of cas) {
    const r = T.instantCivil(date, heure, tz);
    assert.deepEqual({ ...r, instant: ISO(r.instant) }, { instant, ajustement, date, heure }, `${tz} ${date} ${heure}`);
  }
});

// ---------------------------------------------------------------------------
// T8 — données invalides → null (D-d)
// ---------------------------------------------------------------------------
test("F2c-1 T8 : donnée enregistrée invalide ou hors domaine → null, jamais d'heure de remplacement (D-d)", () => {
  const dates = ["", "2026-02-30", "2026-13-01", "2026-00-10", "2026-01-00", "2026-04-31", "0000-01-01", "0050-06-01", "1969-12-31", "2100-01-01", "10000-01-01", "2026-1-01", " 2026-01-01", "2026-01-01T", "2026/01/01"];
  for (const date of dates) assert.equal(T.instantCivil(date, "12:00", "UTC"), null, `date ${JSON.stringify(date)}`);
  const heures = ["", "24:00", "18h", "7:30", "18:00:00", "18:60", "18:5", " 18:00", "18:00 "];
  for (const heure of heures) assert.equal(T.instantCivil("2026-12-10", heure, "UTC"), null, `heure ${JSON.stringify(heure)}`);
  for (const v of [null, undefined, 20261210, {}, [], new Date(0), true]) {
    assert.equal(T.instantCivil(v, "12:00", "UTC"), null);
    assert.equal(T.instantCivil("2026-12-10", v, "UTC"), null);
  }
  // Aucune valeur de remplacement (ni 09:00, ni 18:00) pour une heure absente.
  assert.equal(T.instantCivil("2026-12-10", "", "Africa/Douala"), null);
  assert.equal(T.instantCivil("2026-12-10", undefined, "Africa/Douala"), null);
  // Bornes valides.
  assert.ok(T.instantCivil("2099-12-31", "12:00", "UTC"));
  assert.ok(T.instantCivil("1970-01-01", "12:00", "UTC"));
  assert.ok(T.instantCivil("2028-02-29", "12:00", "UTC"));
  assert.equal(T.instantCivil("2027-02-29", "12:00", "UTC"), null);
});

// ---------------------------------------------------------------------------
// T9 — erreurs de programmation
// ---------------------------------------------------------------------------
test("F2c-1 T9 : valeurs du code invalides → TypeError ou RangeError", () => {
  for (const f of [T.partiesCiviles, T.dateCivile]) {
    for (const v of ["2026-01-01", NaN, 1.5, Infinity, -Infinity, new Date("x"), null, undefined, {}, 10n]) assert.throws(() => f(v, "UTC"), TypeError, String(v));
    for (const v of [-1, Z("1969-12-31T23:59:59.999Z"), Z("2100-01-01T00:00:00.000Z"), Number.MAX_SAFE_INTEGER]) assert.throws(() => f(v, "UTC"), RangeError, String(v));
    assert.doesNotThrow(() => f(Z("1970-01-01T00:00:00.000Z"), "UTC"));
    assert.doesNotThrow(() => f(Z("2099-12-31T23:59:59.999Z"), "UTC"));
  }
  const t = Z("2026-06-01T12:00:00Z");
  for (const n of [1.5, "1", NaN, Infinity, null, 1n]) assert.throws(() => T.jourCivil("UTC", t, n), TypeError, String(n));
  assert.throws(() => T.jourCivil("UTC", t, 100001), RangeError);
  assert.throws(() => T.jourCivil("UTC", t, -100001), RangeError);
  assert.throws(() => T.jourCivil("UTC", t, 100000), RangeError, "résultat au-delà de 2099");
  assert.throws(() => T.jourCivil("UTC", Z("2099-12-31T12:00:00Z"), 1), RangeError);
  assert.throws(() => T.jourCivil("UTC", Z("1970-01-01T12:00:00Z"), -1), RangeError);
  assert.throws(() => T.jourCivil("UTC", "2026-06-01", 1), TypeError);
  assert.throws(() => T.resoudreHeureCivile(Z("2026-06-01T12:00:30Z"), () => 0), TypeError, "minute entière attendue");
  assert.throws(() => T.resoudreHeureCivile(Z("2026-06-01T12:00:00Z"), null), TypeError);
});

// ---------------------------------------------------------------------------
// T10 — aller-retour face à l'oracle indépendant (écart réel mesuré)
// ---------------------------------------------------------------------------
test("F2c-1 T10 : aller-retour face à un oracle Intl indépendant, première occurrence réelle et écart mesuré", (t) => {
  const zones = [
    ["Africa/Douala", "2026", 0], ["Europe/Paris", "2026", 2], ["America/New_York", "2026", 2],
    ["Australia/Lord_Howe", "2026", 2], ["Asia/Kathmandu", "2026", 0], ["Pacific/Apia", "2011", 3],
  ];
  const ecarts = {};
  let appels = 0;
  for (const [tz, an, nb] of zones) {
    const debut = Z(`${an}-01-01T00:00:00Z`);
    const fin = Z(`${Number(an) + 1}-01-01T00:00:00Z`);
    const trs = transitionsOracle(tz, debut, fin);
    assert.equal(trs.length, nb, `${tz} ${an} : ${nb} transitions attendues`);
    const proches = (x) => trs.some((tr) => Math.abs(x - tr.T) <= 3 * HR);
    // (1) Toute l'année par pas de 6 h, hors voisinage des transitions : t lui-même.
    for (let x = debut; x < fin; x += 6 * HR) {
      if (proches(x)) continue;
      const [date, heure] = oracleCle(x, tz).split(" ");
      const r = T.instantCivil(date, heure, tz);
      appels++;
      assert.deepEqual(r, { instant: x, ajustement: null, date, heure }, `${tz} ${ISO(x)}`);
    }
    for (const tr of trs) {
      assert.equal(tr.T % MN, 0, "transitions réelles sur des minutes entières");
      // (2) Chaque minute de T − 3 h à T + 3 h, dans l'ordre croissant : première et dernière occurrence.
      const premiere = new Map();
      const derniere = new Map();
      for (let x = tr.T - 3 * HR; x <= tr.T + 3 * HR; x += MN) {
        const k = oracleCle(x, tz);
        if (!premiere.has(k)) premiere.set(k, x);
        derniere.set(k, x);
      }
      for (let x = tr.T - 2 * HR; x <= tr.T + 2 * HR; x += MN) {
        const k = oracleCle(x, tz);
        const [date, heure] = k.split(" ");
        const r = T.instantCivil(date, heure, tz);
        appels++;
        const repetee = premiere.get(k) !== derniere.get(k);
        assert.deepEqual(r, { instant: premiere.get(k), ajustement: repetee ? "repetee" : null, date, heure }, `${tz} ${ISO(x)}`);
        if (repetee) {
          const ecart = derniere.get(k) - premiere.get(k);
          assert.equal(ecart, tr.avant - tr.apres, `${tz} : écart mesuré = différence réelle des décalages`);
          (ecarts[tz] ??= new Set()).add(ecart / MN);
        }
      }
      // (3) Minutes sautées : plus petit instant parcouru dont l'heure locale est ≥ la minute demandée.
      if (tr.apres > tr.avant) {
        const [dT, hT] = oracleCle(tr.T, tz).split(" ");
        for (let m = tr.T - MN + tr.avant + MN; m < tr.T + tr.apres; m += MN) {
          const [date, heure] = dh(m);
          const r = T.instantCivil(date, heure, tz);
          appels++;
          assert.deepEqual(r, { instant: tr.T, ajustement: "inexistante", date: dT, heure: hT }, `${tz} ${date} ${heure}`);
        }
      }
    }
  }
  assert.deepEqual([...ecarts["Australia/Lord_Howe"]], [30], "Lord Howe : 30 minutes, jamais une heure supposée");
  assert.deepEqual([...ecarts["Europe/Paris"]], [60]);
  assert.deepEqual([...ecarts["America/New_York"]], [60]);
  t.diagnostic(`T10 : ${appels} appels à instantCivil ; écarts mesurés (min) : ${JSON.stringify(Object.fromEntries(Object.entries(ecarts).map(([k, v]) => [k, [...v]])))}`);
});

// ---------------------------------------------------------------------------
// T11 — indépendance vis-à-vis de TZ et de la langue
// ---------------------------------------------------------------------------
const GRILLE = `
const T = await import(${JSON.stringify(MODULE_URL)});
const Z = (s) => Date.parse(s);
const out = [];
for (const [d, h, z] of [["2026-12-10","18:00","Africa/Douala"],["2026-07-10","18:00","Europe/Paris"],["2026-03-29","02:30","Europe/Paris"],["2026-10-25","02:30","Europe/Paris"],["2026-10-04","02:10","Australia/Lord_Howe"],["2011-12-30","12:00","Pacific/Apia"],["1971-06-01","11:15","Africa/Monrovia"],["2026-12-10","18:00","Asia/Kathmandu"]]) out.push(T.instantCivil(d, h, z));
for (const [t, z] of [["2026-12-09T23:30:00Z","Africa/Douala"],["2026-10-25T00:30:00Z","Europe/Paris"],["2026-03-08T07:00:00Z","America/New_York"]]) out.push(T.partiesCiviles(Z(t), z), T.dateCivile(Z(t), z), T.jourCivil(z, Z(t), 1), T.jourCivil(z, Z(t), -1));
out.push(new Intl.DateTimeFormat().resolvedOptions().locale, new Intl.DateTimeFormat().resolvedOptions().calendar);
console.log(JSON.stringify(out));
`;
test("F2c-1 T11 : résultats identiques quels que soient TZ et la langue du système", (t) => {
  const reference = lancerJson(GRILLE, { TZ: "UTC", LANG: "C", LC_ALL: "C" });
  const resultats = reference.slice(0, -2);
  assert.equal(resultats[0].instant, Z("2026-12-10T17:00:00Z"));
  assert.equal(resultats[2].heure, "03:00");
  assert.equal(resultats[5].date, "2011-12-31");
  const environnements = [
    { TZ: "Europe/Paris" }, { TZ: "America/New_York" }, { TZ: "Asia/Tokyo" }, { TZ: "Pacific/Apia" },
    { TZ: "UTC", LANG: "ar_EG.UTF-8", LC_ALL: "ar_EG.UTF-8" }, { TZ: "UTC", LANG: "th_TH.UTF-8", LC_ALL: "th_TH.UTF-8" },
  ];
  for (const env of environnements) {
    const r = lancerJson(GRILLE, env);
    assert.deepEqual(r.slice(0, -2), resultats, JSON.stringify(env));
    t.diagnostic(`T11 ${JSON.stringify(env)} : locale par défaut ${r.at(-2)}, calendrier par défaut ${r.at(-1)}`);
  }
  // Et dans ce processus (quelle que soit sa propre TZ).
  const ici = [];
  for (const [d, h, z] of [["2026-12-10", "18:00", "Africa/Douala"]]) ici.push(T.instantCivil(d, h, z));
  assert.deepEqual(ici[0], resultats[0]);
});

// ---------------------------------------------------------------------------
// T12 — aucun effet de bord à l'import
// ---------------------------------------------------------------------------
test("F2c-1 T12 : import sans écriture, connexion, processus, sortie ni minuteur", () => {
  const vide = fs.mkdtempSync(path.join(os.tmpdir(), "f2c1-cwd-"));
  const rapportDir = fs.mkdtempSync(path.join(os.tmpdir(), "f2c1-rapport-"));
  const rapport = path.join(rapportDir, "rapport.json");
  try {
    const espion = `
import fs from "node:fs"; import net from "node:net"; import tls from "node:tls"; import cp from "node:child_process"; import { syncBuiltinESMExports } from "node:module";
const ecrire = fs.writeFileSync; const ev = []; const lectures = [];
const piege = (obj, nom, etiquette) => { const o = obj[nom]; if (typeof o !== "function") return; obj[nom] = function (...a) { ev.push(etiquette + nom); return o.apply(this, a); }; };
// Ouverture : une lecture (mode "r") est permise et notée — le chargeur de modules de Node lit ainsi
// les sources ; toute ouverture en écriture, création ou ajout est interdite.
const C = fs.constants; const ECRIT = C.O_WRONLY | C.O_RDWR | C.O_CREAT | C.O_TRUNC | C.O_APPEND;
const ouverture = (obj, nom, etiquette) => { const o = obj[nom]; obj[nom] = function (p, flags, ...r) {
  const ecriture = typeof flags === "number" ? (flags & ECRIT) !== 0 : flags !== undefined && flags !== null && /[wa+]/.test(String(flags));
  if (ecriture) ev.push(etiquette + nom + " (écriture)"); else lectures.push(String(p));
  return o.call(this, p, flags, ...r); }; };
ouverture(fs, "openSync", "fs."); ouverture(fs, "open", "fs."); ouverture(fs.promises, "open", "fs.promises.");
for (const n of ["writeFileSync","writeFile","appendFileSync","appendFile","mkdirSync","mkdir","rmSync","rm","unlinkSync","unlink","renameSync","rename","createWriteStream","copyFileSync","symlinkSync","truncateSync","mkdtempSync"]) piege(fs, n, "fs.");
for (const n of ["writeFile","appendFile","mkdir","rm","unlink","rename","copyFile","mkdtemp"]) piege(fs.promises, n, "fs.promises.");
for (const n of ["connect","createConnection"]) piege(net, n, "net.");
piege(net.Socket.prototype, "connect", "socket.");
piege(tls, "connect", "tls.");
for (const n of ["spawn","spawnSync","exec","execSync","execFile","execFileSync","fork"]) piege(cp, n, "child_process.");
syncBuiltinESMExports();
process.on("exit", () => { ecrire(process.env.F2C1_RAPPORT, JSON.stringify({ ev, lectures, charge: globalThis.__charge ?? null })); });
`;
    const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("JURGENITA_") && k !== "SONDE_LOG"));
    const r = spawnSync(process.execPath, ["--import", `data:text/javascript,${encodeURIComponent(espion)}`, "--input-type=module", "-e", `const m = await import(${JSON.stringify(MODULE_URL)}); globalThis.__charge = Object.keys(m).sort().join(",");`], {
      cwd: vide, env: { ...env, NODE_OPTIONS: "", F2C1_RAPPORT: rapport }, encoding: "utf8", timeout: 5000,
    });
    assert.equal(r.signal, null, "arrêt naturel en moins de 5 s (aucun minuteur actif)");
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stdout, "", "aucune sortie standard");
    assert.equal(r.stderr, "", "aucune sortie d'erreur");
    const res = JSON.parse(fs.readFileSync(rapport, "utf8"));
    assert.deepEqual(res.ev, [], "aucune écriture, connexion ni processus");
    // Lectures : uniquement les sources chargées par Node (le module, entrees.js, zod) — jamais data/.
    // Selon la version de Node, le chargeur de modules lit les sources par des fonctions fs espionnables
    // (Node 22) ou internes (Node 20) : une liste vide est donc acceptée, chaque lecture observée est vérifiée.
    const sources = res.lectures.map((p) => (p.startsWith("file:") ? fileURLToPath(p) : p));
    for (const p of sources) {
      const rel = path.relative(root, p).split(path.sep).join("/");
      assert.ok(rel === "src/temps.js" || rel === "src/entrees.js" || rel.startsWith("node_modules/zod/"), `lecture inattendue : ${rel}`);
    }
    assert.equal(res.charge, "ErreurTemps,FUSEAU_PAR_DEFAUT,dateCivile,fuseauMarque,fuseauValide,instantCivil,instantCivilAvec,jourCivil,partiesCiviles,resoudreHeureCivile", "module réellement chargé, API attendue");
    assert.deepEqual(fs.readdirSync(vide), [], "aucun fichier créé dans le dossier courant");
  } finally {
    fs.rmSync(vide, { recursive: true, force: true });
    fs.rmSync(rapportDir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// T13 — garde-fou sur le source
// ---------------------------------------------------------------------------
test("F2c-1 T13 : source sans API d'heure locale, sans Date.UTC direct, import unique, options Intl imposées", () => {
  const brut = fs.readFileSync(MODULE, "utf8").replace(/\r\n/g, "\n");
  const code = brut.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "").replace(/\s\/\/ .*$/gm, "");
  const interdits = [
    /\bget(Hours|Minutes|Seconds|Date|Day|Month|FullYear|Year|TimezoneOffset)\(/, /\bset(Hours|Minutes|Seconds|Date|Month|FullYear|Year)\(/,
    /\btoDateString\(/, /\btoTimeString\(/, /\btoLocale\w*\(/, /\bDate\.parse\(/, /\bDate\.UTC\(/, /\bDate\.now\(/,
    /new Date\(\s*["'`]/, /\bhour12\b/, /\bprocess\./, /\bconsole\./, /\bset(Timeout|Interval|Immediate)\(/,
  ];
  for (const re of interdits) assert.ok(!re.test(code), `motif interdit : ${re}`);
  const imports = [...code.matchAll(/^import\s.*?from\s+["']([^"']+)["']/gm)].map((m) => m[1]);
  assert.deepEqual(imports, ["./entrees.js"]);
  assert.ok(!/\bimport\(/.test(code), "aucun import dynamique");
  assert.match(code, /calendar: "gregory"/);
  assert.match(code, /numberingSystem: "latn"/);
  assert.match(code, /hourCycle: "h23"/);
  assert.match(code, /new Intl\.DateTimeFormat\("en-US"/);
  assert.equal((code.match(/new Intl\.DateTimeFormat\(/g) || []).length, 1, "un seul gabarit de formateur");
  // L'en-tête documente précision, domaine, garanties et limite résiduelle.
  for (const mot of ["Précision : la minute", "1970-01-01T00:00:00.000Z", "2099-12-31T23:59:59.999Z", "G1", "G2", "G3", "G4", "Limite résiduelle", "Hypothèse H"]) assert.ok(brut.includes(mot), mot);
});

// ---------------------------------------------------------------------------
// T14 — parité avec l'interface (public/app.js, F2b)
// ---------------------------------------------------------------------------
test("F2c-1 T14 : parité avec demainCivil et fuseauValide de public/app.js", () => {
  const source = fs.readFileSync(path.join(root, "public", "app.js"), "utf8").replace(/\r\n/g, "\n");
  const m = source.match(/^\/\/ ---- F2b : fonctions pures[^\n]*\n([\s\S]*?)^\/\/ ---- fin des fonctions pures F2b ----$/m);
  assert.ok(m, "bloc des fonctions pures F2b introuvable");
  const front = vm.runInNewContext(`${m[1]}\n({ fuseauValide, demainCivil })`);
  const zones = ["Africa/Douala", "Europe/Paris", "America/New_York", "Australia/Lord_Howe", "Asia/Kathmandu", "Pacific/Apia", "UTC", "Asia/Tokyo", "", "Invalide/Zone"];
  const instants = [];
  for (let x = Z("2026-01-01T00:00:00Z"); x < Z("2027-01-01T00:00:00Z"); x += 37 * HR) instants.push(x);
  for (const iso of ["2026-03-28T23:30:00Z", "2026-03-29T00:59:59Z", "2026-03-29T01:00:00Z", "2026-10-24T22:30:00Z", "2026-10-25T00:30:00Z", "2026-10-25T01:30:00Z", "2026-12-31T23:30:00Z", "2026-02-28T23:30:00Z"]) instants.push(Z(iso));
  let n = 0;
  for (const z of zones) {
    for (const x of instants) {
      assert.equal(T.jourCivil(z, x, 1), front.demainCivil(z, new Date(x)), `${z} ${ISO(x)}`);
      n++;
    }
  }
  assert.ok(n > 2000);
  for (const f of ["Africa/Douala", "Europe/Paris", "UTC", "Etc/GMT+1", "America/Argentina/Buenos_Aires", "", "Paris", "Europe/Nowhere", "../etc", " Europe/Paris", "Europe/Paris\n", null, 42, `Europe/${"a".repeat(94)}`]) {
    assert.equal(T.fuseauValide(f), front.fuseauValide(f), String(f));
  }
});

// ---------------------------------------------------------------------------
// T15 — branchement sur le code de production limité à une liste fermée
// (F2c-2 : programmateur, approbation, serveur ; jamais l'interface public/)
// ---------------------------------------------------------------------------
test("F2c-1 T15 : seuls server.js, src/approbation.js et src/publisher.js importent src/temps.js (jamais public/)", () => {
  const fichiers = [path.join(root, "server.js")];
  const parcourir = (dir) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) parcourir(p);
      else if (/\.m?js$/.test(e.name) && p !== MODULE) fichiers.push(p);
    }
  };
  parcourir(path.join(root, "src"));
  parcourir(path.join(root, "public"));
  const AUTORISES = new Map([
    ["server.js", /^const \{ fuseauMarque \} = await import\("\.\/src\/temps\.js"\);$/m],
    ["src/approbation.js", /^import \{ instantCivil, ErreurTemps \} from "\.\/temps\.js";$/m],
    ["src/publisher.js", /^import \{ fuseauMarque \} from "\.\/temps\.js";$/m],
  ]);
  const importeurs = [];
  for (const f of fichiers) {
    const rel = path.relative(root, f).split(path.sep).join("/");
    const src = fs.readFileSync(f, "utf8");
    if (!/temps\.js/.test(src)) continue;
    importeurs.push(rel);
    assert.ok(AUTORISES.has(rel), `import non autorisé de temps.js : ${rel}`);
    assert.ok(!rel.startsWith("public/"), rel);
    // Un seul chemin vers temps.js dans le code (chaîne), et c'est l'import attendu.
    assert.equal(src.match(/["'`][^"'`\n]*temps\.js["'`]/g)?.length ?? 0, 1, rel);
    assert.match(src, AUTORISES.get(rel), rel);
  }
  assert.deepEqual(importeurs.sort(), [...AUTORISES.keys()].sort(), "liste fermée exacte");
  assert.ok(fichiers.length > 20);
});

// ---------------------------------------------------------------------------
// T16 — cœur synthétique : non-monotonie
// ---------------------------------------------------------------------------
test("F2c-1 T16 : non-monotonie — refus sûr dans la fenêtre, résultat exact quand l'autre transition est hors fenêtre", () => {
  const naif = Z("2030-06-15T12:00:00Z");
  // (a) saut puis recul DANS la fenêtre (heure locale non monotone) : refus, jamais un résultat.
  assert.throws(() => T.resoudreHeureCivile(naif, synth(0, [[naif - 30 * MN, HR], [naif + 2 * HR, 30 * MN]])), T.ErreurTemps);
  // (b) recul 20 h avant (hors fenêtre) + saut dans la fenêtre contenant naif.
  const b = T.resoudreHeureCivile(naif, synth(2 * HR, [[naif - 20 * HR, 0], [naif - 30 * MN, HR]]));
  assert.deepEqual(b, { instant: naif - 30 * MN, ajustement: "inexistante", local: naif + 30 * MN });
  // (c) heure répétée dans la fenêtre + saut 20 h après (hors fenêtre) : première occurrence.
  const c = T.resoudreHeureCivile(naif, synth(HR, [[naif - 20 * MN, 0], [naif + 20 * HR, 2 * HR]]));
  assert.deepEqual(c, { instant: naif - HR, ajustement: "repetee", local: naif });
  // (d) transition pile sur un échantillon horaire, juste après, juste avant le suivant.
  const debut = naif - 16 * HR;
  const attendus = {
    [debut + 16 * HR]: { instant: naif, ajustement: "inexistante", local: naif + HR }, // pile sur l'échantillon central
    [debut + 15 * HR + S]: { instant: naif - HR + MN, ajustement: "inexistante", local: naif + MN }, // 1 s après un échantillon
    [debut + 16 * HR - S]: { instant: naif, ajustement: "inexistante", local: naif + HR }, // 1 s avant l'échantillon suivant
    [debut]: { instant: naif - HR, ajustement: null, local: naif }, // premier échantillon
    [debut + 32 * HR]: { instant: naif, ajustement: null, local: naif }, // dernier échantillon
  };
  for (const [Tr, attendu] of Object.entries(attendus)) {
    const d = synth(0, [[Number(Tr), HR]]);
    assert.deepEqual(T.resoudreHeureCivile(naif, d), attendu, ISO(Number(Tr)));
    const oracle = oracleAnalytique(naif, 0, [[Number(Tr), HR]]);
    assert.deepEqual(attendu, { instant: oracle.instant, ajustement: oracle.ajustement, local: oracle.local }, "attente confirmée par l'oracle analytique");
  }
});

// ---------------------------------------------------------------------------
// T17 — arrêt par sécurité (G1, G3) et priorité d'ErreurTemps
// ---------------------------------------------------------------------------
test("F2c-1 T17 : incohérences → ErreurTemps (jamais un instant), prioritaire sur null", () => {
  const naif = Z("2030-06-15T12:00:00Z");
  const cas = {
    "deux transitions visibles": synth(0, [[naif - 5 * HR, HR], [naif + 5 * HR, 0]]),
    "deux sauts ambigus": synth(0, [[naif - 30 * MN, 2 * HR], [naif + 30 * MN, -HR], [naif + 3 * HR, 2 * HR]]),
    "décalage de 16 h": () => 16 * HR,
    "décalage −15 h 1 s": () => -(15 * HR + S),
    "décalage non entier": () => 1.5,
    "décalage NaN": () => NaN,
    "décalage chaîne": () => "3600000",
    "décalage non multiple de la seconde": () => HR + 1,
    "valeur incohérente juste après la transition": (t) => (t < naif - 30 * MN ? 0 : t === naif - 30 * MN ? HR : 2 * HR),
  };
  for (const [nom, d] of Object.entries(cas)) assert.throws(() => T.resoudreHeureCivile(naif, d), T.ErreurTemps, nom);
  // Priorité : incohérence ET résultat qui serait hors domaine → ErreurTemps, pas null.
  assert.throws(() => T.instantCivilAvec("2099-12-31", "23:59", () => 16 * HR), T.ErreurTemps);
  assert.throws(() => T.instantCivilAvec("1970-01-01", "00:00", () => 16 * HR), T.ErreurTemps);
  // Une donnée invalide reste null (contrôlée avant tout calcul).
  assert.equal(T.instantCivilAvec("2026-02-30", "12:00", () => 16 * HR), null);
  assert.ok(new T.ErreurTemps("x") instanceof Error);
  assert.equal(new T.ErreurTemps("x").name, "ErreurTemps");
});

// ---------------------------------------------------------------------------
// T18 — limite résiduelle documentée : cantonnée à G2
// ---------------------------------------------------------------------------
test("F2c-1 T18 : aller-retour caché entre deux échantillons — G1 tient, seule G2 peut être fausse", () => {
  // Aller-retour caché : +30 min de X à X + 10 min, puis retour à 0.
  // (Avec un aller-retour de +1 h, la première occurrence tomberait toujours sur
  // l'échantillon « naif − 1 h » et serait donc visible.)
  const X = Z("2030-06-15T11:07:00Z");
  const d = synth(0, [[X, 30 * MN], [X + 10 * MN, 0]]);
  // Minutes locales de [X + 30, X + 40) : deux occurrences réelles ; le module ne voit que la seconde.
  const n1 = X + 35 * MN;
  for (let k = -16; k <= 16; k++) assert.equal(d(n1 + k * HR), 0, "aucun échantillon horaire ne voit l'aller-retour");
  const r = T.resoudreHeureCivile(n1, d);
  assert.equal(r.instant + d(r.instant), n1, "G1 : heure locale exacte");
  assert.equal(r.instant, n1, "occurrence renvoyée : la seconde (G2 fausse, documenté)");
  assert.equal(r.ajustement, null, "ajustement absent (G2 fausse, documenté)");
  const vraiePremiere = n1 - 30 * MN;
  assert.equal(vraiePremiere + d(vraiePremiere), n1, "la vraie première occurrence existe bien");
  // Minutes locales de [X, X + 10) : inexistantes ; le module ne renvoie jamais un instant faux.
  assert.throws(() => T.resoudreHeureCivile(X + 5 * MN, d), T.ErreurTemps);
  // Mention de la limite dans l'en-tête du module.
  assert.match(fs.readFileSync(MODULE, "utf8"), /Limite résiduelle : un aller-retour d'horloge/);
});

// ---------------------------------------------------------------------------
// T19 — décalage à la seconde avec saut : vérifications 5a et 5b distinctes
// ---------------------------------------------------------------------------
test("F2c-1 T19 : saut vers un décalage à la seconde → première minute locale entière après la transition", () => {
  const Tr = Z("2026-06-01T10:00:00Z");
  const o1 = HR;
  const o2 = HR + 44 * MN + 30 * S;
  const d = synth(o1, [[Tr, o2]]);
  const naif = (h, m) => Z(`2026-06-01T${deux(h)}:${deux(m)}:00Z`);
  for (const [h, m] of [[11, 20], [11, 0], [11, 44]]) {
    const r = T.resoudreHeureCivile(naif(h, m), d);
    assert.deepEqual(r, { instant: Tr + 30 * S, ajustement: "inexistante", local: naif(11, 45) }, `${h}:${m}`);
    // L'ancienne condition « local(r − 1 s) < naif » aurait échoué : r est après la transition.
    assert.ok(r.instant - S + d(r.instant - S) >= naif(h, m), "ancienne condition fausse dans ce cas");
    // 5a : le saut contient l'heure demandée ; 5b : minute entière, première après T.
    assert.ok(Tr - S + o1 < naif(h, m) && naif(h, m) < Tr + o2);
    assert.equal((r.instant + d(r.instant)) % MN, 0);
  }
  assert.deepEqual(T.instantCivilAvec("2026-06-01", "11:20", d), { instant: Tr + 30 * S, ajustement: "inexistante", date: "2026-06-01", heure: "11:45" });
  assert.deepEqual(T.resoudreHeureCivile(naif(11, 45), d), { instant: Tr + 30 * S, ajustement: null, local: naif(11, 45) }, "11:45 existe exactement");
  // Variante sans secondes : δ = 0, r = T.
  assert.deepEqual(T.resoudreHeureCivile(naif(11, 20), synth(o1, [[Tr, 2 * HR]])), { instant: Tr, ajustement: "inexistante", local: naif(12, 0) });
  // Variante incohérente : autre transition entre T et r → ErreurTemps.
  assert.throws(() => T.resoudreHeureCivile(naif(11, 20), synth(o1, [[Tr, o2], [Tr + 10 * S, o2 + 5 * MN]])), T.ErreurTemps);
});

// ---------------------------------------------------------------------------
// T20 — coût déterministe
// ---------------------------------------------------------------------------
test("F2c-1 T20 : au plus 34 lectures sans transition, 52 avec ; un formateur par fuseau, cache borné", async (t) => {
  const naif = Z("2030-06-15T12:00:00Z");
  const compter = (d) => {
    const c = { n: 0 };
    c.d = (x) => {
      c.n++;
      return d(x);
    };
    return c;
  };
  const mesures = {};
  const sans = compter(() => HR);
  T.resoudreHeureCivile(naif, sans.d);
  mesures.sans_transition = sans.n;
  const exact = compter(synth(HR, [[naif + 3 * HR, 2 * HR]]));
  T.resoudreHeureCivile(naif, exact.d);
  mesures.avec_transition_exacte = exact.n;
  const repetee = compter(synth(2 * HR, [[naif - 90 * MN, HR]]));
  assert.equal(T.resoudreHeureCivile(naif, repetee.d).ajustement, "repetee");
  mesures.heure_repetee = repetee.n;
  const saut = compter(synth(HR, [[naif - 70 * MN, 2 * HR]]));
  assert.equal(T.resoudreHeureCivile(naif, saut.d).ajustement, "inexistante");
  mesures.heure_inexistante = saut.n;
  assert.ok(mesures.sans_transition <= 34, JSON.stringify(mesures));
  for (const v of Object.values(mesures)) assert.ok(v <= 52, JSON.stringify(mesures));
  t.diagnostic(`T20 lectures du décalage par appel : ${JSON.stringify(mesures)}`);

  // Formateurs : instance neuve du module, constructeur Intl instrumenté.
  const Origine = Intl.DateTimeFormat;
  let crees = 0;
  class Compte extends Origine {
    constructor(...a) {
      super(...a);
      if (a[1]?.calendar === "gregory" && a[1]?.hourCycle === "h23") crees++; // gabarit du module seulement
    }
  }
  Intl.DateTimeFormat = Compte;
  try {
    const neuf = await import(`${MODULE_URL}?f2c1-compte`);
    for (let i = 0; i < 30; i++) neuf.instantCivil("2026-12-10", `1${i % 10}:00`, ["Africa/Douala", "Europe/Paris", "America/New_York"][i % 3]);
    assert.equal(crees, 3, "un seul formateur par fuseau");
    const autres = Intl.supportedValuesOf("timeZone").filter((z) => !["Africa/Douala", "Europe/Paris", "America/New_York"].includes(z) && neuf.fuseauValide(z)).slice(0, 100);
    for (const z of autres) neuf.dateCivile(Z("2026-06-01T12:00:00Z"), z);
    assert.equal(crees, 103);
    neuf.dateCivile(Z("2026-06-01T12:00:00Z"), "Africa/Douala");
    assert.equal(crees, 104, "cache borné à 100 : le plus ancien a été retiré");
  } finally {
    Intl.DateTimeFormat = Origine;
  }
});

// ---------------------------------------------------------------------------
// T21 — deux transitions en moins de 5 minutes, décalage final différent
// ---------------------------------------------------------------------------
test("F2c-1 T21 : 0 → +60 puis +60 → +30 en deux minutes → ErreurTemps, quelle que soit la position", () => {
  const naif = Z("2030-06-15T12:00:00Z");
  const debut = naif - 16 * HR;
  const cellule = debut + 15 * HR; // heure [cellule, cellule + 1 h] de la fenêtre
  const positions = { debut: cellule + S, milieu: cellule + 30 * MN, "juste avant l'échantillon": cellule + HR - 130 * S, "à cheval sur l'échantillon": cellule + HR - 60 * S };
  for (const [nom, T1] of Object.entries(positions)) {
    const d = synth(0, [[T1, HR], [T1 + 120 * S, 30 * MN]]);
    for (const n of [naif - 2 * HR, naif - HR, naif - 30 * MN, naif, naif + 30 * MN, naif + 2 * HR]) {
      assert.throws(() => T.resoudreHeureCivile(n, d), T.ErreurTemps, `${nom}, ${ISO(n)}`);
    }
  }
  // Variante : les deux transitions à trois heures d'écart → contrôle de H (échantillons).
  assert.throws(() => T.resoudreHeureCivile(naif, synth(0, [[naif - HR, HR], [naif + 2 * HR, 30 * MN]])), T.ErreurTemps);
  // Témoin : les mêmes transitions hors de la fenêtre n'empêchent rien.
  const loin = synth(0, [[naif + 20 * HR, HR], [naif + 20 * HR + 120 * S, 30 * MN]]);
  assert.deepEqual(T.resoudreHeureCivile(naif, loin), { instant: naif, ajustement: null, local: naif });
});

// ---------------------------------------------------------------------------
// T22 — hypothèse H : audit de la base du système, versions et contrôle croisé Intl
// ---------------------------------------------------------------------------
const ZONEINFO = "/usr/share/zoneinfo";
function lireTzif(buf) {
  if (buf.toString("latin1", 0, 4) !== "TZif") throw new Error("pas un fichier TZif");
  const entete = (o) => [20, 24, 28, 32, 36, 40].map((k) => buf.readUInt32BE(o + k));
  const [a, b, c, d, e, f] = entete(0);
  let o = 44 + d * 5 + e * 6 + f + c * 8 + b + a;
  if (buf.toString("latin1", o, o + 4) !== "TZif") throw new Error("pas de données 64 bits");
  const [isutc, isstd, leap, time, type, char] = entete(o);
  o += 44;
  const types = [];
  const tb = o + time * 9;
  for (let i = 0; i < type; i++) types.push(buf.readInt32BE(tb + i * 6));
  const transitions = [];
  for (let i = 0; i < time; i++) transitions.push([Number(buf.readBigInt64BE(o + i * 8)), types[buf[o + time * 8 + i]]]);
  const regle = buf.toString("latin1", tb + type * 6 + char + leap * 12 + isstd + isutc).trim();
  return { transitions, regle, initial: types[0] };
}
function lireRegle(s) {
  let i = 0;
  const nom = () => {
    if (s[i] === "<") i = s.indexOf(">", i) + 1;
    else while (i < s.length && /[A-Za-z]/.test(s[i])) i++;
  };
  const duree = () => {
    const m = /^([+-]?)(\d+)(?::(\d+))?(?::(\d+))?/.exec(s.slice(i));
    if (!m) throw new Error(`règle illisible : ${s}`);
    i += m[0].length;
    const v = Number(m[2]) * 3600 + Number(m[3] || 0) * 60 + Number(m[4] || 0);
    return m[1] === "-" ? -v : v;
  };
  nom();
  const std = -duree();
  if (i >= s.length) return { std };
  nom();
  let dst = std + 3600;
  if (i < s.length && s[i] !== ",") dst = -duree();
  const date = () => {
    i++;
    let r;
    let m;
    if ((m = /^M(\d+)\.(\d)\.(\d)/.exec(s.slice(i)))) r = { M: Number(m[1]), w: Number(m[2]), d: Number(m[3]) };
    else if ((m = /^J(\d+)/.exec(s.slice(i)))) r = { J: Number(m[1]) };
    else if ((m = /^(\d+)/.exec(s.slice(i)))) r = { n: Number(m[1]) };
    else throw new Error(`règle illisible : ${s}`);
    i += m[0].length;
    r.t = 7200;
    if (s[i] === "/") {
      i++;
      r.t = duree();
    }
    return r;
  };
  const debut = date();
  const fin = date();
  if (i !== s.length) throw new Error(`règle illisible : ${s}`);
  return { std, dst, debut, fin };
}
function jourRegle(r, an) {
  if (r.M) {
    const dow = new Date(Date.UTC(an, r.M - 1, 1)).getUTCDay();
    let j = 1 + ((r.d - dow + 7) % 7) + (r.w - 1) * 7;
    const dernier = new Date(Date.UTC(an, r.M, 0)).getUTCDate();
    while (j > dernier) j -= 7;
    return Date.UTC(an, r.M - 1, j) / 1000;
  }
  if (r.J) {
    const bis = (an % 4 === 0 && an % 100 !== 0) || an % 400 === 0;
    return Date.UTC(an, 0, 1) / 1000 + (r.J - 1 + (bis && r.J >= 60 ? 1 : 0)) * 86400;
  }
  return Date.UTC(an, 0, 1) / 1000 + r.n * 86400;
}
test("F2c-1 T22 : hypothèse H (≥ 48 h entre transitions) — démontrée seulement si base système = base de Node", (t) => {
  if (!fs.existsSync(ZONEINFO)) {
    t.skip(`H non démontrée dans cet environnement : ${ZONEINFO} absent (base de Node ${process.versions.tz})`);
    return;
  }
  let versionSysteme = null;
  try {
    versionSysteme = /^# version (\S+)/.exec(fs.readFileSync(path.join(ZONEINFO, "tzdata.zi"), "utf8").slice(0, 200))?.[1] ?? null;
  } catch {}
  if (!versionSysteme) {
    try {
      versionSysteme = fs.readFileSync(path.join(ZONEINFO, "+VERSION"), "utf8").trim() || null;
    } catch {}
  }
  if (!versionSysteme || versionSysteme !== process.versions.tz) {
    t.skip(`H non démontrée dans cet environnement : base système ${versionSysteme ?? "illisible"}, base de Node ${process.versions.tz}`);
    return;
  }
  const DEBUT = Date.UTC(1969, 11, 31) / 1000;
  const FIN = Date.UTC(2100, 0, 2) / 1000;
  let fichiers = 0;
  let paires = 0;
  let controles = 0;
  const sansFichier = [];
  const ecartsIntl = [];
  let min = { ecart: Infinity };
  for (const z of Intl.supportedValuesOf("timeZone")) {
    let tz;
    try {
      tz = lireTzif(fs.readFileSync(path.join(ZONEINFO, z)));
    } catch {
      sansFichier.push(z);
      continue;
    }
    fichiers++;
    const regle = lireRegle(tz.regle);
    const derniere = tz.transitions.length ? tz.transitions.at(-1)[0] : -Infinity;
    const evenements = [...tz.transitions];
    if (regle.debut) {
      const gen = [];
      for (let an = 1969; an <= 2100; an++) {
        gen.push([jourRegle(regle.debut, an) + regle.debut.t - regle.std, regle.dst]);
        gen.push([jourRegle(regle.fin, an) + regle.fin.t - regle.dst, regle.std]);
      }
      gen.sort((x, y) => x[0] - y[0]);
      for (const e of gen) if (e[0] > derniere) evenements.push(e);
    }
    let prec = tz.initial;
    const changements = [];
    for (const [instant, o] of evenements) {
      if (o !== prec) {
        changements.push({ instant, avant: prec, apres: o });
        prec = o;
      }
    }
    const dansPeriode = changements.filter((c) => c.instant >= DEBUT && c.instant < FIN);
    const d = oracleDecalage(z);
    for (const c of dansPeriode) {
      controles++;
      if (d(c.instant * S) !== c.apres * S || d((c.instant - 1) * S) !== c.avant * S) ecartsIntl.push(`${z} ${new Date(c.instant * S).toISOString()}`);
    }
    for (let k = 1; k < dansPeriode.length; k++) {
      paires++;
      const ecart = dansPeriode[k].instant - dansPeriode[k - 1].instant;
      if (ecart < min.ecart) min = { ecart, zone: z, le: new Date(dansPeriode[k - 1].instant * S).toISOString() };
    }
  }
  t.diagnostic(`T22 : base système ${versionSysteme} = base de Node ${process.versions.tz} ; ${fichiers} fuseaux audités, ${paires} paires, écart minimal ${(min.ecart / 3600).toFixed(1)} h (${min.zone}, ${min.le}) ; ${controles} transitions contrôlées avec Intl, ${ecartsIntl.length} écart(s) ; sans fichier propre : ${sansFichier.length} (${sansFichier.join(", ")})`);
  assert.ok(fichiers >= 300, "audit sur l'ensemble des fuseaux");
  assert.deepEqual(ecartsIntl.slice(0, 10), [], "base du système et Intl cohérentes sur toutes les transitions");
  assert.ok(min.ecart >= 48 * 3600, `H violée : ${JSON.stringify(min)}`);
});

// ---------------------------------------------------------------------------
// T23 — fuseaux synthétiques aléatoires face à un oracle analytique
// ---------------------------------------------------------------------------
function generateur(graine) {
  let s = graine >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let x = Math.imul(s ^ (s >>> 15), 1 | s);
    x = (x + Math.imul(x ^ (x >>> 7), 61 | x)) ^ x;
    return ((x ^ (x >>> 14)) >>> 0) / 4294967296;
  };
}
// Oracle analytique exact pour un fuseau synthétique (segments connus).
function oracleAnalytique(naif, o0, trs) {
  const segs = [];
  let a = -Infinity;
  let o = o0;
  for (const [instant, v] of trs) {
    segs.push({ a, b: instant, o });
    a = instant;
    o = v;
  }
  segs.push({ a, b: Infinity, o });
  const occ = segs.filter((g) => naif - g.o >= g.a && naif - g.o < g.b).map((g) => naif - g.o).sort((x, y) => x - y);
  if (occ.length) return { instant: occ[0], ajustement: occ.length > 1 ? "repetee" : null, local: naif };
  for (let i = 0; i < segs.length; i++) {
    const g = segs[i];
    if (g.b - S + g.o >= naif) {
      const localT = g.a + g.o; // > naif (sinon occurrence)
      const r = g.a + ((((MN - (localT % MN)) % MN) + MN) % MN);
      if (r >= g.b) return { indetermine: true };
      return { instant: r, ajustement: "inexistante", local: r + g.o, T: g.a, avant: segs[i - 1].o };
    }
  }
  return { indetermine: true };
}
// G1 vérifiée directement sur la liste des transitions.
function verifierG1(res, naif, o0, trs) {
  const d = synth(o0, trs);
  if (res.ajustement !== "inexistante") return res.instant + d(res.instant) === naif && res.local === naif;
  return trs.some(([Tr, oa], i) => {
    const ob = i === 0 ? o0 : trs[i - 1][1];
    if (!(oa > ob && Tr - S + ob < naif && naif < Tr + oa)) return false;
    const r = Tr + ((((MN - ((Tr + oa) % MN)) % MN) + MN) % MN);
    const autre = trs.some(([u], j) => j !== i && u > Tr && u <= r);
    return res.instant === r && !autre && res.local === r + oa;
  });
}
test("F2c-1 T23 : 2 000 fuseaux aléatoires — G1 toujours, G2 identique à l'oracle sous H", (t) => {
  const alea = generateur(0xf2c1);
  const entier = (n) => Math.floor(alea() * n);
  const base = Z("2030-01-01T00:00:00Z");
  const stats = { cas: 0, erreurs: 0, sous_H: 0, exacts: 0, repetees: 0, inexistantes: 0 };
  for (let k = 0; k < 2000; k++) {
    const naif = base + entier(365 * 24 * 60) * MN;
    const secondes = alea() < 0.3;
    const pas = secondes ? S : 15 * MN;
    let o = Math.round(((alea() * 2 - 1) * 12 * HR) / pas) * pas;
    const o0 = o;
    const trs = [];
    const ecart = () => {
      const choix = alea();
      return choix < 0.3 ? HR : choix < 0.55 ? -HR : choix < 0.7 ? 30 * MN : choix < 0.85 ? -30 * MN : (Math.round(((alea() * 2 - 1) * 3 * HR) / pas) || 1) * pas;
    };
    if (alea() < 0.5) {
      // Mode « réaliste » : une transition proche de naif (±2 h), d'autres loin (au-delà de 17 h).
      const avant = alea() < 0.3;
      if (avant) {
        o += ecart();
        trs.push([naif - (18 + entier(10)) * HR - entier(3600) * S, o]);
      }
      o += ecart();
      trs.push([naif + Math.round(((alea() * 2 - 1) * 2 * HR) / S) * S, o]);
      if (alea() < 0.3) {
        o += ecart();
        trs.push([naif + (18 + entier(10)) * HR + entier(3600) * S, o]);
      }
    } else {
      // Mode « chaotique » : 0 à 4 transitions n'importe où, parfois à quelques secondes d'écart,
      // parfois avec un décalage hors bornes.
      const nb = entier(5);
      let instant = naif + Math.round(((alea() * 2 - 1) * 20 * HR) / S) * S;
      const serre = alea() < 0.4;
      for (let i = 0; i < nb; i++) {
        instant = i === 0 ? instant : instant + (serre ? (1 + entier(600)) * S : (1 + entier(12 * 3600)) * S);
        o = alea() < 0.05 ? 16 * HR : o + ecart();
        trs.push([instant, o]);
      }
    }
    stats.cas++;
    const d = synth(o0, trs);
    let res;
    try {
      res = T.resoudreHeureCivile(naif, d);
    } catch (err) {
      assert.ok(err instanceof T.ErreurTemps, `cas ${k} : seule ErreurTemps est permise (${err})`);
      res = null;
      stats.erreurs++;
    }
    // (a) Sans condition : tout instant renvoyé respecte G1.
    if (res) assert.ok(verifierG1(res, naif, o0, trs), `cas ${k} : G1 violée ${JSON.stringify({ naif, o0, trs, res })}`);
    // (b) Sous H : au plus une transition dans [naif − 17 h, naif + 17 h], décalages dans ±15 h.
    const proches = trs.filter(([u]) => u >= naif - 17 * HR && u <= naif + 17 * HR).length;
    const bornes = [o0, ...trs.map((x) => x[1])].every((v) => Math.abs(v) <= 15 * HR);
    if (proches <= 1 && bornes) {
      stats.sous_H++;
      const attendu = oracleAnalytique(naif, o0, trs);
      assert.ok(!attendu.indetermine, `cas ${k} : oracle déterminé sous H`);
      assert.ok(res, `cas ${k} : aucun refus sous H`);
      assert.deepEqual(res, { instant: attendu.instant, ajustement: attendu.ajustement, local: attendu.local }, `cas ${k}`);
      stats[res.ajustement === "repetee" ? "repetees" : res.ajustement === "inexistante" ? "inexistantes" : "exacts"]++;
    }
  }
  assert.ok(stats.sous_H >= 1200 && stats.erreurs >= 300 && stats.repetees >= 15 && stats.inexistantes >= 20, JSON.stringify(stats));
  t.diagnostic(`T23 : ${JSON.stringify(stats)}`);

  // L'oracle analytique lui-même, contrôlé par force brute à la minute (20 fuseaux à minutes entières).
  const alea2 = generateur(0xb0e);
  let controles = 0;
  for (let k = 0; k < 20; k++) {
    const naif = base + Math.floor(alea2() * 365 * 24 * 60) * MN;
    const o0 = Math.round((alea2() * 2 - 1) * 12) * 30 * MN;
    const trs = [];
    let o = o0;
    let u = naif - 10 * HR + Math.floor(alea2() * 120) * MN;
    for (let i = 0; i < 1 + Math.floor(alea2() * 3); i++) {
      u += Math.floor(alea2() * 6 * 60) * MN + MN;
      o += [HR, -HR, 30 * MN, -30 * MN][Math.floor(alea2() * 4)];
      trs.push([u, o]);
    }
    const d = synth(o0, trs);
    let premiere = null;
    let premierSup = null;
    for (let x = naif - 17 * HR; x <= naif + 17 * HR; x += MN) {
      const l = x + d(x);
      if (premiere === null && l === naif) premiere = x;
      if (premierSup === null && l >= naif) premierSup = x;
    }
    const a = oracleAnalytique(naif, o0, trs);
    if (premiere !== null) assert.equal(a.instant, premiere, `force brute ${k} : première occurrence`);
    else assert.equal(a.instant, premierSup, `force brute ${k} : première minute valide`);
    controles++;
  }
  assert.equal(controles, 20);
});

// ---------------------------------------------------------------------------
// T24 — frontières du domaine (fuseaux positifs et négatifs)
// ---------------------------------------------------------------------------
const FRONTIERES = `
const T = await import(${JSON.stringify(MODULE_URL)});
const Z = (s) => Date.parse(s);
const ic = (d, h, z) => { const r = T.instantCivil(d, h, z); return r && { ...r, instant: new Date(r.instant).toISOString() }; };
const ok = (f) => { try { return f(); } catch (e) { return e.name; } };
console.log(JSON.stringify([
  ic("1970-01-01", "00:00", "Africa/Douala"), ic("1970-01-01", "01:00", "Africa/Douala"), ic("2099-12-31", "23:59", "Africa/Douala"),
  ok(() => T.partiesCiviles(Z("2099-12-31T23:30:00Z"), "Africa/Douala")), ok(() => T.dateCivile(Z("2099-12-31T23:30:00Z"), "Africa/Douala")),
  ok(() => T.jourCivil("Africa/Douala", Z("2099-12-31T23:30:00Z"), 0)), ok(() => T.jourCivil("Africa/Douala", Z("1970-01-01T00:00:00Z"), -1)),
  ic("1970-01-01", "13:59", "Etc/GMT-14"), ic("1970-01-01", "14:00", "Etc/GMT-14"),
  ok(() => T.dateCivile(Z("2099-12-31T09:59:00Z"), "Etc/GMT-14")), ok(() => T.dateCivile(Z("2099-12-31T10:00:00Z"), "Etc/GMT-14")),
  ic("1970-01-01", "00:00", "America/New_York"), ok(() => T.dateCivile(Z("1970-01-01T00:00:00Z"), "America/New_York")),
  ic("2099-12-31", "18:59", "America/New_York"), ic("2099-12-31", "19:00", "America/New_York"),
  ic("2099-12-31", "11:59", "Etc/GMT+12"), ic("2099-12-31", "12:00", "Etc/GMT+12"),
  ok(() => T.dateCivile(Z("1970-01-01T11:59:00Z"), "Etc/GMT+12")), ok(() => T.dateCivile(Z("1970-01-01T12:00:00Z"), "Etc/GMT+12")),
  ic("1970-01-01", "00:00", "Africa/Monrovia"), ok(() => T.dateCivile(Z("1970-01-01T00:44:29Z"), "Africa/Monrovia")),
]));
`;
test("F2c-1 T24 : frontières 1970/2099 — instant UTC et date civile effective, fuseaux positifs et négatifs", () => {
  const attendu = [
    null,
    { instant: "1970-01-01T00:00:00.000Z", ajustement: null, date: "1970-01-01", heure: "01:00" },
    { instant: "2099-12-31T22:59:00.000Z", ajustement: null, date: "2099-12-31", heure: "23:59" },
    "RangeError", "RangeError", "RangeError", "RangeError",
    null,
    { instant: "1970-01-01T00:00:00.000Z", ajustement: null, date: "1970-01-01", heure: "14:00" },
    "2099-12-31", "RangeError",
    { instant: "1970-01-01T05:00:00.000Z", ajustement: null, date: "1970-01-01", heure: "00:00" },
    "RangeError",
    { instant: "2099-12-31T23:59:00.000Z", ajustement: null, date: "2099-12-31", heure: "18:59" },
    null,
    { instant: "2099-12-31T23:59:00.000Z", ajustement: null, date: "2099-12-31", heure: "11:59" },
    null,
    "RangeError", "1970-01-01",
    { instant: "1970-01-01T00:44:30.000Z", ajustement: null, date: "1970-01-01", heure: "00:00" },
    "RangeError",
  ];
  for (const TZ of ["UTC", "Asia/Tokyo", "America/New_York"]) assert.deepEqual(lancerJson(FRONTIERES, { TZ }), attendu, `TZ=${TZ}`);

  // Synthétiques (instantCivilAvec).
  const T2099 = Z("2099-12-31T23:30:00Z");
  const d2099 = synth(0, [[T2099, HR]]);
  // Heure inexistante le 31/12/2099 → première minute valide le 01/01/2100 00:30, instant 23:30Z DANS le domaine.
  assert.equal(T.resoudreHeureCivile(Z("2099-12-31T23:45:00Z"), d2099).instant, T2099, "instant UTC dans le domaine");
  assert.equal(T.instantCivilAvec("2099-12-31", "23:45", d2099), null, "date civile effective 2100 → null");
  assert.deepEqual(T.instantCivilAvec("2099-12-31", "23:29", d2099), { instant: Z("2099-12-31T23:29:00Z"), ajustement: null, date: "2099-12-31", heure: "23:29" });
  // Heure répétée : première occurrence avant 1970, seconde après → null, jamais la seconde.
  const d1970 = synth(HR, [[Z("1970-01-01T00:30:00Z"), 0]]);
  assert.equal(T.resoudreHeureCivile(Z("1970-01-01T00:45:00Z"), d1970).ajustement, "repetee");
  assert.equal(T.instantCivilAvec("1970-01-01", "00:45", d1970), null);
  // Heure inexistante dont la minute valide suivante dépasse 2099-12-31T23:59:59.999Z → null.
  // (o1 = −1 h, o2 = 0, T = 2100-01-01T00:00:30Z : heures sautées de 2099-12-31 23:00:30 à 2100-01-01 00:00:30 locales.)
  const dFin = synth(-HR, [[Z("2100-01-01T00:00:30Z"), 0]]);
  const rFin = T.resoudreHeureCivile(Z("2099-12-31T23:59:00Z"), dFin);
  assert.deepEqual([rFin.instant, rFin.ajustement], [Z("2100-01-01T00:01:00Z"), "inexistante"], "minute valide suivante au-delà du domaine des instants");
  assert.equal(T.instantCivilAvec("2099-12-31", "23:59", dFin), null);
  // Incohérence ET hors domaine → ErreurTemps prioritaire.
  assert.throws(() => T.instantCivilAvec("2099-12-31", "23:45", synth(0, [[T2099, HR], [T2099 + 10 * S, 2 * HR]])), T.ErreurTemps);
});
