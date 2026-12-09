// Validation stricte des entrées de l'API (V-14), avec Zod (déjà utilisé par
// le projet). Règles :
// - toute clé inconnue est refusée (400) : aucun champ réservé au circuit de
//   publication (post_id, publications_precedentes…) ne peut être injecté ;
// - types, formats et tailles contrôlés ;
// - messages en français, qui ne recopient JAMAIS la valeur reçue (seulement
//   le nom du champ concerné).
// Les champs `id` et `approbation` d'un contenu restent ignorés en silence à
// la création, comme le prévoit V-08 (identifiant généré, approbation calculée
// côté serveur uniquement).
import { z } from "zod";

const refus = (message) => Object.assign(new Error(message), { status: 400 });

// Contrôle ; message sans valeur reçue : « quoi : champ : raison ».
export function valider(schema, valeur, quoi) {
  const r = schema.safeParse(valeur);
  if (r.success) return r.data;
  const p = r.error.issues[0];
  const champ = p?.path?.length ? String(p.path[0]) : "";
  // Le nom d'une clé inconnue est lui aussi une donnée reçue : jamais affiché.
  // Seul le nom d'un champ ATTENDU (défini par le schéma) peut l'être.
  const raison = p?.code === "unrecognized_keys" ? "champ non accepté" : `${/^[a-z_]{1,40}$/.test(champ) ? champ : "?"} : valeur invalide`;
  throw refus(`${quoi} : ${raison}.`);
}

const CONTROLE = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/; // tabulation et retours à la ligne permis dans les textes longs
const LIGNE = /[\x00-\x1f\x7f\u2028\u2029]/; // une seule ligne : aucun caractère de contrôle
const texte = (max) => z.string().max(max).refine((s) => !CONTROLE.test(s));
const ligne = (max) => z.string().max(max).refine((s) => !LIGNE.test(s));
const DATE = z.string().refine((s) => s === "" || (/^\d{4}-\d{2}-\d{2}$/.test(s) && !Number.isNaN(Date.parse(`${s}T00:00:00Z`)) && new Date(`${s}T00:00:00Z`).toISOString().startsWith(s)));
const HEURE = z.string().refine((s) => s === "" || /^([01]\d|2[0-3]):[0-5]\d$/.test(s));
const URL_IMAGE = z.string().max(2000).refine((s) => {
  if (s === "") return true;
  if (LIGNE.test(s) || /\s/.test(s)) return false;
  try { const u = new URL(s); return u.protocol === "https:" || u.protocol === "http:"; } catch { return false; }
});

// ---------------------------------------------------------------------------
// Calendrier (champs réellement envoyés par l'interface : public/app.js)
// ---------------------------------------------------------------------------
// Statuts possibles à la CRÉATION : idée ou brouillon seulement. L'approbation
// (V-08), l'envoi en validation et les statuts posés par la publication (V-04)
// passent toujours par la modification ou par le circuit de publication.
const STATUTS_CREATION = ["idée", "brouillon"];
const CHAMPS_CONTENU = {
  date: DATE,
  heure: HEURE,
  plateforme: ligne(50),
  format: ligne(100),
  sujet: ligne(300),
  legende: texte(5000),
  image_url: URL_IMAGE,
};
const CreationContenu = z.strictObject({ ...CHAMPS_CONTENU, statut: z.enum(STATUTS_CREATION) }).partial();
const ModificationContenu = z.strictObject({
  id: z.string().min(1).max(100),
  ...Object.fromEntries(Object.entries(CHAMPS_CONTENU).map(([k, s]) => [k, s.optional()])),
  // Le statut est ensuite contrôlé par les règles V-04 existantes (publisher.STATUTS, verifierModification).
  statut: z.string().max(40).optional(),
  // Seul effacement permis du message d'erreur (« Remettre en brouillon »).
  erreur: z.literal("").optional(),
});

export function creationContenu(body) {
  const { id: _id, approbation: _a, ...reste } = body; // V-08 : ignorés
  return valider(CreationContenu, reste, "Contenu refusé");
}
export function modificationContenu(body) {
  const { approbation: _a, ...reste } = body; // V-08 : ignorée
  return valider(ModificationContenu, reste, "Modification refusée");
}

// F1 (D2) : confirmation d'une publication faite à la main. Identifiant du
// contenu et, facultativement, référence de la publication (une ligne, 200
// caractères au plus). Toute autre clé est refusée (statut, approbation…).
const PublicationManuelle = z.strictObject({
  id: z.string().min(1).max(100),
  post_id: ligne(200).optional(),
});
export function publicationManuelle(body) {
  return valider(PublicationManuelle, body, "Confirmation refusée");
}

// ---------------------------------------------------------------------------
// Profil (champs du formulaire public/app.js PROFILE_FIELDS, plus ceux des
// profils d'origine : site_web, langue)
// ---------------------------------------------------------------------------
// F2b (D9) : fuseau de la marque, identifiant IANA reconnu (ex. Africa/Douala),
// ou vide (fuseau par défaut de l'interface, Africa/Douala). Même règle que
// public/app.js fuseauValide.
export function fuseauValide(fuseau) {
  if (typeof fuseau !== "string" || !/^(UTC|[A-Za-z_]+(\/[A-Za-z0-9_+-]+){1,2})$/.test(fuseau)) return false;
  try { new Intl.DateTimeFormat("en-US", { timeZone: fuseau }); return true; } catch { return false; }
}
const liste = z.array(ligne(300)).max(50);
const Profil = z.strictObject({
  prenom: ligne(100),
  appellation: ligne(100),
  marque: ligne(100),
  activite: ligne(500),
  niche: ligne(500),
  ton_de_marque: texte(2000),
  plateformes: liste,
  objectifs: liste,
  regles: liste,
  concurrents: liste,
  mots_cles_veille: liste,
  site_web: ligne(500),
  langue: ligne(50),
  fuseau: ligne(100).refine((s) => s === "" || fuseauValide(s)),
  heure_reveil: HEURE,
}).partial();
export const profil = (body) => valider(Profil, body, "Profil refusé");

// ---------------------------------------------------------------------------
// Références vers les API externes (V-14) : jamais de caractère qui change le
// chemin de l'API (« / », « ? », « # », « . », « % », espace…).
// ---------------------------------------------------------------------------
export const RESEAUX_META = ["instagram", "facebook", "instagram_dm", "messenger"];
// Identifiants Meta : commentaire (« 123 » ou « 123_456 ») ou destinataire d'un message privé.
export const REF_META = /^[A-Za-z0-9_]{1,128}$/;
export const MESSAGE_MAX = 8000;
const ReponseCommunaute = z.strictObject({
  reseau: z.enum([...RESEAUX_META, "google"]),
  ref: z.string().min(1).max(512),
  message: texte(MESSAGE_MAX).refine((s) => s.trim() !== ""),
});
export const reponseCommunaute = (body) => valider(ReponseCommunaute, body, "Réponse refusée");

// Avis Google : accounts/…/locations/…/reviews/…, sous l'établissement de la
// marque active (F2a). L'établissement est toujours fourni explicitement par
// l'appelant (brands.config(marque).googleBusinessLocation, V-03) : aucune
// valeur par défaut, jamais la variable d'environnement brute. Établissement
// absent ou mal formé : invérifiable, donc refusé.
const EMPLACEMENT_GOOGLE = /^accounts\/[A-Za-z0-9_-]{1,100}\/locations\/[A-Za-z0-9_-]{1,100}$/;
const NOM_AVIS = /^accounts\/[A-Za-z0-9_-]{1,100}\/locations\/[A-Za-z0-9_-]{1,100}\/reviews\/[A-Za-z0-9_-]{1,200}$/;
export const emplacementGoogleValide = (location) => typeof location === "string" && EMPLACEMENT_GOOGLE.test(location);
export function nomAvisValide(name, location) {
  return typeof name === "string" && NOM_AVIS.test(name) && emplacementGoogleValide(location) && name.startsWith(`${location}/reviews/`);
}

// ---------------------------------------------------------------------------
// Couleur d'une marque : #rrggbb uniquement (insérée dans un style).
// ---------------------------------------------------------------------------
export const COULEUR = /^#[0-9a-fA-F]{6}$/;
