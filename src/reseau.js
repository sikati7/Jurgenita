// Exposition réseau, HTTPS et reverse proxy de confiance (Lot 2b-1, D2/D8).
//
// Deux points d'écoute strictement séparés : c'est le PORT sur lequel arrive la
// connexion qui décide de sa nature, jamais un en-tête.
//
// 1. Point d'écoute LOCAL (HOST:PORT, toujours une adresse de bouclage) :
//    - connexions acceptées seulement depuis cette machine (127.0.0.0/8, ::1) ;
//    - noms de site locaux seulement (127.0.0.1, localhost, [::1]) ;
//    - une requête qui porte des en-têtes de proxy (X-Forwarded-*, Forwarded,
//      Via, X-Real-IP) est REFUSÉE : un reverse proxy branché par erreur sur ce
//      port ne peut pas faire passer ses visiteurs pour un accès local ;
//    - jamais de HTTPS déclaré (cookie sans Secure).
// 2. Point d'écoute du REVERSE PROXY (JURGENITA_PROXY_HOST:JURGENITA_PROXY_PORT),
//    ouvert seulement si l'adresse publique HTTPS est déclarée :
//    - connexions acceptées seulement depuis les adresses IP déclarées dans
//      JURGENITA_PROXY_DE_CONFIANCE (toute autre est coupée avant lecture) ;
//    - jamais considéré comme un accès local, même avec « Host: 127.0.0.1 » ou
//      « Host: localhost » (refusé : le proxy doit transmettre le nom public) ;
//    - « X-Forwarded-Proto » exigé, une seule valeur, égale à « https » ;
//    - le client réel est lu dans X-Forwarded-For (uniquement ici).
//
// Déclarer JURGENITA_URL_PUBLIQUE en https ne prouve pas que les connexions
// passent par un proxy HTTPS : c'est le point d'écoute dédié et l'adresse
// source déclarée (vérifiée par le système, non falsifiable par un en-tête)
// qui le prouvent, et le proxy déclaré qui atteste du HTTPS.
import net from "node:net";

// ---------------------------------------------------------------------------
// Adresses
// ---------------------------------------------------------------------------
// Forme canonique d'une adresse IP : IPv6 compressée en minuscules, adresse
// IPv4 dans IPv6 (::ffff:a.b.c.d ou ::ffff:7f00:1) ramenée à l'IPv4. Une valeur
// qui n'est pas une adresse IP (ou porte un identifiant de zone) est renvoyée
// telle quelle et ne correspond donc à aucune adresse déclarée.
export function normaliserIp(ip) {
  let s = String(ip ?? "").trim();
  if (s.startsWith("[") && s.endsWith("]")) s = s.slice(1, -1);
  const type = net.isIP(s);
  if (type === 4) return s;
  if (type !== 6 || s.includes("%")) return s.toLowerCase();
  const c = new URL(`http://[${s}]`).hostname.slice(1, -1);
  const m = c.match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
  if (!m) return c;
  const a = parseInt(m[1], 16);
  const b = parseInt(m[2], 16);
  return `${a >> 8}.${a & 255}.${b >> 8}.${b & 255}`;
}
const IPV4_BOUCLAGE = /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/;
// Adresse de bouclage (connexion venue de cette machine).
export const ipLocale = (ip) => { const n = normaliserIp(ip); return n === "::1" || (net.isIP(n) === 4 && IPV4_BOUCLAGE.test(n)); };
const ipNonSpecifiee = (ip) => ip === "0.0.0.0" || ip === "::";

// Nom d'écoute local (valeur de HOST).
export const estLocale = (hote) => String(hote).toLowerCase() === "localhost" || ipLocale(hote);

// Nom de site local dans un en-tête Host (« 127.0.0.1:3000 », « localhost »,
// « [::1]:3000 », « localhost. », « app.localhost »…).
export function nomDeSiteLocal(host) {
  let h = String(host || "").trim().toLowerCase();
  if (h.startsWith("[")) h = h.slice(0, h.indexOf("]") + 1);
  else h = h.replace(/:\d*$/, "");
  h = h.replace(/\.$/, "");
  if (h === "localhost" || h.endsWith(".localhost")) return true;
  return net.isIP(normaliserIp(h)) !== 0 && ipLocale(h);
}

// ---------------------------------------------------------------------------
// Configuration (lue une fois au démarrage)
// ---------------------------------------------------------------------------
const AIDE = "voir CONNEXIONS.md, section 10";

function lirePort(brut, nom) {
  if (!/^\d{1,5}$/.test(brut) || Number(brut) > 65535) return { erreur: `${nom} doit être un numéro de port (0 à 65535).` };
  return { port: Number(brut) };
}

export function lireConfiguration(env = process.env) {
  const conf = { ok: true, urlPublique: null, hotePublic: null, https: false, proxys: new Set(), proxyPort: null, proxyHote: null };
  const refus = (erreur) => ({ ...conf, ok: false, erreur });
  const brute = String(env.JURGENITA_URL_PUBLIQUE || "").trim();
  const listeProxys = String(env.JURGENITA_PROXY_DE_CONFIANCE || "").split(",").map((x) => x.trim()).filter(Boolean);
  const portBrut = String(env.JURGENITA_PROXY_PORT ?? "").trim();
  const hoteBrut = String(env.JURGENITA_PROXY_HOST ?? "").trim();

  if (!brute) {
    if (listeProxys.length || portBrut || hoteBrut) {
      return refus(`JURGENITA_PROXY_DE_CONFIANCE, JURGENITA_PROXY_PORT et JURGENITA_PROXY_HOST n'ont d'effet qu'avec JURGENITA_URL_PUBLIQUE : configuration incomplète (${AIDE}).`);
    }
    return conf;
  }
  let u;
  try { u = new URL(brute); } catch { return refus("JURGENITA_URL_PUBLIQUE n'est pas une adresse valide (exemple : https://jurgenita.mon-agence.fr)."); }
  if (u.username || u.password || (u.pathname !== "/" && u.pathname !== "") || u.search || u.hash) {
    return refus("JURGENITA_URL_PUBLIQUE doit être une adresse de site seule, sans chemin, paramètre ni identifiant (exemple : https://jurgenita.mon-agence.fr).");
  }
  if (u.protocol !== "https:") return refus("JURGENITA_URL_PUBLIQUE doit commencer par https:// : l'accès à Jurgenita depuis le réseau sans HTTPS est refusé.");
  if (nomDeSiteLocal(u.host)) return refus("JURGENITA_URL_PUBLIQUE doit être un nom public, pas une adresse locale.");
  conf.urlPublique = u.origin;
  conf.hotePublic = u.host.toLowerCase();
  conf.https = true;

  if (!listeProxys.length) {
    return refus(`JURGENITA_URL_PUBLIQUE exige JURGENITA_PROXY_DE_CONFIANCE : indiquez l'adresse IP d'où le reverse proxy HTTPS se connecte (par exemple 127.0.0.1 s'il tourne sur cette machine). Sans elle, aucune requête ne pourrait prouver qu'elle passe par le proxy (${AIDE}).`);
  }
  for (const morceau of listeProxys) {
    const ip = normaliserIp(morceau);
    if (!net.isIP(ip) || ip.includes("%")) return refus(`JURGENITA_PROXY_DE_CONFIANCE : « ${morceau.slice(0, 60)} » n'est pas une adresse IP (les plages d'adresses ne sont pas acceptées).`);
    if (ipNonSpecifiee(ip)) return refus(`JURGENITA_PROXY_DE_CONFIANCE : « ${morceau} » ne désigne aucune machine (il ne veut pas dire « toutes ») ; indiquez l'adresse IP exacte du reverse proxy.`);
    conf.proxys.add(ip);
  }

  if (!portBrut) return refus(`JURGENITA_URL_PUBLIQUE exige JURGENITA_PROXY_PORT : le port, distinct de PORT, sur lequel le reverse proxy transmet les requêtes (${AIDE}).`);
  const p = lirePort(portBrut, "JURGENITA_PROXY_PORT");
  if (p.erreur) return refus(p.erreur);
  conf.proxyPort = p.port;
  const portLocal = String(env.PORT ?? "").trim() || "3000";
  if (conf.proxyPort !== 0 && String(conf.proxyPort) === portLocal) {
    return refus("JURGENITA_PROXY_PORT doit être différent de PORT : le point d'écoute du reverse proxy et le point d'écoute local sont séparés.");
  }

  const hote = normaliserIp(hoteBrut || "127.0.0.1");
  if (!net.isIP(hote) || hote.includes("%")) return refus("JURGENITA_PROXY_HOST doit être une adresse IP d'écoute (127.0.0.1 par défaut, ou l'adresse de l'interface vers le reverse proxy).");
  conf.proxyHote = hote;
  if (ipLocale(hote) && [...conf.proxys].some((ip) => !ipLocale(ip))) {
    return refus(`JURGENITA_PROXY_HOST=${hote} n'écoute que cette machine : le reverse proxy déclaré (${[...conf.proxys].filter((ip) => !ipLocale(ip)).join(", ")}) ne pourrait jamais s'y connecter. Indiquez l'adresse de l'interface qui le relie à Jurgenita.`);
  }
  return conf;
}

// Démarrage : null si permis, sinon le message d'erreur. Le point d'écoute
// principal reste TOUJOURS local : l'accès réseau passe par le point d'écoute
// du reverse proxy.
export function verifierExposition(host, conf) {
  if (!conf.ok) return conf.erreur;
  if (estLocale(host)) return null;
  return `HOST=${host} ouvrirait le point d'écoute local au réseau. Il doit rester 127.0.0.1 : l'accès depuis le réseau passe uniquement par un reverse proxy HTTPS, sur un point d'écoute séparé (JURGENITA_URL_PUBLIQUE, JURGENITA_PROXY_DE_CONFIANCE, JURGENITA_PROXY_PORT, JURGENITA_PROXY_HOST ; ${AIDE}). Démarrage refusé.`;
}

// Noms de site servis par le point d'écoute du proxy : le nom public, et les
// noms non locaux de JURGENITA_ALLOWED_HOSTS. Jamais un nom local.
export function nomsProxy(conf, env = process.env) {
  const noms = new Set(conf.hotePublic ? [conf.hotePublic] : []);
  for (const n of String(env.JURGENITA_ALLOWED_HOSTS || "").split(",").map((x) => x.trim().toLowerCase()).filter(Boolean)) {
    if (!nomDeSiteLocal(n)) noms.add(n);
  }
  return noms;
}

// ---------------------------------------------------------------------------
// Admission
// ---------------------------------------------------------------------------
export const LOCAL = "local";
export const PROXY = "proxy";

// Connexion TCP admise sur ce point d'écoute ? Contrôlée à l'ouverture, avant
// que la moindre requête soit lue.
export const connexionAdmise = (adresse, conf, ecoute = LOCAL) => (ecoute === PROXY ? conf.proxys.has(normaliserIp(adresse)) : ipLocale(adresse));

// X-Forwarded-Proto : exactement une ligne, une seule valeur, « https » (casse
// indifférente). Refusés : absent, vide, « http », « https, http »,
// « http, https », plusieurs lignes (même fusionnées par Node), toute autre valeur.
export function protoHttpsStrict(req) {
  const brut = req.headers?.["x-forwarded-proto"];
  const lignes = req.headersDistinct?.["x-forwarded-proto"] ?? (brut === undefined ? [] : [].concat(brut));
  return lignes.length === 1 && /^https$/i.test(String(lignes[0]).trim());
}

// En-têtes qu'un reverse proxy ajoute et qu'un navigateur n'envoie jamais.
const ENTETES_PROXY = ["x-forwarded-for", "x-forwarded-proto", "x-forwarded-host", "x-forwarded-port", "x-forwarded-server", "x-real-ip", "forwarded", "via"];

// Client réel derrière un proxy déclaré : chaîne X-Forwarded-For remontée
// depuis la droite en sautant les proxys déclarés ; valeur illisible → proxy.
function clientDerriereProxy(req, conf, socket) {
  const chaine = String(req.headers["x-forwarded-for"] || "").split(",").map((x) => x.trim()).filter(Boolean);
  for (let i = chaine.length - 1; i >= 0; i--) {
    if (chaine[i].length > 45 || chaine[i].includes("%")) return socket;
    const ip = normaliserIp(chaine[i]);
    if (!net.isIP(ip)) return socket;
    if (!conf.proxys.has(ip)) return ip;
  }
  return socket;
}

// Admission d'une requête sur un point d'écoute : { ok: true, client, https }
// ou { ok: false, erreur }.
export function admettre(req, conf, ecoute = LOCAL) {
  const socket = normaliserIp(req.socket?.remoteAddress) || "inconnue";
  if (ecoute === PROXY) {
    if (!conf.proxys.has(socket)) return { ok: false, erreur: "Accès refusé : ce point d'écoute n'est ouvert qu'au reverse proxy déclaré." };
    if (!String(req.headers.host || "").trim() || nomDeSiteLocal(req.headers.host)) {
      return { ok: false, erreur: "Le reverse proxy doit transmettre le nom public du site (en-tête Host), pas une adresse locale." };
    }
    if (!protoHttpsStrict(req)) return { ok: false, erreur: "HTTPS obligatoire : le reverse proxy doit transmettre une seule valeur « X-Forwarded-Proto: https »." };
    return { ok: true, client: clientDerriereProxy(req, conf, socket), https: true };
  }
  if (!ipLocale(socket)) return { ok: false, erreur: "Accès direct refusé : passez par l'adresse publique HTTPS." };
  if (ENTETES_PROXY.some((h) => req.headers[h] !== undefined)) {
    return { ok: false, erreur: "Requête relayée par un proxy reçue sur le point d'écoute local : le reverse proxy doit transmettre vers JURGENITA_PROXY_PORT." };
  }
  if (!nomDeSiteLocal(req.headers.host)) return { ok: false, erreur: "Nom de site non local sur le point d'écoute local : l'adresse publique n'est servie que par le reverse proxy." };
  return { ok: true, client: socket, https: false };
}
