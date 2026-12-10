// Lot F2c-1 — module de temps côté serveur (aucune entrée/sortie, aucun effet
// de bord au chargement). Convertit une date et une heure CIVILES d'une marque
// (fuseau IANA, Africa/Douala par défaut) en instant UTC, et inversement, sans
// jamais dépendre du fuseau du serveur (variable TZ) ni de sa langue.
//
// Précision : la minute. Les dates et heures civiles échangées sont
// « AAAA-MM-JJ » et « HH:MM » ; l'instant renvoyé est le début exact (en ms)
// de la minute locale demandée. Les décalages UTC sont lus à la seconde près
// (ex. Monrovia −0:44:30 jusqu'en 1972) : l'instant n'est alors pas un
// multiple de 60 000 ms, mais il reste exact. Les secondes et millisecondes
// d'un instant donné sont tronquées vers la minute locale en cours.
// Aller-retour : instantCivil(partiesCiviles(t)) donne la PREMIÈRE occurrence
// réelle de la minute locale de t (t lui-même si t tombe sur une minute
// locale entière et n'est pas une occurrence ultérieure d'une heure répétée ;
// sinon un instant antérieur, de l'écart réel de la transition).
//
// Domaine (en dehors, rien n'est garanti) :
// - instants : de 1970-01-01T00:00:00.000Z à 2099-12-31T23:59:59.999Z ;
// - dates civiles : du 1970-01-01 au 2099-12-31, dans le fuseau concerné ;
// - domaine effectif d'un fuseau = les deux à la fois (un fuseau positif perd
//   le début du 1er janvier 1970 local, un fuseau négatif la fin du
//   31 décembre 2099 local).
// Les lectures internes du décalage (fenêtre de ±16 h) peuvent sortir du
// domaine : la période auditée pour l'hypothèse H couvre 1969-12-31 → 2100-01-02.
//
// Règle de retour (l'échec dépend de l'origine de la valeur fautive) :
// - null : donnée enregistrée (date, heure) invalide ou hors domaine, ou
//   résultat de instantCivil hors du domaine effectif (instant UTC OU date
//   civile effective) — jamais de valeur de remplacement (D-d) ;
// - TypeError / RangeError : valeur du code (maintenant, n) de mauvais type ou
//   hors domaine, ou résultat civil de partiesCiviles, dateCivile, jourCivil
//   hors du domaine civil ;
// - ErreurTemps : incohérence (décalage hors ±15 h, plusieurs transitions,
//   saut ambigu, contrôle final en échec) — toujours prioritaire sur null ;
// - fuseau invalide ou vide : jamais d'échec, repli sur Africa/Douala (D-a).
//
// Changements d'heure (D-b) : heure inexistante → première minute locale
// entière valide qui suit (ajustement "inexistante", la date peut changer :
// Apia, 30 décembre 2011) ; heure répétée → première occurrence (ajustement
// "repetee").
//
// Hypothèse H : deux transitions consécutives d'un même fuseau sont séparées
// d'au moins 48 h (mesuré : 167 h, base des fuseaux 2026e, 1970-2100, règles
// annuelles comprises ; contrôlé par le test T22 quand la base du système a la
// même version que celle de Node). La fenêtre de recherche durant 32 h, elle
// contient alors au plus une transition.
//
// Garanties :
// - G1 (sans condition) : tout instant renvoyé a l'heure locale exacte — soit
//   local(r) = heure demandée, soit r est la première minute locale entière
//   après une transition qui avance l'horloge et dont le saut contient l'heure
//   demandée. Sinon : ErreurTemps.
// - G2 (sous H) : r est la PREMIÈRE occurrence (ou la première minute valide
//   suivante) et `ajustement` est exact.
// - G3 (sans condition) : les violations de H visibles (plus d'un changement
//   dans les échantillons horaires, plusieurs transitions dans une même heure)
//   lèvent ErreurTemps.
// - G4 (sans condition) : aucun résultat hors du domaine effectif.
// Limite résiduelle : un aller-retour d'horloge qui revient au même décalage
// entre deux échantillons horaires et échappe aux contrôles est invisible ; il
// ne peut fausser que G2 (occurrence plus tardive, ajustement absent), jamais
// G1. Aucune donnée réelle connue ne contient un tel cas (H).
import { fuseauValide } from "./entrees.js";

export { fuseauValide };
export const FUSEAU_PAR_DEFAUT = "Africa/Douala";

export class ErreurTemps extends Error {
  constructor(message) {
    super(message);
    this.name = "ErreurTemps";
  }
}

const S = 1000;
const M = 60 * S;
const H = 60 * M;
const DECALAGE_MAX = 15 * H;
const FENETRE = 16 * H;
const ANNEE_MIN = 1970;
const ANNEE_MAX = 2099;

// Instant UTC à partir de parties civiles, sans Date.UTC (qui interprète les
// années 0 à 99 comme 1900 à 1999) : setUTCFullYear accepte toute année et
// normalise les débordements (jour 32, mois 13…).
function utc(annee, mois, jour, heure = 0, minute = 0, seconde = 0) {
  const d = new Date(0);
  d.setUTCFullYear(annee, mois - 1, jour);
  d.setUTCHours(heure, minute, seconde, 0);
  return d.getTime();
}

const INSTANT_MIN = utc(ANNEE_MIN, 1, 1);
const INSTANT_MAX = utc(ANNEE_MAX + 1, 1, 1) - 1;
const mod = (x, m) => ((x % m) + m) % m;
const deux = (n) => String(n).padStart(2, "0");
const quatre = (n) => String(n).padStart(4, "0");

// Un fuseau présent dans le cache des formateurs a déjà été validé (seuls des
// fuseaux retenus par fuseauMarque y entrent) : pas de nouvelle validation.
export function fuseauMarque(fuseau) {
  if (typeof fuseau === "string" && formateurs.has(fuseau)) return fuseau;
  return fuseauValide(fuseau) ? fuseau : FUSEAU_PAR_DEFAUT;
}

// ---------------------------------------------------------------------------
// Lecture Intl : un seul gabarit, options imposées et vérifiées.
// ---------------------------------------------------------------------------
const OPTIONS = {
  calendar: "gregory", numberingSystem: "latn", hourCycle: "h23",
  year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit",
};
const CHAMPS = ["year", "month", "day", "hour", "minute", "second"];
const CACHE_MAX = 100;
const formateurs = new Map();

function formateur(fuseau) {
  const connu = formateurs.get(fuseau);
  if (connu) return connu;
  const f = new Intl.DateTimeFormat("en-US", { ...OPTIONS, timeZone: fuseau });
  const r = f.resolvedOptions();
  if (r.calendar !== "gregory" || r.numberingSystem !== "latn" || r.hourCycle !== "h23") {
    throw new ErreurTemps("Formatage des dates indisponible (calendrier, chiffres ou cycle horaire inattendus).");
  }
  if (formateurs.size >= CACHE_MAX) formateurs.delete(formateurs.keys().next().value);
  formateurs.set(fuseau, f);
  return f;
}

// Parties civiles brutes (sans contrôle de domaine), lues strictement.
function partiesIntl(t, fuseau) {
  const p = {};
  for (const x of formateur(fuseau).formatToParts(t)) {
    if (x.type === "literal") continue;
    if (!CHAMPS.includes(x.type) || x.type in p || !/^[0-9]+$/.test(x.value)) {
      throw new ErreurTemps("Date illisible : champ inattendu dans le formatage.");
    }
    p[x.type] = Number(x.value);
  }
  for (const c of CHAMPS) if (!(c in p)) throw new ErreurTemps("Date illisible : champ manquant dans le formatage.");
  if (p.hour > 23 || p.minute > 59 || p.second > 59) throw new ErreurTemps("Date illisible : heure hors bornes.");
  return p;
}

// Décalage UTC (ms) du fuseau à l'instant t (seconde entière).
function decalageIntl(fuseau) {
  return (t) => {
    const p = partiesIntl(t, fuseau);
    return utc(p.year, p.month, p.day, p.hour, p.minute, p.second) - t;
  };
}

// ---------------------------------------------------------------------------
// Validation
// ---------------------------------------------------------------------------
function instantDuCode(maintenant) {
  let t;
  if (maintenant instanceof Date) t = maintenant.getTime();
  else if (typeof maintenant === "number") t = maintenant;
  else throw new TypeError("Instant attendu : Date ou nombre entier de millisecondes.");
  if (!Number.isSafeInteger(t)) throw new TypeError("Instant invalide : nombre entier de millisecondes attendu.");
  if (t < INSTANT_MIN || t > INSTANT_MAX) throw new RangeError("Instant hors du domaine (1970-2099).");
  return t;
}

function anneeCivileDansDomaine(annee) {
  return annee >= ANNEE_MIN && annee <= ANNEE_MAX;
}

// Date et heure enregistrées → minute civile « naïve » (ms, comme si UTC), ou null.
function naifDepuis(date, heure) {
  if (typeof date !== "string" || typeof heure !== "string") return null;
  const d = /^([0-9]{4})-([0-9]{2})-([0-9]{2})$/.exec(date);
  const h = /^([01][0-9]|2[0-3]):([0-5][0-9])$/.exec(heure);
  if (!d || !h) return null;
  const [a, mo, j] = [Number(d[1]), Number(d[2]), Number(d[3])];
  if (!anneeCivileDansDomaine(a) || mo < 1 || mo > 12 || j < 1 || j > 31) return null;
  const naif = utc(a, mo, j, Number(h[1]), Number(h[2]));
  const v = new Date(naif);
  if (v.getUTCFullYear() !== a || v.getUTCMonth() !== mo - 1 || v.getUTCDate() !== j) return null; // 30 février…
  return naif;
}

// ---------------------------------------------------------------------------
// Cœur : résolution d'une minute civile dans un fuseau donné par sa fonction
// de décalage d(t) (ms, lue à des secondes entières). Pur, testable avec un
// fuseau synthétique. Renvoie { instant, ajustement, local } ; lève ErreurTemps.
// ---------------------------------------------------------------------------
function lire(d, t) {
  const o = d(t);
  if (!Number.isSafeInteger(o) || o % S !== 0 || Math.abs(o) > DECALAGE_MAX) {
    throw new ErreurTemps("Décalage horaire invalide ou hors de ±15 h.");
  }
  return o;
}

export function resoudreHeureCivile(naif, d) {
  if (!Number.isSafeInteger(naif) || mod(naif, M) !== 0) throw new TypeError("Minute civile attendue.");
  if (typeof d !== "function") throw new TypeError("Fonction de décalage attendue.");

  // 1. Échantillons horaires sur W = [naif − 16 h, naif + 16 h] (33 lectures).
  const debut = naif - FENETRE;
  const ech = [];
  for (let k = 0; k <= 32; k++) ech.push(lire(d, debut + k * H));
  const changements = [];
  for (let k = 1; k <= 32; k++) if (ech[k] !== ech[k - 1]) changements.push(k);
  if (changements.length > 1) throw new ErreurTemps("Plusieurs changements d'heure dans la fenêtre : données de fuseau incohérentes (hypothèse H).");

  // 2. Transition éventuelle : dichotomie à la seconde, puis contrôles.
  let o1 = ech[0];
  let o2 = ech[32];
  let T = null;
  if (changements.length === 1) {
    const k = changements[0];
    const a = debut + (k - 1) * H;
    const b = debut + k * H;
    o1 = ech[k - 1];
    o2 = ech[k];
    let lo = a; // d(lo) = o1
    let hi = b; // d(hi) ≠ o1
    while (hi - lo > S) {
      const m = lo + Math.floor((hi - lo) / S / 2) * S;
      if (lire(d, m) === o1) lo = m;
      else hi = m;
    }
    T = hi;
    const milieu = T + Math.floor((b - T) / S / 2) * S;
    if (lire(d, T) !== o2 || lire(d, T + S) !== o2 || lire(d, milieu) !== o2) {
      throw new ErreurTemps("Plusieurs changements d'heure dans la même heure : données de fuseau incohérentes.");
    }
  }

  // 3. Occurrences exactes : t = naif − o avec d(t) = o.
  const occurrences = [];
  for (const o of o1 === o2 ? [o1] : [o1, o2]) {
    const t = naif - o;
    const lu = lire(d, t);
    if (lu === o) occurrences.push({ t, o: lu });
  }
  if (occurrences.length) {
    occurrences.sort((x, y) => x.t - y.t);
    const r = occurrences[0];
    // Contrôle final (cas exact) : local(r) = r + d(r) est bien la minute demandée.
    if (r.t + r.o !== naif) throw new ErreurTemps("Contrôle final en échec (occurrence).");
    return { instant: r.t, ajustement: occurrences.length > 1 ? "repetee" : null, local: naif };
  }

  // 4. Heure inexistante : une transition qui avance l'horloge et dont le saut
  //    [T + o1, T + o2) contient naif.
  if (T === null || !(o2 > o1) || !(naif - o2 < T && T <= naif - o1)) {
    throw new ErreurTemps("Heure civile ambiguë ou données de fuseau incohérentes.");
  }
  // 5a. Le saut passe bien au-dessus de l'heure demandée.
  const avant = lire(d, T - S);
  if (avant !== o1 || !(T - S + avant < naif && naif < T + o2)) {
    throw new ErreurTemps("Contrôle final en échec (transition).");
  }
  // 5b. r = première minute locale entière à partir de T, sans autre transition entre T et r.
  const localT = T + o2;
  const r = T + mod(M - mod(localT, M), M);
  const oR = lire(d, r);
  const localR = r + oR;
  if (oR !== o2 || r - T < 0 || r - T >= M || mod(localR, M) !== 0 || !(localR - M < localT && localT <= localR)) {
    throw new ErreurTemps("Contrôle final en échec (première minute valide).");
  }
  return { instant: r, ajustement: "inexistante", local: localR };
}

// Validation de la donnée + cœur + domaine du résultat (instant ET date civile).
export function instantCivilAvec(date, heure, d) {
  const naif = naifDepuis(date, heure);
  if (naif === null) return null;
  const res = resoudreHeureCivile(naif, d); // ErreurTemps : prioritaire
  if (res.instant < INSTANT_MIN || res.instant > INSTANT_MAX) return null;
  const l = new Date(res.local);
  if (!anneeCivileDansDomaine(l.getUTCFullYear())) return null;
  return {
    instant: res.instant,
    ajustement: res.ajustement,
    date: `${quatre(l.getUTCFullYear())}-${deux(l.getUTCMonth() + 1)}-${deux(l.getUTCDate())}`,
    heure: `${deux(l.getUTCHours())}:${deux(l.getUTCMinutes())}`,
  };
}

export function instantCivil(date, heure, fuseau) {
  const f = fuseauMarque(fuseau);
  const res = instantCivilAvec(date, heure, decalageIntl(f));
  if (res === null) return null;
  // Contrôle final indépendant : les parties civiles de l'instant, relues par
  // Intl, sont exactement la date et l'heure effectives renvoyées.
  const p = partiesIntl(res.instant, f);
  if (`${quatre(p.year)}-${deux(p.month)}-${deux(p.day)}` !== res.date || `${deux(p.hour)}:${deux(p.minute)}` !== res.heure || p.second !== 0) {
    throw new ErreurTemps("Contrôle final en échec (parties civiles).");
  }
  return res;
}

// ---------------------------------------------------------------------------
// Instant → date civile
// ---------------------------------------------------------------------------
export function partiesCiviles(maintenant, fuseau) {
  const t = instantDuCode(maintenant);
  const p = partiesIntl(t, fuseauMarque(fuseau));
  if (!anneeCivileDansDomaine(p.year)) throw new RangeError("Date civile hors du domaine (1970-2099).");
  return { annee: p.year, mois: p.month, jour: p.day, heure: p.hour, minute: p.minute };
}

export function dateCivile(maintenant, fuseau) {
  const p = partiesCiviles(maintenant, fuseau);
  return `${quatre(p.annee)}-${deux(p.mois)}-${deux(p.jour)}`;
}

export function jourCivil(fuseau, maintenant, n = 0) {
  if (typeof n !== "number" || !Number.isSafeInteger(n)) throw new TypeError("Nombre de jours entier attendu.");
  if (Math.abs(n) > 100000) throw new RangeError("Nombre de jours hors bornes.");
  const p = partiesCiviles(maintenant, fuseau);
  const v = new Date(utc(p.annee, p.mois, p.jour + n));
  if (!anneeCivileDansDomaine(v.getUTCFullYear())) throw new RangeError("Date civile hors du domaine (1970-2099).");
  return `${quatre(v.getUTCFullYear())}-${deux(v.getUTCMonth() + 1)}-${deux(v.getUTCDate())}`;
}
