// Espace de validation du client (V-07, Lot 2b-2b).
// Script séparé : la CSP de /validation n'autorise que les scripts de même
// origine (aucun script en ligne).
"use strict";
// V-07 : le lien est /validation#v1.<identifiant>.<secret>. Le fragment ne
// part jamais vers le serveur ; il est lu ici, retiré aussitôt de l'adresse
// et de l'historique, puis envoyé seulement dans l'en-tête X-Validation.
// Il est gardé pour cet onglet (sessionStorage) afin qu'un rechargement de
// la page fonctionne ; il disparaît à la fermeture de l'onglet, et dès que le
// serveur le refuse (401, 403, 410) : un jeton révoqué ou invalide n'est
// jamais conservé. Un fragment qui n'a pas la forme d'un lien n'est pas gardé.
const CLE = "jurgenita_validation";
const FORMAT = /^v1\.[A-Za-z0-9_-]{22}\.[A-Za-z0-9_-]{43}$/;
const MESSAGE_LIEN = "Lien invalide ou expiré. Demandez un nouveau lien à votre agence.";
const REFUS_LIEN = new Set([401, 403, 410]);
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
const enTetes = (extra = {}) => ({ "x-jurgenita": "1", "x-validation": token, ...extra });

function el(tag, attrs = {}, ...children) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v == null || v === false) continue;
    if (k.startsWith("on")) node.addEventListener(k.slice(2), v);
    else node.setAttribute(k, v);
  }
  for (const c of children.flat()) if (c != null && c !== false) node.append(c instanceof Node ? c : document.createTextNode(String(c)));
  return node;
}

const when = (x) => new Date(`${x.date}T${x.heure || "09:00"}`).toLocaleString("fr-FR", { weekday: "long", day: "numeric", month: "long", hour: "2-digit", minute: "2-digit" });
const refus = (message) => list.replaceChildren(el("p", { class: "card" }, message));

// V-08 : la décision porte sur la version affichée (son empreinte).
async function decide(id, version, decision, commentaire, buttons) {
  buttons.forEach((b) => (b.disabled = true));
  const res = await fetch("/api/validation", {
    method: "POST",
    headers: enTetes({ "content-type": "application/json" }),
    body: JSON.stringify({ id, version, decision, commentaire }),
  });
  const data = await res.json().catch(() => ({}));
  if (REFUS_LIEN.has(res.status)) { oublier(); refus(MESSAGE_LIEN); return; }
  if (res.status === 409) { alert(data.erreur || "Ce contenu a changé : la page va se recharger."); load(); return; }
  if (!res.ok) { alert(data.erreur || "Erreur"); buttons.forEach((b) => (b.disabled = false)); return; }
  load();
}

function card(x) {
  const pending = x.statut === "en validation";
  const comment = el("textarea", { placeholder: "Votre commentaire (facultatif)" });
  const approve = el("button", { class: "approve" }, "✓ Valider");
  const change = el("button", {}, "✎ Demander une modification");
  approve.addEventListener("click", () => decide(x.id, x.version, "approuver", comment.value, [approve, change]));
  change.addEventListener("click", () => {
    if (!comment.value.trim()) { comment.focus(); comment.placeholder = "Indiquez ce qu'il faut modifier"; return; }
    decide(x.id, x.version, "modifier", comment.value, [approve, change]);
  });
  // V-07 : un visuel doit être affiché avant de pouvoir être validé.
  let visuel = null;
  const avis = el("p", { class: "muted" });
  if (x.image_url) {
    if (/^https:\/\//.test(x.image_url)) {
      approve.disabled = true;
      avis.textContent = "Chargement du visuel…";
      visuel = el("img", { src: x.image_url, alt: "Visuel prévu", referrerpolicy: "no-referrer" });
      visuel.addEventListener("load", () => { approve.disabled = false; avis.textContent = ""; });
      visuel.addEventListener("error", () => { visuel.remove(); avis.textContent = "Le visuel ne peut pas être affiché : vous ne pouvez pas le valider. Demandez une modification."; });
    } else {
      approve.disabled = true;
      avis.textContent = "Le visuel ne peut pas être affiché : vous ne pouvez pas le valider. Demandez une modification.";
    }
  }
  const label = { "en validation": "En attente de votre avis", "modifs demandées": "Modification demandée", "approuvé": "Validé", "publié": "Publié" }[x.statut] || x.statut;
  return el("div", { class: "card" },
    el("div", { class: "row" }, el("b", {}, `${x.plateforme} · ${x.format}`), el("span", { class: `badge ${pending ? "attente" : "ok"}` }, label)),
    el("div", { class: "muted" }, `Prévu ${when(x)}`),
    el("p", { class: "sujet" }, x.sujet),
    x.legende ? el("div", { class: "legende" }, x.legende) : el("p", { class: "muted" }, "Légende en cours de rédaction."),
    visuel,
    pending && x.image_url ? avis : null,
    x.commentaire_client ? el("p", { class: "muted" }, `Votre commentaire : « ${x.commentaire_client} »`) : null,
    pending ? [comment, el("div", { class: "actions" }, approve, change)] : null);
}

async function load() {
  if (!token) { refus(MESSAGE_LIEN); return; }
  const res = await fetch("/api/validation", { headers: enTetes() });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    if (REFUS_LIEN.has(res.status)) { oublier(); refus(MESSAGE_LIEN); return; }
    refus(data.erreur || "Service momentanément indisponible.");
    return;
  }
  document.getElementById("title").textContent = `Contenus ${data.marque}`;
  document.title = `Validation · ${data.marque}`;
  const order = { "en validation": 0, "modifs demandées": 1, "approuvé": 2, "publié": 3 };
  const items = data.contenus.sort((a, b) => order[a.statut] - order[b.statut] || `${a.date}${a.heure}`.localeCompare(`${b.date}${b.heure}`));
  list.replaceChildren(...(items.length ? items.map(card) : [el("p", { class: "card muted" }, "Aucun contenu à valider pour le moment.")]));
}
load();
