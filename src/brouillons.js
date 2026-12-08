// Brouillons de réponses et de mails (Lot F1, D1) : propres à chaque marque.
//
// Le fichier drafts.json reste unique (format et emplacement inchangés, aucune
// migration) ; chaque brouillon porte la marque qui l'a créé. Règles :
// - la marque est TOUJOURS celle de la requête, déjà validée par le serveur
//   (marque existante) : une marque fournie dans le corps est ignorée ;
// - une marque ne voit que ses propres brouillons ;
// - un ancien brouillon sans marque n'est visible dans AUCUNE marque : il n'est
//   ni supprimé, ni rattaché arbitrairement à une marque (il reste dans le fichier).
// Le serveur (POST /api/drafts) et l'outil de l'agent (preparer_brouillon)
// passent tous deux par ce module.
import * as store from "./store.js";
import * as brands from "./brands.js";

// Marque existante obligatoire (404 sinon) : jamais de lecture ni d'écriture
// pour une marque inconnue ou mal formée.
const marqueValide = (brand) => brands.get(String(brand)).id;

export function lister(brand) {
  const id = marqueValide(brand);
  const tous = store.read("drafts");
  if (!Array.isArray(tous)) return [];
  return tous.filter((d) => d && typeof d === "object" && !Array.isArray(d) && d.marque === id);
}

export function creer(brand, champs = {}) {
  const id = marqueValide(brand);
  // `marque` et `cree` sont posés ici, après les champs reçus : jamais imposés par la requête.
  return store.append("drafts", { ...champs, marque: id, cree: new Date().toISOString() });
}
