#!/usr/bin/env node
// F2c-2 — Prévisualisation du nouveau calcul de programmation (lecture seule).
//
// À lancer AVANT de redémarrer Jurgenita avec F2c-2, avec le MÊME fuseau (TZ)
// que le serveur :
//   TZ=Europe/Paris node scripts/liste-programmation.mjs
//
// Liste les contenus approuvés (hors démonstration) dont :
// - l'instant de publication change (ancien calcul : heure du serveur ; nouveau :
//   fuseau de la marque) ;
// - la publication devient impossible (ex. heure vide, autrefois 09:00) ;
// - la date ou l'heure est absente ou invalide.
// Mêmes lignes que le rapport affiché au démarrage du serveur.
//
// Garanties : aucune écriture, aucun statut modifié, aucun appel réseau, aucun
// secret ni jeton lu (seulement la liste des marques, leur calendrier et leur
// profil). Code de sortie : 0 si rien n'est concerné, 1 sinon (information).
//
// Le calcul HISTORIQUE dépend du fuseau de ce processus (variable TZ) : il
// reproduit le serveur seulement si TZ est identique.
import * as store from "../src/store.js";
import { rapportProgrammation, donneesRapport } from "../src/approbation.js";
import { fuseauMarque } from "../src/temps.js";

const fuseauProcessus = new Intl.DateTimeFormat().resolvedOptions().timeZone || "inconnu";
const r = rapportProgrammation(donneesRapport((n, b) => store.read(n, b)), new Date(), fuseauProcessus, (profil) => fuseauMarque(profil.fuseau));

console.log(`Ancien calcul : fuseau de ce processus (TZ) = ${fuseauProcessus}. Lancez ce script avec le même TZ que le serveur.`);
console.log(r.entete);
for (const l of r.lignes) console.log(`    ${l}`);
process.exitCode = r.lignes.length ? 1 : 0;
