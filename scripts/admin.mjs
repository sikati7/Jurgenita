// Administration locale de l'accès à Jurgenita (Lot 2b-1).
// Réservé à qui a accès au disque de la machine : aucun accès par le réseau.
//
//   node scripts/admin.mjs initialiser     première installation : crée le secret administrateur
//   node scripts/admin.mjs etat            état de l'accès administrateur (aucun secret affiché)
//   node scripts/admin.mjs nouveau-secret  rotation ou récupération : nouveau secret
//
// Le serveur ne crée jamais d'administrateur : il ne peut pas distinguer une
// installation neuve d'une installation dont les fichiers ont disparu.
// « initialiser » ne s'applique qu'à une installation sans aucune trace
// (ni admin.json, ni marqueur d'installation, ni fichier du premier accès) ;
// sinon elle refuse et ne modifie rien.
// « nouveau-secret » remplace l'empreinte du secret dans admin.json, réécrit le
// marqueur d'installation, invalide toutes les sessions ouvertes (même si
// Jurgenita tourne) et remet le nouveau secret dans admin-premier-acces.txt.
// Dans les deux cas, le secret est remis dans admin-premier-acces.txt (dossier
// des secrets, lisible par vous seul), supprimé après la première connexion
// réussie. Il n'est jamais affiché ici : seul le chemin du fichier l'est.
// Codes de sortie : 0 succès, 1 échec, 2 usage, 3 déjà initialisée (rien modifié).
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const racine = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
// Même configuration que le serveur (JURGENITA_SECRETS_DIR, JURGENITA_MARQUEUR_ADMIN… dans .env).
if (fs.existsSync(path.join(racine, ".env"))) process.loadEnvFile(path.join(racine, ".env"));

const sd = await import("../src/secret-dir.js");
const auth = await import("../src/auth.js");

const commande = process.argv[2];
const sortir = (code, ...lignes) => { for (const l of lignes) (code ? console.error : console.log)(l); process.exit(code); };
const message = (err) => (err instanceof auth.ConfigurationAdminError ? err.message : err.code || err.message);
const remise = (r) => [
  `  Le secret est dans ${sd.afficher(r.premierAcces)} (lisible par vous seul).`,
  `  Marqueur d'installation : ${r.marqueur} (aucun secret ; ne le supprimez pas).`,
  "  Connectez-vous avec le secret : le fichier sera supprimé après la première connexion réussie.",
];

async function protegerDossier() {
  const protection = await sd.ensureSecretsDir();
  // Même règle que le serveur : un dossier mal protégé est signalé (jamais élargi).
  if (protection && protection.niveau !== "sur") for (const l of sd.lignesJournal(protection)) console.warn(l);
}

if (commande === "etat") {
  let admin = null;
  let marqueur;
  try { admin = auth.lireAdmin(); } catch (err) { sortir(1, `✗ ${err.message}`, "  Pour repartir d'un secret neuf : node scripts/admin.mjs nouveau-secret"); }
  try { marqueur = auth.lireMarqueur(); } catch (err) { sortir(1, `✗ ${message(err)}`); }
  if (!admin) {
    if (marqueur.etat !== "absent") sortir(1, `✗ admin.json est absent alors que Jurgenita a déjà été initialisée (marqueur ${marqueur.fichier}) : Jurgenita refusera de démarrer.`, "  Pour définir un nouveau secret : node scripts/admin.mjs nouveau-secret");
    sortir(1, "✗ Aucun secret administrateur : Jurgenita refusera de démarrer.", "  Première installation : node scripts/admin.mjs initialiser", "  Installation existante dont les fichiers ont disparu : node scripts/admin.mjs nouveau-secret");
  }
  const lien = marqueur.etat === "valide" && admin.installation === marqueur.installation;
  const initial = fs.existsSync(auth.fichierPremierAcces());
  sortir(0, `Secret administrateur configuré (créé le ${admin.cree_le || "?"}).`,
    lien ? `Marqueur d'installation : ${marqueur.fichier}.` : !admin.installation && marqueur.etat === "absent" ? `Marqueur d'installation à établir au prochain démarrage (migration) : ${marqueur.fichier}.` : `⚠ Marqueur d'installation ${marqueur.etat} (${marqueur.fichier}${marqueur.detail ? ` : ${marqueur.detail}` : ""}) : Jurgenita refusera de démarrer. Réparation : node scripts/admin.mjs nouveau-secret`,
    initial ? `Premier accès en attente : le secret est dans ${sd.afficher(auth.fichierPremierAcces())}.` : "Premier accès terminé (fichier du secret initial supprimé).");
} else if (commande === "initialiser") {
  await protegerDossier();
  try {
    const r = await auth.initialiserInstallation();
    sortir(0, "✓ Jurgenita est initialisée : secret administrateur créé.", ...remise(r));
  } catch (err) {
    if (err instanceof auth.DejaInitialiseeError) sortir(3, `ℹ ${err.message}`);
    sortir(1, `✗ Initialisation refusée : ${message(err)}`);
  }
} else if (commande === "nouveau-secret") {
  await protegerDossier();
  try {
    const r = await auth.changerSecret();
    sortir(0, "✓ Nouveau secret administrateur créé ; toutes les sessions ouvertes sont invalidées.", ...remise(r));
  } catch (err) {
    sortir(1, `✗ Nouveau secret impossible : ${message(err)}. Si admin.json est inchangé, rien n'a été remplacé ; relancez la commande.`);
  }
} else {
  sortir(2, "Usage : node scripts/admin.mjs initialiser | etat | nouveau-secret");
}
