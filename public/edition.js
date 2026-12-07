// Logique de l'éditeur du calendrier, sans DOM (V-08, testée sous Node par
// test/v08-corrections.test.js).
//
// Le navigateur normalise certaines valeurs de formulaire : un champ <input>
// supprime les retours à la ligne, un <textarea> transforme « \r\n » en « \n ».
// Comparer ces valeurs aux données enregistrées ferait croire à une
// modification qui n'existe pas (et retirerait l'approbation). On compare donc
// les valeurs du formulaire à ses PROPRES valeurs initiales, et l'on n'envoie
// au serveur que les champs réellement modifiés : les autres restent
// exactement tels qu'ils sont enregistrés, sans aucune normalisation.
"use strict";
(function (racine) {
  const CHAMPS_PUBLIABLES = Object.freeze(["plateforme", "format", "sujet", "legende", "image_url"]);

  // Champs dont la valeur actuelle diffère de la valeur initiale du formulaire.
  function champsModifies(initial, actuel) {
    const modifies = {};
    for (const [champ, valeur] of Object.entries(actuel)) if (valeur !== initial[champ]) modifies[champ] = valeur;
    return modifies;
  }

  // Un champ publiable a-t-il été modifié dans le formulaire ?
  const contenuModifie = (initial, actuel) => CHAMPS_PUBLIABLES.some((champ) => champ in actuel && actuel[champ] !== initial[champ]);

  racine.JurgenitaEdition = Object.freeze({ CHAMPS_PUBLIABLES, champsModifies, contenuModifie });
})(typeof window !== "undefined" ? window : globalThis);
