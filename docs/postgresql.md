# PostgreSQL — socle de JURGENITA 2.0 (lot J2.0-01A)

Ce lot pose les fondations relationnelles de la future plateforme
multi-agences. **Il ne change rien au fonctionnement actuel** : aucune route,
aucun écran, aucune donnée n'utilise encore PostgreSQL. Le stockage JSON
(`src/store.js`, dossier `data/`) reste la seule source des données
opérationnelles. Sans `DATABASE_URL`, JURGENITA fonctionne exactement comme
avant.

## 1. Architecture retenue

| Élément | Choix | Raison |
|---|---|---|
| Pilote | [`pg`](https://node-postgres.com) 8.x | Pilote de référence de l'écosystème Node.js, sans dépendance native, pool intégré. |
| Migrations | [`node-pg-migrate`](https://github.com/salsita/node-pg-migrate) 9.x | Maintenu, dédié à PostgreSQL, Node.js ≥ 20.11, migrations **SQL** versionnées, historique en base, verrou contre les exécutions simultanées, retour arrière. |
| ORM | Aucun | Le projet est en JavaScript natif avec Zod ; un ORM ajouterait une couche lourde sans besoin démontré. Les requêtes restent en SQL paramétré. |
| Validation de la configuration | Zod (déjà présent) | Même outil que le reste du projet. |

Fichiers :

- `src/db.js` : lecture et validation de la configuration, pool paresseux,
  requêtes, transactions, client isolé, fermeture, masquage des identifiants.
- `src/migrations.js` : exécution des migrations (application et retour
  arrière) et lecture de leur état.
- `scripts/migrations.mjs` : commandes en ligne (`etat`, `appliquer`,
  `annuler`).
- `migrations/` : fichiers SQL versionnés `NNNN_description.sql` (aucun
  autre fichier n'y est accepté).

Le module `src/db.js` :

- ne charge même pas le pilote `pg` tant qu'aucune connexion n'est demandée ;
- ne crée le pool qu'au premier besoin (`obtenirPool`, `requete`,
  `transaction`) ;
- borne les délais : connexion 5 s, requête 30 s (côté serveur via
  `statement_timeout`, côté client +5 s), connexion inactive libérée après
  10 s, 10 connexions au plus (réglables) ;
- gère l'événement `error` du pool (une connexion inactive coupée par le
  serveur ne fait pas tomber le processus) ;
- détruit une connexion dont le `ROLLBACK` a échoué au lieu de la remettre
  dans le pool ;
- `transaction()` n'annonce jamais un succès que PostgreSQL a annulé : si une
  requête a échoué pendant la transaction et que l'application a intercepté
  l'erreur, PostgreSQL répond `ROLLBACK` au `COMMIT` ; `transaction()` lève
  alors une `ErreurBase` de code `25P02` (« rien n'a été enregistré »). Pour
  tolérer une erreur à l'intérieur d'une transaction, utiliser un
  `SAVEPOINT` puis `ROLLBACK TO SAVEPOINT` ;
- se ferme proprement avec `fermer()` (idempotent).

## 2. Schéma initial (`migrations/0001_socle-agences.sql`)

```
agencies ──< agency_memberships >── users
   │
   ├──< clients ──< brands        (brands.agency_id = clients.agency_id, imposé)
   └──────────────< brands
```

| Table | Colonnes | Contraintes principales |
|---|---|---|
| `agencies` | id, name, slug, status, created_at, updated_at | slug unique (global), format `a-z0-9` avec tirets, ≤ 63 car. ; status ∈ active, suspended, archived |
| `users` | id, email, full_name, password_hash, status, created_at, updated_at | email unique, **normalisé** (minuscules, sans espaces : unicité insensible à la casse) ; password_hash NULL ou empreinte « `$algorithme$…` » (≥ 32 car.) ; status ∈ invited, active, disabled |
| `agency_memberships` | id, agency_id, user_id, role, status, created_at | (agency_id, user_id) unique ; role ∈ **owner, admin, manager, member** ; status ∈ invited, active, suspended, revoked |
| `clients` | id, agency_id, name, slug, contact_email, status, created_at, updated_at | (agency_id, slug) unique ; (agency_id, id) unique (cible de la clé des marques) ; contact_email normalisé ; status ∈ active, paused, archived |
| `brands` | id, agency_id, client_id, name, slug, status, created_at, updated_at | (agency_id, slug) unique ; **clé étrangère composite (agency_id, client_id) → clients (agency_id, id)** ; status ∈ active, paused, archived |

Règles communes :

- clés primaires UUID générées par PostgreSQL (`gen_random_uuid()`, intégré
  depuis PostgreSQL 13 : **aucune extension** à installer) ;
- toutes les clés étrangères sont en `ON DELETE RESTRICT` : rien n'est
  supprimé en cascade ; une agence ou un client référencés ne peuvent pas
  être supprimés. Code d'erreur d'un tel refus : `23001`
  (`restrict_violation`) depuis PostgreSQL 18, `23503` auparavant ; une
  référence vers une ligne absente ou vers le client d'une autre agence
  reste `23503` (`foreign_key_violation`) sur toutes les versions. Le code
  applicatif futur devra traiter les deux cas ;
- `updated_at` est imposé par un déclencheur à chaque modification (il ne
  peut pas être antidaté) ;
- le rattachement d'une ligne à son agence (`agency_id` de
  `agency_memberships`, `clients`, `brands`) est **immuable** (déclencheur) ;
- les deux fonctions déclencheurs (`jurgenita_maj_updated_at`,
  `jurgenita_agence_immuable`) fixent `SET search_path = pg_catalog` : une
  session dont le `search_path` contiendrait un `now()` ou un opérateur `=`
  homonyme ne peut pas en détourner le comportement (vérifié par le test
  P17) ;
- statuts et rôles en texte contrôlé par `CHECK` (plus simples à faire
  évoluer que des types `ENUM`) ;
- index : chaque clé étrangère est couverte par un index qui commence par
  ses colonnes ; index de recherche `(agency_id, name)` sur clients et
  marques ; unicités de slug et d'email indexées.

### Cohérence agence → client → marque

Une marque porte `agency_id` **et** `client_id`, et la clé étrangère
composite `(agency_id, client_id) → clients (agency_id, id)` garantit que le
client appartient à la même agence. Il est donc impossible, au niveau de la
base :

- de créer une marque dans l'agence A rattachée au client de l'agence B ;
- de déplacer une marque vers le client d'une autre agence ;
- de déplacer un client (et ses marques) vers une autre agence ;
- de changer l'identifiant d'un client qui a des marques.

Les tests d'intégration P6 vérifient chacun de ces cas, et échouent si la
clé composite ou le déclencheur d'immuabilité sont retirés (vérifié par
mutation).

### Accès futurs des clients externes

`agency_memberships` est réservé aux **collaborateurs** de l'agence ; aucun
rôle « client » n'y est accepté (contrainte `CHECK`). Les accès des clients
externes (validation, consultation) seront modélisés dans une table distincte,
rattachée à `(agency_id, client_id)` par la même clé composite, avec ses
propres permissions. Ainsi un accès client ne pourra jamais être confondu
avec un rôle de collaborateur.

## 3. Configuration

Toutes les variables sont facultatives ; sans `DATABASE_URL`, PostgreSQL est
désactivé.

| Variable | Défaut | Rôle |
|---|---|---|
| `DATABASE_URL` | — | `postgres://UTILISATEUR:MOT_DE_PASSE@HOTE:5432/BASE[?paramètres]`. Caractères spéciaux encodés (`@` → `%40`). Seuls quelques paramètres sont acceptés (voir ci-dessous). Utilisée par l'application **et** par les migrations si `DATABASE_MIGRATION_URL` est absente. |
| `DATABASE_SSL` | `disable` en local (localhost, 127.0.0.1, ::1), `verify-full` ailleurs | `disable`, `require` (chiffré, certificat **non** vérifié) ou `verify-full` (chiffré, certificat et nom d'hôte — ou adresse IP — vérifiés). |
| `DATABASE_SSL_CA_FILE` | — | Certificat PEM de l'autorité du fournisseur, avec `verify-full` uniquement. |
| `DATABASE_POOL_MAX` | 10 | 1 à 100. |
| `DATABASE_CONNECT_TIMEOUT_MS` | 5000 | 100 à 60000. |
| `DATABASE_STATEMENT_TIMEOUT_MS` | 30000 | 100 à 600000 (application seulement). |
| `DATABASE_MIGRATION_URL` | — | Adresse **dédiée aux migrations** (même forme et mêmes règles que `DATABASE_URL`). Jamais lue par l'application. Recommandée quand `DATABASE_URL` passe par un concentrateur de connexions (section 8). |
| `DATABASE_MIGRATION_STATEMENT_TIMEOUT_MS` | 0 (sans limite) | 0 à 86400000. Durée maximale d'une requête de migration. |
| `DATABASE_MIGRATION_LOCK_TIMEOUT_MS` | 10000 | 100 à 600000. Attente maximale d'un verrou de table par une migration (voir section 4). |

Une valeur invalide est refusée avec un message qui ne recopie jamais
l'adresse, le mot de passe ni la valeur fautive. Les sockets Unix ne sont
pas pris en charge.

### Paramètres d'adresse (fournisseurs cloud)

Les adresses fournies par les hébergeurs (Neon, Supabase, Render, Railway,
Heroku, Scalingo, AWS RDS, Azure, Google Cloud SQL…) portent souvent
`?sslmode=require`, parfois `&channel_binding=require`. Ces paramètres sont
acceptés, **sans jamais affaiblir** la sécurité :

| Paramètre | Valeurs | Effet |
|---|---|---|
| `sslmode` | `require`, `verify-ca`, `verify-full` | Chiffrement **avec vérification complète** du certificat (`verify-full`) : un mode de l'adresse ne désactive jamais la vérification. |
| | `prefer`, `allow` | Aucun effet : règle par défaut (vérifié à distance, sans TLS en local). |
| | `disable` | Accepté en local seulement. À distance : refusé, sauf choix explicite `DATABASE_SSL=disable` (réseau privé). |
| `sslrootcert` | `system` uniquement | Autorités de certification du système, vérification complète. Un chemin de fichier est refusé : utiliser `DATABASE_SSL_CA_FILE`. |
| `channel_binding` | `disable`, `prefer`, `require` | `prefer`/`require` : liaison de canal SCRAM-SHA-256-PLUS utilisée si le serveur la propose (TLS requis ; `require` sans TLS est refusé). Le pilote `pg` ne permet pas de l'**exiger** : la protection contre l'usurpation repose sur la vérification du certificat. |

Tout autre paramètre (`host`, `options`, `sslcert`, `sslkey`, `sslpassword`,
`target_session_attrs`…) est refusé, de même qu'un paramètre répété. Le
pilote ne reçoit jamais l'adresse brute : seulement des champs validés.

`DATABASE_SSL` reste prioritaire, mais ne peut pas contredire l'adresse :
`DATABASE_SSL=require` ou `disable` avec `sslmode=verify-full`,
`verify-ca` ou `sslrootcert=system`, et `DATABASE_SSL=disable` avec
`sslmode=require`, sont refusés. Le seul moyen d'obtenir un chiffrement
**sans** vérification est donc `DATABASE_SSL=require`, choisi explicitement.

Hébergement : préférez `verify-full` (avec `DATABASE_SSL_CA_FILE` si le
fournisseur utilise sa propre autorité, ou `sslrootcert=system` s'il utilise
une autorité publique). `require` ne protège pas contre l'usurpation du
serveur : à réserver aux hébergeurs qui ne fournissent pas de certificat
vérifiable, en connaissance de cause.

### Hôte donné par adresse IP

Avec `verify-full`, l'adresse IP est vérifiée contre le certificat (entrée
`IP:` de son *Subject Alternative Name*). Aucune indication de nom (SNI)
n'est envoyée pour une IP (RFC 6066 l'interdit) : le module ne force plus le
`servername`, ce qui supprimait l'avertissement Node `DEP0123` sans rien
retirer à la vérification. Un certificat qui ne contient que des noms DNS
est refusé pour une connexion par IP : utilisez alors le nom d'hôte.

## 4. Commandes de migration

Les migrations ne sont **jamais** exécutées au démarrage du serveur ni par
`npm start`, `npm run dev` ou `npm test` : uniquement par ces commandes
explicites, qui lisent `DATABASE_MIGRATION_URL` si elle est renseignée,
sinon `DATABASE_URL` (environnement ou `.env`). Chaque commande affiche la
base visée (sans mot de passe) et son identifiant `Cible : HOTE:PORT/BASE`.

| Commande | Effet |
|---|---|
| `npm run db:etat` | Liste les migrations appliquées (avec leur date d'application), en attente, et toute incohérence : `MODIFIÉE` (contenu changé depuis son application), `SANS EMPREINTE`, `INCONNUE` (en base mais absente du disque), `ORPHELINE` (empreinte sans historique). Code de sortie 1 en cas d'incohérence. Lecture seule. |
| `npm run db:migrer` | Applique toutes les migrations en attente, **dans une seule transaction** : si l'une échoue, aucune n'est appliquée. |
| `npm run db:annuler -- --confirmer --cible HOTE:PORT/BASE` | Retour arrière de la dernière migration appliquée (section `-- Down Migration`). **Supprime les tables concernées et leurs données.** Voir les garde-fous ci-dessous. `--nombre N` annule les N dernières. |

Option commune : `--schema NOM` (`public` par défaut). Une option inconnue ou
répétée est refusée.

### Historique, empreintes et verrou

- Historique : table `jurgenita_migrations` (celle de `node-pg-migrate`).
  Sa colonne `run_on` est un `timestamp without time zone` : `db:etat`
  affiche **exactement la valeur enregistrée par PostgreSQL** (lue en texte),
  sans conversion par le fuseau de Node.js (`TZ`) ; la même commande donne
  le même affichage quel que soit le fuseau du poste.
- **Empreintes** : table `jurgenita_migrations_empreintes (nom, sha256,
  enregistree_le)`. L'empreinte SHA-256 du fichier (fins de ligne CRLF
  ramenées à LF ; un retour chariot isolé n'est pas normalisé) est
  enregistrée **dans la même transaction** que la migration, et retirée
  avec son retour arrière. Avant toute exécution, montée comme descente,
  l'outil compare le disque à la base et **refuse tout** (code `EMPREINTE`,
  rien n'est exécuté) si une migration appliquée a été modifiée, n'a pas
  d'empreinte, a disparu du disque, ou si une empreinte n'a pas
  d'historique. Une migration appliquée ne se modifie pas : on en écrit une
  nouvelle.
- Fins de ligne : `.gitattributes` impose `eol=lf` aux fichiers
  `migrations/*.sql`. Sous Windows (Git avec `core.autocrlf`), ils sont
  donc extraits en LF comme ailleurs : le SQL envoyé à PostgreSQL (corps
  des fonctions compris) est identique octet pour octet sur tous les
  systèmes (vérifié par le test D17 : ni CR, ni BOM, UTF-8 valide).
- Verrou : un verrou consultatif propre à JURGENITA est pris pour la durée
  de l'opération ; une seconde opération simultanée est refusée aussitôt
  (code `VERROU`) au lieu d'attendre. Le verrou de `node-pg-migrate` reste
  actif en plus. La lecture de l'état n'est pas bloquée.
- L'ordre est vérifié : une migration non appliquée ne peut pas précéder une
  migration déjà appliquée.

### Délais des migrations longues

Les délais de l'application (30 s par requête) ne s'appliquent **pas** aux
migrations : elles utilisent leur propre connexion (`application_name =
jurgenita-migrations`), sans délai côté client, avec :

- `statement_timeout` = `DATABASE_MIGRATION_STATEMENT_TIMEOUT_MS` (0 = sans
  limite par défaut : une création d'index sur une grosse table peut durer) ;
- `lock_timeout` = `DATABASE_MIGRATION_LOCK_TIMEOUT_MS` (10 s par défaut) :
  si une table est occupée par une autre session, la migration **abandonne**
  (code `55P03`, rien n'est appliqué) au lieu d'attendre indéfiniment — une
  attente de verrou exclusif bloquerait derrière elle tout le trafic de la
  table. Relancer plus tard, ou augmenter le délai en connaissance de cause.

### Garde-fous du retour arrière

`annuler` exige, **avant même de lire la configuration** :

1. `--confirmer` ;
2. `--cible HOTE:PORT/BASE` : l'identifiant exact de la base visée, tel
   qu'affiché par `npm run db:etat` (ligne `Cible :`). Une autre valeur, ou
   son absence, est refusée (code `CIBLE`) sans connexion. On ne peut donc
   pas annuler sur la mauvaise base par une variable d'environnement
   oubliée ;
3. `--supprimer-donnees` en plus si **une table du schéma contient des
   lignes** (hors historique et empreintes) : sinon refus (code `DONNEES`)
   avec la liste des tables concernées. Faites d'abord une sauvegarde
   (`pg_dump`).

Le contrôle des empreintes et le verrou s'appliquent aussi au retour
arrière.

Stratégie de retour arrière : chaque migration contient sa section
`-- Down Migration`. En production, on préfère une **nouvelle migration
corrective** (vers l'avant) ; `annuler` sert surtout en développement, ou en
production juste après un déploiement raté, avant toute donnée réelle, et
après sauvegarde.

Nouvelle migration : créer `migrations/0002_description.sql` (numéro suivant,
minuscules et tirets) avec une section `-- Up Migration` puis
`-- Down Migration`. Ne jamais modifier une migration déjà appliquée
quelque part : l'outil la refuserait (empreinte).

## 5. Créer une base de développement

Avec PostgreSQL 13 ou plus récent installé localement (exemple fictif, à
adapter ; choisissez votre propre mot de passe) :

```bash
sudo -u postgres psql -c "CREATE ROLE jurgenita_dev LOGIN PASSWORD 'choisissez-un-mot-de-passe'"
sudo -u postgres psql -c "CREATE DATABASE jurgenita_dev OWNER jurgenita_dev"
```

Puis dans `.env` (jamais dans Git) :

```
DATABASE_URL=postgres://jurgenita_dev:choisissez-un-mot-de-passe@127.0.0.1:5432/jurgenita_dev
```

et :

```bash
npm run db:etat
npm run db:migrer
```

Le rôle n'a pas besoin d'être superutilisateur : il suffit qu'il possède la
base (aucune extension n'est créée).

### Tests d'intégration

Ils utilisent **uniquement** `JURGENITA_TEST_DATABASE_URL` (jamais
`DATABASE_URL`), dont le nom de base doit contenir « test » : sinon les tests
s'arrêtent en erreur au lieu de toucher une autre base. Chaque exécution
travaille dans un schéma jetable `j2t_…`, supprimé à la fin.

```bash
sudo -u postgres psql -c "CREATE ROLE jurgenita_test LOGIN PASSWORD 'mot-de-passe-de-test'"
sudo -u postgres psql -c "CREATE DATABASE jurgenita_test OWNER jurgenita_test"
JURGENITA_TEST_DATABASE_URL=postgres://jurgenita_test:mot-de-passe-de-test@127.0.0.1:5432/jurgenita_test npm run test:pg
```

L'adresse de test doit contenir un mot de passe (fictif) d'au moins
8 caractères : les tests vérifient qu'il n'apparaît nulle part, et refusent
de tourner plutôt que de réussir à vide.

Sans cette variable, `npm test` les affiche comme **ignorés** (SKIP, avec
leur motif) : ils ne sont alors pas considérés comme réussis.

**CI GitHub** : le job `postgresql` (Ubuntu) démarre un service PostgreSQL
jetable (mot de passe fictif propre à la CI) et exécute, pour Node 20 et 22
avec PostgreSQL 16, et Node 22 avec PostgreSQL 18 :
`npm run check`, `npm run test:pg` (nombre exact de tests exigé, aucun
ignoré), la suite complète `npm test` avec la base (aucun test PostgreSQL
ignoré), puis les commandes `db:etat`, `db:migrer` et `db:annuler` de bout en
bout (refus sans `--cible` et avec une mauvaise cible compris). Les jobs
existants (Ubuntu et Windows × Node 20/22, macOS Node 22) sont inchangés et
y ignorent toujours ces tests.

Les tests TLS (`test/j2-01a-tls.test.js`) tournent partout, sans base : un
faux serveur PostgreSQL local négocie TLS avec des certificats **fictifs**
(`test/fixtures/tls-fictif/`, autorité de test dont la clé a été détruite).

## 6. Précautions de sécurité

- Identifiants : le mot de passe et l'adresse complète ne sont stockés dans
  aucun objet de configuration (table privée au module) ; ils n'apparaissent
  ni dans `JSON.stringify`, ni dans `console.log`/`util.inspect` (même avec
  `%o`), ni dans les messages d'erreur (masquage `postgres://u:[masqué]@…`
  et des valeurs exactes), ni dans les journaux des migrations. La
  description affichable est `hôte:port/base (utilisateur …, TLS …)`.
- `.env` est ignoré par Git ; `.env.example` ne contient aucune valeur.
- Requêtes : toujours paramétrées (`$1`, `$2`…), jamais de concaténation de
  données.
- Moindre privilège : en production, le rôle applicatif ne devrait pas être
  propriétaire du schéma (un rôle de migration distinct qui possède les
  tables, et un rôle applicatif limité à `SELECT/INSERT/UPDATE/DELETE`). À
  mettre en place avec le déploiement.
- Mots de passe des utilisateurs : seule une empreinte est acceptée par la
  base (garde-fou `CHECK`) ; le format exact (scrypt, comme l'accès
  administrateur actuel, ou argon2id) sera fixé avec l'authentification.

### Isolation multi-tenant : état réel

L'isolation entre agences **n'est pas complète** à ce stade. Ce lot apporte :

- `agency_id NOT NULL` sur toute donnée propre à une agence ;
- l'impossibilité de mélanger client et marque de deux agences ;
- l'immuabilité du rattachement à l'agence.

Il **manque** encore, et rien ne doit être présenté comme isolé avant :

- les contrôles applicatifs (chaque requête filtrée par l'agence de la
  session, vérification du rôle) — avec l'authentification multi-agences ;
- les politiques de sécurité PostgreSQL (`ROW LEVEL SECURITY` avec un
  paramètre de session `app.agency_id`, rôle applicatif non propriétaire)
  et leurs tests ;
- la protection de la table globale `users` (un utilisateur peut appartenir à
  plusieurs agences : ses données ne doivent être visibles que des agences
  où il est membre).

## 7. Limites de ce sous-lot

- Aucune route, aucun écran, aucune donnée de JURGENITA n'utilise encore
  PostgreSQL ; `server.js` ne l'importe pas.
- Aucune migration des données JSON existantes (prévue en J2.0-01C).
- Pas d'authentification multi-agences ni de contrôle des rôles (J2.0-01B).
- Pas de politiques RLS ni de rôles PostgreSQL séparés (voir ci-dessus).
- `agency_memberships` n'a pas de `updated_at` (non demandé) : à ajouter si
  l'historique des changements de rôle devient nécessaire.
- Pas de prise en charge des sockets Unix ; seuls `sslmode`,
  `sslrootcert=system` et `channel_binding` sont acceptés dans l'adresse.
- La liaison de canal ne peut pas être exigée avec le pilote `pg`.
- Compatibilité PgBouncer **non déclarée** : voir section 8.
- Les tests d'intégration ne tournent que dans le job `postgresql` de la CI
  (Ubuntu) ; ils sont ignorés sous Windows et macOS.
- `node-pg-migrate` 9 exige Node.js ≥ 20.11 (le champ `engines` du projet
  passe de `>=20` à `>=20.11`).

## 8. PgBouncer et concentrateurs de connexions (étude, sans prise en charge)

**JURGENITA ne déclare pas de compatibilité PgBouncer.** Une étude a été
menée avec PgBouncer 1.22 devant PostgreSQL 16 (environnement de test local,
données fictives) ; elle n'est pas reproduite par la CI. Résultats :

| Essai | PgBouncer, mode `transaction` | PgBouncer, mode `session` |
|---|---|---|
| Pool de l'application (`src/db.js`) | **Refusé à la connexion** : `08P01 unsupported startup parameter: statement_timeout` | Même refus |
| Une seule commande de migration | Fonctionne en apparence | Fonctionne |
| Deux commandes de migration simultanées | **Dangereux** : la seconde session a obtenu le *même* verrou consultatif et hérité du `lock_timeout` de la première (même connexion serveur réutilisée) : l'exclusion mutuelle est perdue | Correct : seconde opération refusée (`VERROU`), connexions serveur distinctes |

Conséquences :

1. **Pool applicatif** : il envoie `statement_timeout` au démarrage de la
   connexion, paramètre que PgBouncer refuse par défaut. Il ne fonctionne
   donc pas derrière PgBouncer sans réglage côté PgBouncer
   (`ignore_startup_parameters`), qui supprimerait silencieusement ce délai
   de sécurité. **Aucun contournement n'est ajouté** : à étudier avec le
   déploiement (par exemple délai fixé par rôle, `ALTER ROLE … SET
   statement_timeout`, à tester réellement).
2. **Migrations** : elles utilisent des verrous de session (verrou
   consultatif, `SET search_path`, `lock_timeout`), incompatibles avec le
   mode `transaction`. Elles exigent une **connexion directe** à PostgreSQL,
   ou PgBouncer en mode `session`.
3. **Séparation des adresses** : `DATABASE_MIGRATION_URL` permet de garder
   `DATABASE_URL` sur un concentrateur (quand le point 1 sera résolu) tout en
   faisant passer les migrations par une connexion directe. Les
   hébergeurs qui proposent les deux fournissent généralement une adresse
   « directe » (ou « session », port 5432) et une adresse « poolée »
   (souvent port 6543) : utiliser la directe pour `DATABASE_MIGRATION_URL`.
4. Les autres concentrateurs (pgcat, Supavisor, RDS Proxy, Odyssey) n'ont
   **pas** été testés.
