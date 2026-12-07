// Espace de validation du client (V-07, Lots 2b-2b et 2b-2c).
// Script séparé : la CSP de /validation n'autorise que les scripts de même
// origine (aucun script en ligne) ; aucun style n'est posé par le script et
// tout le contenu est inséré comme texte (aucune insertion de HTML).
"use strict";
// V-07 : le lien est /validation#v1.<identifiant>.<secret>. Le fragment ne
// part jamais vers le serveur ; il est lu ici, retiré aussitôt de l'adresse
// et de l'historique, puis envoyé seulement dans l'en-tête X-Validation.
// Il est gardé pour cet onglet (sessionStorage) afin qu'un rechargement de
// la page fonctionne ; il disparaît à la fermeture de l'onglet, et dès que le
// serveur le refuse (401, 403, 410) : un jeton révoqué ou invalide n'est
// jamais conservé. Un fragment qui n'a pas la forme d'un lien n'est pas gardé.
// Une perte de réseau, un délai dépassé ou une erreur du serveur (5xx) ne
// l'effacent jamais.
const CLE = "jurgenita_validation";
const FORMAT = /^v1\.[A-Za-z0-9_-]{22}\.[A-Za-z0-9_-]{43}$/;
const MESSAGE_LIEN = "Lien invalide ou expiré. Demandez un nouveau lien à votre agence.";
const REFUS_LIEN = new Set([401, 403, 410]);
const DELAI_REQUETE_MS = 20_000;
const DELAI_VISUEL_LENT_MS = 15_000;
// S2 (Lot 2b-2c) : un visuel plus petit ne peut pas être vérifié par le client.
// Ce seuil écarte les images vides (1×1, pixels espions) ; il ne garantit ni la
// qualité ni la pertinence du visuel.
const TAILLE_MIN_VISUEL = 16;
const COMMENTAIRE_MAX = 2000;
const VISUEL_IMPOSSIBLE = "Le visuel ne peut pas être affiché : vous ne pouvez pas le valider. Demandez une modification.";
const VISUEL_TROP_PETIT = "Le visuel est trop petit pour être vérifié : vous ne pouvez pas le valider. Demandez une modification.";

let token = (() => {
  const fragment = location.hash.slice(1);
  if (fragment) {
    history.replaceState(null, "", "/validation");
    if (!FORMAT.test(fragment)) { effacerStockage(); return ""; }
    try { sessionStorage.setItem(CLE, fragment); } catch { /* stockage indisponible : lien valable jusqu'au rechargement */ }
    return fragment;
  }
  try { return sessionStorage.getItem(CLE) || ""; } catch { return ""; }
})();
function effacerStockage() {
  try { sessionStorage.removeItem(CLE); } catch { /* stockage indisponible : rien à effacer */ }
}
function oublier() {
  token = "";
  effacerStockage();
}

const list = document.getElementById("list");
const zoneStatut = document.getElementById("statut");
const zoneAlerte = document.getElementById("alerte");
const enTetes = (extra = {}) => ({ "x-jurgenita": "1", "x-validation": token, ...extra });
let compteurIds = 0;
const nouvelId = (prefixe) => `${prefixe}-${++compteurIds}`;

function el(tag, attrs = {}, ...children) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v == null || v === false) continue;
    if (k.startsWith("on")) node.addEventListener(k.slice(2), v);
    else node.setAttribute(k, v === true ? "" : v);
  }
  for (const c of children.flat()) if (c != null && c !== false) node.append(c instanceof Node ? c : document.createTextNode(String(c)));
  return node;
}

// ---------------------------------------------------------------------------
// Messages (F3, F7) : jamais de fenêtre bloquante. Informations et
// confirmations : région « status » (annoncée poliment) ; erreurs : région
// « alert » (annoncée aussitôt), avec un bouton d'action si utile.
// ---------------------------------------------------------------------------
function effacerMessages() {
  for (const zone of [zoneStatut, zoneAlerte]) { zone.hidden = true; zone.replaceChildren(); }
}
// Chaque région ne remplace que son propre message : une erreur de
// rechargement n'efface pas l'explication qui l'a précédée (409, 400…).
function annoncer(texte, { erreur = false, focus = false, action = null } = {}) {
  const zone = erreur ? zoneAlerte : zoneStatut;
  zone.hidden = false;
  zone.replaceChildren(
    el("span", {}, texte),
    action ? el("button", { type: "button", class: "action-message", onclick: () => { effacerMessages(); action.fn(); } }, action.libelle) : null,
  );
  if (focus) zone.focus();
}
// Lien refusé : un seul message, dans la liste ; plus aucune donnée affichée.
function refus(message) {
  effacerMessages();
  list.setAttribute("aria-busy", "false");
  list.replaceChildren(el("p", { class: "card" }, message));
}

// Requête vers l'espace de validation (même origine, jeton dans l'en-tête).
// Lève une erreur en cas de perte de réseau ou de délai dépassé.
async function appel(options = {}) {
  const signal = typeof AbortSignal.timeout === "function" ? AbortSignal.timeout(DELAI_REQUETE_MS) : undefined;
  const res = await fetch("/api/validation", { ...options, cache: "no-store", signal });
  const data = await res.json().catch(() => ({}));
  return { res, data };
}

// ---------------------------------------------------------------------------
// Dates (F8)
// ---------------------------------------------------------------------------
function quand(x) {
  if (typeof x.date !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(x.date)) return "Date à définir";
  const heure = typeof x.heure === "string" && /^\d{2}:\d{2}$/.test(x.heure) ? x.heure : null;
  const d = new Date(`${x.date}T${heure || "12:00"}`);
  if (Number.isNaN(d.getTime())) return "Date à définir";
  const jour = d.toLocaleDateString("fr-FR", { weekday: "long", day: "numeric", month: "long", year: "numeric" });
  return heure ? `Prévu le ${jour} à ${heure.replace(":", " h ")}` : `Prévu le ${jour}`;
}
function dateDecision(le) {
  const d = new Date(le);
  return Number.isNaN(d.getTime()) ? "" : d.toLocaleDateString("fr-FR", { day: "numeric", month: "long", year: "numeric" });
}
const duJour = (le) => (dateDecision(le) ? ` du ${dateDecision(le)}` : "");

// ---------------------------------------------------------------------------
// Visuel (S2, F5) : « Valider » n'est activé que lorsque CE visuel, celui de
// la version affichée, est chargé et mesure au moins 16 × 16 pixels.
// ---------------------------------------------------------------------------
function visuel(x, avis, controle) {
  const bloc = el("div", { class: "visuel" });
  if (!x.image_url) { controle.visuelPret(true); return null; }
  controle.visuelPret(false);
  if (!/^https:\/\/\S+$/.test(x.image_url)) { avis.replaceChildren(VISUEL_IMPOSSIBLE); return bloc; }
  let minuterie = null;
  // Après un échec, un nouvel essai demande réellement l'image de nouveau (même adresse).
  const recharger = () => el("button", { type: "button", class: "action-message", onclick: () => charger() }, "Recharger le visuel");
  function charger() {
    clearTimeout(minuterie);
    controle.visuelPret(false);
    avis.replaceChildren("Chargement du visuel…");
    const img = el("img", { alt: `Visuel prévu : ${x.sujet || "contenu sans sujet"}`, referrerpolicy: "no-referrer" });
    const actuelle = () => img.isConnected && bloc.firstChild === img; // image remplacée ou carte retirée : ignorée
    let fini = false;
    // Visuel lent : message seulement. Le chargement en cours continue ; un
    // « rechargement » ne ferait que rattacher le navigateur à la même requête
    // (et ajouter un paramètre à l'adresse changerait l'image vérifiée).
    minuterie = setTimeout(() => {
      if (!fini && actuelle()) avis.replaceChildren("Le visuel met du temps à charger. Vous pourrez le valider dès qu'il sera affiché.");
    }, DELAI_VISUEL_LENT_MS);
    img.addEventListener("load", () => {
      fini = true;
      clearTimeout(minuterie);
      if (!actuelle()) return;
      if (img.naturalWidth >= TAILLE_MIN_VISUEL && img.naturalHeight >= TAILLE_MIN_VISUEL) {
        avis.replaceChildren();
        controle.visuelPret(true);
      } else {
        img.remove();
        avis.replaceChildren(VISUEL_TROP_PETIT);
      }
    });
    img.addEventListener("error", () => {
      fini = true;
      clearTimeout(minuterie);
      if (!actuelle()) return;
      img.remove();
      avis.replaceChildren(`${VISUEL_IMPOSSIBLE} `, recharger());
    });
    bloc.replaceChildren(img);
    img.src = x.image_url; // après les écouteurs ; même adresse que la version affichée (aucun paramètre ajouté)
  }
  charger();
  return bloc;
}

// ---------------------------------------------------------------------------
// Historique de la demande du client (F10)
// ---------------------------------------------------------------------------
function blocDemande(x) {
  const d = x.demande;
  if (!d) return x.commentaire_client ? el("p", { class: "muted" }, `Votre commentaire : « ${x.commentaire_client} »`) : null;
  const elements = [el("p", { class: "demande-texte" }, `Votre demande${duJour(d.le)} : « ${d.commentaire} »`)];
  if (d.modifie_depuis === true) {
    elements.push(el("p", { class: "info-version" }, "L'agence a modifié ce contenu depuis votre demande. Cette nouvelle version ne vous a pas encore été soumise : vous pourrez la valider lorsqu'elle vous sera envoyée. Ci-dessus, la version actuelle."));
    const v = d.version_concernee;
    if (v) {
      elements.push(el("details", { class: "version-concernee" },
        el("summary", {}, "Voir la version concernée par votre demande"),
        el("p", {}, `${v.plateforme} · ${v.format}`),
        el("p", { class: "sujet" }, v.sujet),
        v.legende ? el("div", { class: "legende" }, v.legende) : el("p", { class: "muted" }, "Sans légende."),
        v.visuel_modifie ? el("p", { class: "muted" }, "Le visuel a été changé depuis votre demande.") : el("p", { class: "muted" }, "Visuel inchangé."),
      ));
    }
  } else if (d.modifie_depuis === false) {
    elements.push(el("p", { class: "muted" }, "Votre demande a été transmise à l'agence."));
  }
  return el("div", { class: "demande" }, elements);
}
function blocAvisPrecedent(x) {
  const a = x.avis_precedent;
  if (!a) return null;
  const texte = a.decision === "approuver"
    ? `Ce contenu vous est soumis de nouveau après votre validation${duJour(a.le)} : il a été modifié et doit être validé de nouveau.`
    : `Ce contenu vous est soumis de nouveau après votre demande de modification${duJour(a.le)}${a.commentaire ? ` (« ${a.commentaire} »)` : ""}.`;
  return el("p", { class: "info-version" }, texte);
}

// ---------------------------------------------------------------------------
// Carte d'un contenu
// ---------------------------------------------------------------------------
const LIBELLES = { "en validation": "En attente de votre avis", "modifs demandées": "Modification demandée", "approuvé": "Validé", "publié": "Publié" };
const CLASSES_BADGE = { "en validation": "attente", "modifs demandées": "modif", "approuvé": "ok", "publié": "ok" };

function card(x) {
  const pending = x.statut === "en validation";
  const idAvis = nouvelId("avis");
  const idCommentaire = nouvelId("commentaire");
  const idAide = nouvelId("aide");
  const avis = el("p", { class: "muted avis-visuel", id: idAvis, "aria-live": "polite" });
  const approve = el("button", { type: "button", class: "approve" }, "✓ Valider");
  const change = el("button", { type: "button" }, "✎ Demander une modification");
  const comment = el("textarea", { id: idCommentaire, maxlength: String(COMMENTAIRE_MAX), "aria-describedby": idAide, placeholder: "Par exemple : raccourcir la légende" });
  const aide = el("p", { class: "aide", id: idAide }, `Obligatoire pour demander une modification (${COMMENTAIRE_MAX} caractères au plus).`);
  const carte = el("div", { class: "card", "data-id": x.id });

  // État des boutons : verrouillés dès le premier clic (une seule décision
  // envoyée), et « Valider » seulement si le visuel affiché est vérifiable.
  const controle = {
    verrouille: false,
    pret: !x.image_url,
    visuelPret(ok) {
      this.pret = ok;
      approve.disabled = this.verrouille || !ok;
      if (ok) approve.removeAttribute("aria-describedby");
      else approve.setAttribute("aria-describedby", idAvis);
    },
    verrouiller() { this.verrouille = true; approve.disabled = true; change.disabled = true; },
    // Version périmée (400, 409) : plus jamais de décision sur cette carte.
    perimer() {
      this.verrouiller();
      carte.classList.add("perimee");
      carte.setAttribute("aria-disabled", "true");
    },
  };

  approve.addEventListener("click", () => {
    if (controle.verrouille || !controle.pret) return;
    decide(x, "approuver", comment.value, controle);
  });
  change.addEventListener("click", () => {
    if (controle.verrouille) return;
    // D2 : commentaire obligatoire (vérifié aussi par le serveur).
    if (!comment.value.trim()) {
      comment.setAttribute("aria-invalid", "true");
      aide.classList.add("erreur");
      aide.textContent = "Indiquez ce qu'il faut modifier pour demander une modification.";
      comment.focus();
      return;
    }
    decide(x, "modifier", comment.value, controle);
  });
  comment.addEventListener("input", () => {
    if (comment.getAttribute("aria-invalid") && comment.value.trim()) {
      comment.removeAttribute("aria-invalid");
      aide.classList.remove("erreur");
      aide.textContent = `Obligatoire pour demander une modification (${COMMENTAIRE_MAX} caractères au plus).`;
    }
  });

  const image = visuel(x, avis, controle);
  const modifieDepuis = x.demande?.modifie_depuis === true;
  const enfants = [
    el("div", { class: "row" }, el("b", {}, `${x.plateforme} · ${x.format}`), el("span", { class: `badge ${CLASSES_BADGE[x.statut] || "attente"}` }, LIBELLES[x.statut] || x.statut)),
    el("div", { class: "muted" }, quand(x)),
    pending ? blocAvisPrecedent(x) : null,
    modifieDepuis ? el("p", { class: "etiquette-version" }, "Version actuelle") : null,
    el("p", { class: "sujet" }, x.sujet),
    x.legende ? el("div", { class: "legende" }, x.legende) : el("p", { class: "muted" }, "Légende en cours de rédaction."),
    image,
    pending && x.image_url ? avis : null,
    x.statut === "modifs demandées" ? blocDemande(x) : (x.commentaire_client ? el("p", { class: "muted" }, `Votre commentaire : « ${x.commentaire_client} »`) : null),
    pending ? [
      el("label", { for: idCommentaire, class: "etiquette" }, "Votre commentaire"),
      comment,
      aide,
      el("div", { class: "actions" }, approve, change),
    ] : null,
  ];
  carte.append(...enfants.flat().filter((c) => c != null && c !== false));
  return carte;
}

// ---------------------------------------------------------------------------
// Décision (F1, F2, F3, F9)
// ---------------------------------------------------------------------------
async function decide(x, decision, commentaire, controle) {
  controle.verrouiller();
  effacerMessages();
  const reessayer = { libelle: "Réessayer", fn: () => decide(x, decision, commentaire, controle) };
  let r;
  try {
    r = await appel({
      method: "POST",
      headers: enTetes({ "content-type": "application/json" }),
      // V-08 : la décision porte sur la version affichée (son empreinte).
      body: JSON.stringify({ id: x.id, version: x.version, decision, commentaire }),
    });
  } catch {
    // Perte de réseau ou délai dépassé : la décision a pu ne pas arriver. Jeton conservé.
    annoncer("Votre décision n'a pas pu être envoyée : la connexion a été interrompue. Vérifiez votre connexion, puis réessayez.", { erreur: true, focus: true, action: reessayer });
    return;
  }
  const { res, data } = r;
  if (REFUS_LIEN.has(res.status)) { oublier(); refus(MESSAGE_LIEN); return; }
  if (res.ok) {
    // F9 : confirmation seulement après la réponse positive du serveur.
    annoncer(decision === "approuver"
      ? `C'est noté : « ${x.sujet} » est validé. Merci !`
      : `C'est noté : votre demande de modification pour « ${x.sujet} » a été envoyée à l'agence.`, { focus: true });
    load();
    return;
  }
  if (res.status === 400 || res.status === 409) {
    // F2 : carte périmée, jamais réactivée ; la liste est rechargée.
    controle.perimer();
    const motif = res.status === 409
      ? (typeof data.erreur === "string" && data.erreur ? data.erreur : "Ce contenu a été modifié depuis son affichage.")
      : "Ce contenu n'attend plus votre décision : il a changé ou une décision a déjà été prise.";
    annoncer(`${motif} La liste a été actualisée.`, { focus: true });
    load();
    return;
  }
  if (res.status === 429) {
    annoncer("Trop de demandes en peu de temps : patientez quelques instants, puis réessayez.", { erreur: true, focus: true, action: reessayer });
    return;
  }
  // 5xx ou autre : jeton conservé.
  annoncer("Le service est momentanément indisponible : votre décision n'a pas été enregistrée. Réessayez dans un instant.", { erreur: true, focus: true, action: reessayer });
}

// ---------------------------------------------------------------------------
// Chargement de la liste (F1)
// ---------------------------------------------------------------------------
let generation = 0;
async function load() {
  if (!token) { refus(MESSAGE_LIEN); return; }
  const n = ++generation;
  list.setAttribute("aria-busy", "true");
  const reessayer = { libelle: "Réessayer", fn: () => load() };
  let r;
  try {
    r = await appel({ headers: enTetes() });
  } catch {
    if (n !== generation) return;
    list.setAttribute("aria-busy", "false");
    // Les cartes éventuellement affichées restent, mais un rechargement manqué ne les rend pas plus sûres :
    // le serveur refuse toute décision sur une version périmée (V-08).
    if (!list.querySelector(".card[data-id]")) list.replaceChildren();
    annoncer("Impossible de charger les contenus : vérifiez votre connexion, puis réessayez.", { erreur: true, action: reessayer });
    return;
  }
  if (n !== generation) return; // un chargement plus récent a été lancé
  list.setAttribute("aria-busy", "false");
  const { res, data } = r;
  if (!res.ok) {
    if (REFUS_LIEN.has(res.status)) { oublier(); refus(MESSAGE_LIEN); return; }
    if (!list.querySelector(".card[data-id]")) list.replaceChildren();
    annoncer(res.status === 429
      ? "Trop de demandes en peu de temps : patientez quelques instants, puis réessayez."
      : "Le service est momentanément indisponible. Réessayez dans un instant.", { erreur: true, action: reessayer });
    return;
  }
  if (!Array.isArray(data.contenus)) {
    annoncer("Réponse inattendue du service. Réessayez dans un instant.", { erreur: true, action: reessayer });
    return;
  }
  zoneAlerte.hidden = true;
  zoneAlerte.replaceChildren();
  document.getElementById("title").textContent = `Contenus ${data.marque}`;
  document.title = `Validation · ${data.marque}`;
  const order = { "en validation": 0, "modifs demandées": 1, "approuvé": 2, "publié": 3 };
  const items = data.contenus.sort((a, b) => (order[a.statut] ?? 9) - (order[b.statut] ?? 9) || `${a.date}${a.heure}`.localeCompare(`${b.date}${b.heure}`));
  list.replaceChildren(...(items.length ? items.map(card) : [el("p", { class: "card muted" }, "Aucun contenu à valider pour le moment.")]));
}
load();
