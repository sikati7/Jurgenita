// Page de connexion de l'administrateur (Lot 2b-1).
// Aucune redirection automatique vers l'interface au chargement : on ne la
// quitte qu'après une connexion réussie (pas de boucle de redirection).
"use strict";
const form = document.getElementById("form-connexion");
const champ = document.getElementById("secret");
const bouton = document.getElementById("valider");
const message = document.getElementById("message");

function afficher(texte, classe) {
  message.textContent = texte;
  message.className = `message ${classe || ""}`;
}

async function appel(chemin, corps) {
  const res = await fetch(chemin, {
    method: corps === undefined ? "GET" : "POST",
    // « X-Jurgenita » : protection contre les requêtes d'autres sites (pas une authentification).
    headers: { "x-jurgenita": "1", ...(corps === undefined ? {} : { "content-type": "application/json" }) },
    body: corps === undefined ? undefined : JSON.stringify(corps),
    credentials: "same-origin",
    cache: "no-store",
  });
  const data = await res.json().catch(() => ({}));
  return { res, data };
}

form.addEventListener("submit", async (e) => {
  e.preventDefault();
  const secret = champ.value.trim();
  if (!secret) { afficher("Saisissez le secret administrateur.", "erreur"); champ.focus(); return; }
  bouton.disabled = true;
  afficher("Vérification…");
  try {
    const { res, data } = await appel("/api/connexion", { secret });
    if (res.ok && data.authentifie) {
      champ.value = "";
      afficher("Connecté.", "ok");
      location.replace("/");
      return;
    }
    const attente = Number(res.headers.get("retry-after"));
    afficher(res.status === 429 && attente ? `${data.erreur || "Trop de tentatives."} (${attente} s)` : data.erreur || `Erreur ${res.status}`, "erreur");
    champ.select();
  } catch {
    afficher("Jurgenita ne répond pas. Vérifiez qu'elle est démarrée.", "erreur");
  } finally {
    bouton.disabled = false;
  }
});

// Déjà connecté (autre onglet) : on propose de revenir, sans redirection automatique.
appel("/api/session").then(({ data }) => {
  if (data.authentifie) {
    message.className = "message ok";
    message.replaceChildren("Vous êtes déjà connecté. ", Object.assign(document.createElement("a"), { href: "/", textContent: "Ouvrir Jurgenita" }));
  }
}).catch(() => {});
champ.focus();
