// Commandes de migration PostgreSQL (J2.0-01A). Toujours lancées à la main :
// le serveur n'exécute jamais de migration au démarrage.
//
//   node scripts/migrations.mjs etat                                   (npm run db:etat)
//   node scripts/migrations.mjs appliquer                              (npm run db:migrer)
//   node scripts/migrations.mjs annuler --confirmer --cible HOTE:PORT/BASE [--nombre N] [--supprimer-donnees]
//                                                                      (npm run db:annuler -- …)
//   Option commune : --schema NOM (public par défaut).
//
// La base visée est celle de DATABASE_MIGRATION_URL si elle est renseignée,
// sinon DATABASE_URL (environnement, ou fichier .env à la racine du projet,
// comme pour le serveur). L'adresse et le mot de passe ne sont jamais affichés.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { lireConfigurationMigrations, decrireConfiguration, ErreurConfigurationBase } from "../src/db.js";
import { executerMigrations, etatMigrations, identifiantCible, TABLE_HISTORIQUE } from "../src/migrations.js";

const racine = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
if (fs.existsSync(path.join(racine, ".env"))) process.loadEnvFile(path.join(racine, ".env"));

const USAGE = `Usage :
  node scripts/migrations.mjs etat [--schema NOM]
  node scripts/migrations.mjs appliquer [--schema NOM]
  node scripts/migrations.mjs annuler --confirmer --cible HOTE:PORT/BASE [--nombre N] [--supprimer-donnees] [--schema NOM]

« annuler » exécute la section « Down Migration » de la ou des dernières
migrations appliquées : les tables concernées et leurs données sont
supprimées. Il faut :
  --confirmer                 ;
  --cible HOTE:PORT/BASE      la base visée, recopiée exactement (affichée par « etat ») ;
  --supprimer-donnees         en plus, si des tables du schéma contiennent des données
                              (faites d'abord une sauvegarde, par exemple avec pg_dump).`;

const OPTIONS_VALEUR = new Set(["--nombre", "--cible", "--schema"]);
const OPTIONS_DRAPEAU = new Set(["--confirmer", "--supprimer-donnees"]);

function analyserArguments(argv) {
  const [commande, ...reste] = argv;
  const options = { confirmer: false, supprimerDonnees: false, nombre: undefined, cible: undefined, schema: "public" };
  const vues = new Set();
  for (let i = 0; i < reste.length; i++) {
    let [nom, valeur] = reste[i].split(/=(.*)/s, 2);
    if (vues.has(nom)) return { erreur: `Option répétée : ${nom}` };
    vues.add(nom);
    if (OPTIONS_DRAPEAU.has(nom)) {
      if (valeur !== undefined) return { erreur: `${nom} ne prend pas de valeur.` };
      if (nom === "--confirmer") options.confirmer = true;
      else options.supprimerDonnees = true;
    } else if (OPTIONS_VALEUR.has(nom)) {
      if (valeur === undefined) valeur = reste[++i];
      if (valeur === undefined || valeur === "" || valeur.startsWith("--")) return { erreur: `${nom} attend une valeur.` };
      if (nom === "--nombre") {
        if (!/^\d+$/.test(valeur) || Number(valeur) < 1) return { erreur: "--nombre attend un entier positif." };
        options.nombre = Number(valeur);
      } else if (nom === "--cible") options.cible = valeur;
      else options.schema = valeur;
    } else return { erreur: `Option inconnue : ${nom}` };
  }
  if (!["etat", "appliquer", "annuler"].includes(commande)) return { erreur: commande ? `Commande inconnue : ${commande}` : "Commande manquante." };
  if (commande !== "annuler" && (options.confirmer || options.supprimerDonnees || options.nombre !== undefined || options.cible !== undefined)) {
    return { erreur: "Les options --confirmer, --cible, --nombre et --supprimer-donnees ne s'appliquent qu'à « annuler »." };
  }
  return { commande, ...options };
}

// Date d'application : valeur texte enregistrée par PostgreSQL (run_on, sans
// fuseau), affichée telle quelle, sans conversion par le fuseau de Node.js.
const formatDate = (texte) => `${texte}, heure enregistrée par PostgreSQL, sans fuseau`;

async function principal() {
  const args = analyserArguments(process.argv.slice(2));
  if (args.erreur) {
    console.error(`${args.erreur}\n\n${USAGE}`);
    return 2;
  }
  // Garde-fous de l'annulation vérifiés AVANT de lire la configuration.
  if (args.commande === "annuler" && (!args.confirmer || !args.cible)) {
    console.error(`Annulation refusée : --confirmer et --cible HOTE:PORT/BASE sont obligatoires (elle supprime des tables et leurs données).\n\n${USAGE}`);
    return 2;
  }
  let config;
  try {
    config = lireConfigurationMigrations();
  } catch (err) {
    console.error(`Configuration PostgreSQL invalide : ${err.message}`);
    return 1;
  }
  if (!config) {
    console.error("PostgreSQL n'est pas configuré : renseignez DATABASE_URL ou DATABASE_MIGRATION_URL (voir docs/postgresql.md). Rien n'a été fait.");
    return 1;
  }
  console.log(`Base : ${decrireConfiguration(config)} — schéma ${args.schema}`);
  console.log(`Cible : ${identifiantCible(config)}`);

  if (args.commande === "etat") {
    const etat = await etatMigrations({ config, schema: args.schema });
    if (!etat.historique) console.log(`Historique (${TABLE_HISTORIQUE}) : absent — aucune migration appliquée.`);
    for (const m of etat.appliquees) console.log(`  appliquée   ${m.nom}  (${formatDate(m.le)})`);
    for (const n of etat.enAttente) console.log(`  en attente  ${n}`);
    for (const n of etat.modifiees) console.log(`  MODIFIÉE    ${n}  (contenu différent de celui appliqué)`);
    for (const n of etat.sansEmpreinte) console.log(`  SANS EMPREINTE ${n}`);
    for (const n of etat.inconnues) console.log(`  INCONNUE    ${n}  (enregistrée en base, absente du disque)`);
    for (const n of etat.empreintesOrphelines) console.log(`  ORPHELINE   ${n}  (empreinte sans historique)`);
    if (!etat.appliquees.length && !etat.enAttente.length) console.log("  (aucune migration)");
    const incoherent = etat.modifiees.length + etat.sansEmpreinte.length + etat.inconnues.length + etat.empreintesOrphelines.length;
    return incoherent ? 1 : 0;
  }

  const direction = args.commande === "appliquer" ? "up" : "down";
  const executees = await executerMigrations({
    config, direction, nombre: args.nombre, schema: args.schema, cible: args.cible, supprimerDonnees: args.supprimerDonnees,
  });
  if (!executees.length) console.log(direction === "up" ? "Aucune migration en attente." : "Aucune migration à annuler.");
  else console.log(`${direction === "up" ? "Appliquée(s)" : "Annulée(s)"} : ${executees.join(", ")}`);
  return 0;
}

principal()
  .then((code) => {
    process.exitCode = code;
  })
  .catch((err) => {
    // Les erreurs de src/db.js et src/migrations.js sont déjà masquées.
    const prefixe = err instanceof ErreurConfigurationBase ? "Configuration PostgreSQL invalide" : "Échec";
    console.error(`${prefixe} : ${err.message}${err.code ? ` (code ${err.code})` : ""}`);
    process.exitCode = 1;
  });
