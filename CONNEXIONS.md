# Brancher Jurgenita sur vos vrais comptes

Il y a deux sortes de connexions :

- **Les vôtres** (clé Claude, Gmail, Agenda, Telegram) se règlent dans le fichier **`.env`** du dossier `jurgenita` (copiez `.env.example` en `.env`). Après chaque modification du `.env`, **relancez Jurgenita** : `Ctrl + C` puis `npm.cmd start`.
- **Celles de chaque marque** (Instagram, Facebook, Meta Ads, avis Google, TikTok, LinkedIn) se saisissent dans **Profil → Accès de la marque**, après avoir choisi la marque en haut à droite. Elles sont gardées dans `data/secrets/`, hors de Git, dans un dossier réservé à votre compte (voir [la section 9](#9-protection-du-dossier-des-secrets)). Vous pouvez aussi mettre les accès d'**une** marque dans le `.env`, à condition d'indiquer laquelle avec `JURGENITA_ENV_MARQUE=<identifiant de la marque>` (par exemple `JURGENITA_ENV_MARQUE=resto-afrik`). Sans cette ligne, ou si cette marque n'existe plus, les accès du `.env` ne sont attribués à aucune marque et un avertissement s'affiche au démarrage : ils ne passent jamais à une autre marque, quel que soit l'ordre des marques.

L'onglet **Profil → Connexions** indique ce qui est branché pour la marque active.

**Avant tout** : Jurgenita demande une connexion administrateur. Au premier démarrage, le secret se trouve dans un fichier dont la console affiche le chemin (voir [la section 10](#10-connexion-administrateur-et-hébergement)).

> Ces clés donnent accès à vos comptes : ne les envoyez à personne et ne les mettez jamais sur GitHub (le `.env` est déjà exclu).

---

## 1. Le cerveau : clé API Anthropic (à faire en premier)

Sans elle, Jurgenita reste en mode démo, même si vos comptes sont connectés.

1. Allez sur **https://console.anthropic.com** et créez un compte (c'est séparé de l'abonnement Claude Pro).
2. **Billing** : ajoutez des crédits (5 $ minimum).
3. **API Keys → Create Key** : copiez la clé (`sk-ant-…`).
4. Dans `.env` : `ANTHROPIC_API_KEY=sk-ant-...`

L'analyse photo et vidéo du Studio ne demande rien de plus.

---

## 2. Gmail + Google Agenda

Jurgenita lit les mails des 3 derniers jours (hors promotions et réseaux sociaux) et votre agenda du jour. Elle crée ses réponses comme **brouillons dans Gmail**, et **n'envoie jamais rien**.

1. Ouvrez **https://console.cloud.google.com** et créez un projet nommé « Jurgenita ».
2. Ouvrez **API et services → Bibliothèque** et activez **Gmail API**, puis **Google Calendar API**.
3. Ouvrez **Écran de consentement OAuth** (ou « Google Auth Platform »).
   - Type : **Externe**. Nom : Jurgenita. Indiquez votre adresse e-mail.
   - Dans **Utilisateurs test**, ajoutez votre adresse Gmail.
4. Ouvrez **Identifiants → Créer des identifiants → ID client OAuth**.
   - Type d'application : **Application de bureau**.
   - Copiez l'**ID client** et le **Code secret** dans `.env` :
     ```
     GOOGLE_CLIENT_ID=xxxx.apps.googleusercontent.com
     GOOGLE_CLIENT_SECRET=xxxx
     ```
5. Relancez Jurgenita, puis dans **Profil → Connexions**, cliquez sur **Connecter mon compte Google**.
   - Google affiche « Cette application n'a pas été validée ». C'est normal, c'est votre propre application. Cliquez sur **Paramètres avancés → Accéder à Jurgenita**, puis autorisez.

**Sécurité de la connexion Google** : seule une session administrateur ouverte peut lancer la connexion. Jurgenita la lie à cette session et à un cookie temporaire (`jurgenita_oauth`, ou `__Secure-jurgenita_oauth` en HTTPS : `HttpOnly`, `SameSite=Lax`, limité à l'adresse de retour, 10 minutes). Le retour de Google est refusé, **sans aucun appel à Google et sans toucher au jeton enregistré**, si :

- le cookie manque ou ne correspond pas ;
- la session a été fermée, a expiré, ou le secret administrateur a été renouvelé ;
- plus de 10 minutes se sont écoulées, ou le lien a déjà servi ;
- le retour n'arrive pas par le même point d'écoute que le lancement.

La page affiche alors « Lien de connexion expiré ou invalide » ; le motif est noté dans le journal de Jurgenita. Recommencez depuis **Profil → Connexions**, dans le même navigateur. Lancer une nouvelle connexion annule la précédente.

**Hébergement derrière un reverse proxy** : Google renvoie le navigateur vers l'adresse de retour du point d'écoute utilisé :

- en local : `http://127.0.0.1:<port>/auth/google/callback` (comme avant) ;
- par le reverse proxy : `<JURGENITA_URL_PUBLIQUE>/auth/google/callback`, par exemple `https://jurgenita.mon-agence.fr/auth/google/callback`. Elle vient uniquement de `JURGENITA_URL_PUBLIQUE`, jamais de l'en-tête `Host`.

Un ID client de type « Application de bureau » n'accepte que les adresses locales. Pour connecter Google depuis l'adresse publique, créez un ID client de type **Application Web**. Ajoutez dans **URI de redirection autorisés** l'adresse publique ci-dessus, et l'adresse locale si vous l'utilisez aussi (par exemple `http://127.0.0.1:3000/auth/google/callback`). Sans cette déclaration, Google refuse la connexion (`redirect_uri_mismatch`).

**Bon à savoir** : tant que l'application est « En test », Google coupe l'accès au bout de 7 jours. Pour éviter de reconnecter chaque semaine, ouvrez l'écran de consentement et cliquez sur **Publier l'application**. Pour un usage personnel, aucune validation de Google n'est nécessaire.

---

## 3. Instagram, Facebook et Meta Ads (par marque)

Avec ces accès, Jurgenita :
- lit les commentaires des 6 dernières publications Instagram et des 5 derniers posts Facebook, et les **messages privés** Instagram et Messenger ;
- lit les abonnés de la marque ;
- **publie** à l'heure prévue les contenus approuvés du calendrier ;
- lit les **performances des annonces Meta Ads** sur 7 jours ;
- répond à un commentaire ou à un message privé, toujours après votre confirmation.

**Prérequis** : un compte Instagram **professionnel** (Créateur ou Entreprise) **relié à une page Facebook**, sur lequel vous êtes administrateur. Le réglage se trouve dans Instagram, sous Paramètres → Type de compte.

1. Ouvrez **https://developers.facebook.com → Mes apps → Créer une app** (cas d'usage « Autre », type **Entreprise**).
2. Ouvrez **Outils → Explorateur de l'API Graph** et choisissez votre app.
   - Dans **Autorisations**, ajoutez :
     - lecture : `pages_show_list`, `pages_read_engagement`, `instagram_basic`, `business_management` ;
     - commentaires : `pages_manage_engagement`, `instagram_manage_comments` ;
     - messages privés : `pages_messaging`, `instagram_manage_messages` ;
     - publication : `pages_manage_posts`, `instagram_content_publish` ;
     - publicité : `ads_read`.
   - Cliquez sur **Generate Access Token** et acceptez.
3. Toujours dans l'explorateur, lancez la requête :
   ```
   me/accounts?fields=id,name,access_token,instagram_business_account
   ```
   Dans la réponse, sur la ligne de la page de la marque :
   - `id`, c'est l'**identifiant de la page Facebook** ;
   - `instagram_business_account.id`, c'est l'**identifiant du compte Instagram pro** ;
   - `access_token`, c'est le **jeton d'accès de la page**.
4. **Jeton durable** (sinon il expire en une heure) :
   1. Ouvrez **Outils → Débogueur de jeton d'accès**, collez le jeton utilisateur de l'étape 2 et cliquez sur **Prolonger le jeton d'accès**.
   2. Remettez ce jeton prolongé dans l'explorateur et relancez la requête `me/accounts` de l'étape 3.
   3. Le `access_token` de la page n'expire plus. C'est lui qu'il faut enregistrer.
5. **Compte publicitaire** (facultatif) : dans le Gestionnaire de publicités, l'identifiant s'affiche en haut à gauche (`act_123…`).
6. Dans Jurgenita, choisissez la marque en haut à droite, puis **Profil → Accès de la marque** : collez ces valeurs et enregistrez.

**À savoir**
- **Publier sur Instagram exige une image accessible en ligne** : renseignez son adresse (URL) dans le contenu du calendrier. Les vidéos (Reels) ne sont pas encore publiées automatiquement : Jurgenita vous prévient à l'heure prévue pour que vous publiiez à la main.
- **Les contenus de démonstration** (ceux livrés avec Jurgenita) ne sont jamais publiés pour de vrai, même sur un compte connecté. Seuls les contenus que vous créez peuvent partir.
- **Les messages privés** ne peuvent recevoir une réponse que dans les 24 heures qui suivent le message du client (règle de Meta).
- **Gérer les comptes de vos clients** fonctionne si vous êtes administrateur de leur page. Pour une agence avec beaucoup de clients, Meta demande de faire valider l'app (« App Review »).
- **Meta change souvent ses écrans** : si un libellé diffère, cherchez l'équivalent.

---

## 4. Telegram : le briefing sur votre téléphone

Chaque matin, à l'**heure de réveil** du Profil, Jurgenita vous envoie le briefing sur Telegram. Vous pouvez aussi **lui écrire** depuis Telegram (« briefing », ou n'importe quelle question).

1. Dans Telegram, cherchez **@BotFather** et envoyez `/newbot`.
   - Donnez un nom (Jurgenita) puis un identifiant qui finit par `bot` (ex. `jurgenita_jean_bot`).
   - Copiez le **jeton** reçu dans `.env` : `TELEGRAM_BOT_TOKEN=123456:ABC...`
2. Relancez Jurgenita, ouvrez votre bot dans Telegram et envoyez « bonjour ».
   Le bot vous répond avec votre identifiant de chat.
3. Ajoutez-le dans `.env` : `TELEGRAM_CHAT_ID=123456789`, puis relancez.
4. Testez avec **Profil → Connexions → Envoyer le briefing maintenant**.

### Qui peut donner des ordres à Jurgenita sur Telegram

Jurgenita n'obéit qu'aux personnes autorisées, et **uniquement dans un chat privé** avec le bot. Tout autre message (inconnu, autre chat, groupe, canal) est ignoré **sans réponse** ; le refus est simplement noté dans le journal (au plus une ligne par minute, sans nom ni contenu du message).

- **`TELEGRAM_USER_ID`** (facultatif) : la liste des identifiants Telegram autorisés, **numériques**, séparés par des virgules. Exemple fictif : `TELEGRAM_USER_ID=123456789,987654321`. Votre identifiant est le même que celui donné par le bot à l'étape 2 (chat privé).
- **Variable absente** : si `TELEGRAM_CHAT_ID` est un chat privé (nombre positif), seule la personne de ce chat est autorisée. C'est le cas le plus courant : rien à ajouter.
- **Configuration refusée** : si `TELEGRAM_USER_ID` contient autre chose que des identifiants numériques, ou si `TELEGRAM_CHAT_ID` désigne un **groupe** (nombre négatif), **aucune commande n'est acceptée** (avertissement au démarrage). Même avec `TELEGRAM_USER_ID`, une commande envoyée **dans un groupe** est toujours refusée : écrivez au bot en privé.
- **Notifications** : les messages envoyés par Jurgenita (briefing, publications, validations du client) continuent de partir vers `TELEGRAM_CHAT_ID`, **même si c'est un groupe**. Seules les commandes reçues sont filtrées.

**Important** : l'ordinateur doit être allumé et Jurgenita lancée pour que le briefing parte. Pour le recevoir même ordinateur éteint, il faudra l'héberger sur un petit serveur en ligne : c'est l'étape suivante.

---

## 5. Avis Google (par marque)

Jurgenita lit les avis Google de l'établissement de la marque et publie vos réponses, toujours après confirmation.

1. **Demandez l'accès à l'API Google Business Profile** : Google l'accorde sur demande, via le formulaire « GBP API access request » de la documentation Google Business Profile. Comptez quelques jours.
2. Une fois l'accès accordé, dans votre projet Google Cloud (le même que pour Gmail), activez **My Business Account Management API**, **My Business Business Information API** et **Google My Business API**.
3. Dans Jurgenita, **reconnectez votre compte Google** (Profil → Connexions) pour autoriser la gestion des avis.
4. Trouvez l'identifiant de l'établissement, de la forme `accounts/123/locations/456` : dans l'explorateur d'API de la documentation Google Business Profile, appelez `accounts.list` (pour le numéro de compte), puis `accounts.locations.list` (pour le numéro d'établissement).
5. Collez-le dans **Profil → Accès de la marque → Avis Google**.

---

## 6. TikTok (statistiques, par marque)

Jurgenita lit les abonnés et les vues des 10 dernières vidéos.

1. Créez une app sur **https://developers.tiktok.com** avec **Login Kit** et les autorisations `user.info.basic`, `user.info.stats` et `video.list`.
2. Obtenez un jeton d'accès pour le compte de la marque (connexion TikTok de l'app).
3. Collez-le dans **Profil → Accès de la marque → TikTok**.

**Limite actuelle** : un jeton TikTok expire au bout de 24 heures et Jurgenita ne sait pas encore le renouveler seule. Il faut donc le recoller chaque jour. Le renouvellement automatique fait partie des prochaines étapes.

---

## 7. LinkedIn (abonnés d'une page entreprise, par marque)

1. Créez une app sur **https://www.linkedin.com/developers** et demandez l'accès au produit **Community Management API** (validation par LinkedIn).
2. Générez un jeton d'accès avec l'autorisation `r_organization_social` pour un administrateur de la page.
3. L'identifiant de la page est le nombre dans l'adresse de l'administration de la page (`linkedin.com/company/123456/admin`).
4. Collez le jeton et l'identifiant dans **Profil → Accès de la marque → LinkedIn**. Un jeton LinkedIn dure 60 jours.

---

## 8. La validation par le client

Dans **Calendrier**, le bouton **Nouveau lien de validation pour le client** crée un lien secret propre à la marque et le copie. Le client y voit les contenus qui lui sont soumis et peut les **valider** ou **demander une modification**, avec un commentaire. Vous êtes prévenu sur Telegram.

**Important** : Jurgenita tourne sur votre ordinateur, donc ce lien ne fonctionne pour le client qu'une fois Jurgenita **hébergée en ligne, en HTTPS** (voir [la section 10](#10-connexion-administrateur-et-hébergement)). En attendant, vous pouvez l'ouvrir vous-même pour montrer l'écran au client. Le lien client ne demande pas de connexion : il ne donne accès qu'à l'espace de validation de sa marque.

### Le lien

- Il a la forme `https://votre-adresse/validation#v1.…`. La partie secrète est placée après `#` : le navigateur ne l'envoie jamais dans l'adresse demandée au serveur, et la page l'efface de la barre d'adresse et de l'historique dès l'ouverture. Elle reste seulement dans l'onglet ouvert, pour qu'un rechargement fonctionne.
- **Il n'est affiché qu'une fois**, au moment où vous le créez. Jurgenita n'en garde qu'une empreinte : impossible de le retrouver ensuite. Si vous l'avez perdu, créez-en un nouveau.
- **Un seul lien actif par marque.** Créer un nouveau lien désactive aussitôt le précédent (Jurgenita vous demande de confirmer).
- **Révocation** : le bouton **Révoquer le lien** le désactive immédiatement, par exemple à la fin d'une collaboration ou si le lien a circulé.
- **Expiration** : 30 jours par défaut. Pour changer cette durée, ajoutez dans `.env` `JURGENITA_VALIDATION_JOURS=` suivi d'un nombre entier de jours **entre 1 et 90**. Toute autre valeur empêche Jurgenita de démarrer. L'interface affiche la date d'expiration du lien actif.
- Un lien expiré, révoqué, remplacé ou appartenant à une marque supprimée affiche seulement « Lien invalide ou expiré ».

**Mise à jour depuis une version antérieure** : les anciens liens (forme `/validation/…`) ne fonctionnent plus et affichent « Lien invalide ou expiré ». Créez un nouveau lien pour chaque marque et envoyez-le à vos clients. L'ancien jeton reste dans le fichier d'accès de la marque jusqu'à son prochain enregistrement (nouveau lien, révocation ou changement d'accès), où il est effacé ; il n'est jamais accepté.

### Ce que voit le client

- Les contenus **en validation** (soumis au client).
- Les contenus sur lesquels **il** a décidé, tant que leur état reflète encore sa décision : ceux qu'il a validés (approuvés ou publiés sans changement depuis) et ceux pour lesquels il a demandé une modification.
- Jamais un contenu approuvé par l'agence seule, ni une demande de modification faite par l'agence.

Chaque nouvel envoi au client démarre une nouvelle décision. Comme avant, un contenu modifié après validation par le client repasse « en validation » et doit être validé de nouveau.

### Décisions du client

- **Demander une modification exige un commentaire** (2 000 caractères au plus), vérifié par la page et par Jurgenita.
- Si vous modifiez un contenu après une demande de modification **sans le renvoyer** au client, sa page l'indique (« L'agence a modifié ce contenu depuis votre demande… ») et lui laisse consulter la version concernée par sa demande. Rien ne lui laisse croire que sa demande est traitée : il ne peut décider qu'une fois le contenu renvoyé en validation.
- Quand vous renvoyez le contenu, le client voit le rappel de sa demande précédente. Les décisions précédentes du client sont conservées avec le contenu (les 20 dernières) : elles ne sont plus effacées au renvoi.
- Demandes enregistrées avant cette version : Jurgenita ne peut pas savoir si le contenu a été modifié depuis, et n'affiche donc aucune indication à leur sujet.

### Visuels

Seules les images en **https** (ou aucune image) peuvent être envoyées en validation : une image en `http` est refusée à l'envoi, et le client ne peut pas valider un contenu dont le visuel ne s'affiche pas (le bouton **Valider** reste grisé tant que l'image n'est pas chargée). Une image de moins de 16 × 16 pixels ne peut pas être validée non plus : ce seuil écarte les images vides, il ne dit rien de la qualité du visuel. Si le visuel met plus de 15 secondes à charger, le client en est informé ; s'il ne se charge pas, il peut le recharger ou demander une modification. Limite à connaître : la validation porte sur l'**adresse** de l'image, pas sur son contenu. Si le fichier est remplacé chez son hébergeur sans changer d'adresse, Jurgenita ne peut pas le détecter : utilisez une nouvelle adresse pour chaque nouvelle version d'un visuel.

### Protection contre les abus

Par adresse de visiteur : 60 requêtes par minute au plus ; après 10 liens invalides en 10 minutes, l'adresse est bloquée 10 minutes. Une réserve commune de 600 requêtes par minute protège l'ensemble de l'espace client. Ces compteurs sont remis à zéro au redémarrage de Jurgenita.

---

## 9. Protection du dossier des secrets

À chaque démarrage, Jurgenita vérifie que le dossier `data/secrets/` (accès des marques, jeton Google) n'est accessible qu'à vous. Le résultat s'affiche dans le terminal et dans **Profil → Connexions**, sur la ligne « Protection des secrets » :

| Indication | Signification |
| --- | --- |
| **Protégée** | Rien à faire. |
| **Corrigée** | Des droits trop larges ont été resserrés au démarrage. L'état d'origine est sauvegardé. |
| **À vérifier** | Situation incertaine : rien n'a été modifié. Suivez « Que faire ». |
| **Insuffisante** | D'autres comptes de l'ordinateur peuvent lire vos accès ou remplacer le dossier. Suivez « Que faire ». |
| **Accès refusé** | Jurgenita elle-même ne peut pas lire ses accès : les connexions des marques et Google sont indisponibles, et l'enregistrement des accès est refusé. |

**Ce que fait la correction automatique**

- **Windows** : elle coupe l'héritage du dossier `data\secrets` et n'y laisse que votre compte, SYSTEM et Administrateurs (contrôle total). Le contenu hérite de cette protection.
- **Linux et macOS** : elle retire les droits du groupe et des autres comptes (dossiers `700`, fichiers `600`). Un fichier en lecture seule le reste : `444` devient `400`.
- Elle ne fait que **resserrer**. Elle n'ajoute jamais un droit et ne modifie jamais les dossiers parents ni le fichier `.env` : celui-ci est seulement vérifié, et la commande conseillée s'affiche, à lancer vous-même.
- Elle s'arrête sans rien modifier dans ces cas :
  - un autre compte peut supprimer, renommer ou remplacer un dossier parent, ou en changer les droits. Sous Windows : droits DELETE, DELETE_CHILD, WRITE_DAC ou WRITE_OWNER. Sous Linux et macOS : dossier modifiable par d'autres comptes sans bit sticky, groupe partagé avec d'autres comptes, ou ACL ;
  - une règle de refus, un lien ou une jonction se trouve dans le dossier des secrets ;
  - l'analyse est incertaine : membres d'un groupe inconnus, annuaire réseau, autorisations illisibles.
- Un dossier partagé avec bit sticky (comme `/tmp`) n'est pas jugé vulnérable en soi : seuls les comptes qui ont réellement le droit de remplacer le dossier comptent.

**Le cas le plus courant sous Windows** : si le dossier `jurgenita` est placé directement sous `C:\` (par exemple `C:\jurgenita`), il hérite de « Utilisateurs authentifiés : Modification ». Tout autre compte de l'ordinateur pourrait alors remplacer `data`. Jurgenita affiche « Insuffisante » et ne corrige rien. Pour régler le problème, **clonez à nouveau le projet dans votre profil** (`C:\Users\<vous>\…`), puis recopiez-y `.env` et `data\`. Un simple déplacement sur le même disque conserve les anciennes autorisations.

**Vérifier sans rien modifier**

- Windows (PowerShell) : `$env:JURGENITA_SECRETS_PERMISSIONS="verifier"; npm.cmd start`
- Linux, macOS : `JURGENITA_SECRETS_PERMISSIONS=verifier npm start`

Toute valeur autre que `corriger` (par défaut) ou `verifier` est traitée comme `verifier`.

**Voir les droits vous-même**

- Windows : `icacls data\secrets /T`
- Linux : `ls -laR data/secrets`
- macOS : `ls -laeR data/secrets`

**Revenir en arrière**

Avant chaque correction, Jurgenita écrit une sauvegarde des droits d'origine dans `data/secret-permissions-backups/`. Ce dossier est hors de Git et réservé à votre compte. Il ne contient aucun secret, seulement des droits. Pour restaurer :

```
node scripts/restaurer-droits-secrets.mjs data/secret-permissions-backups/<fichier>.json
node scripts/restaurer-droits-secrets.mjs data/secret-permissions-backups/<fichier>.json --appliquer
```

- La première commande affiche un aperçu, sans rien modifier.
- La seconde restaure les droits (le contenu d'abord, le dossier principal en dernier) et les vérifie, droits effectifs compris.
- Le script lit d'abord le fichier de sauvegarde par un descripteur vérifié, sans suivre de lien, puis contrôle son contenu.
- Le script refuse par prudence (code 4) si un autre compte peut modifier le dossier des sauvegardes **ou l'un de ses dossiers parents, ou l'un des dossiers parents du dossier des secrets**.
- Il refuse aussi une sauvegarde altérée, sans rien modifier :
  - fichier de sauvegarde dont le propriétaire ou les autorisations ne sont plus ceux attendus (vous — ou root sous Linux et macOS — ; sous Windows vous, SYSTEM et Administrateurs uniquement) : code 4 ;
  - contenu incohérent (code 3) : chemin hors du dossier des secrets, droits invalides, bits setuid ou setgid, ou, sous Windows, autorisations à appliquer qui ne correspondent pas à l'état enregistré ;
  - un élément qui a changé de type ou est devenu un lien depuis la sauvegarde (code 4).
- Avant d'écrire, chaque élément est rouvert par un descripteur (Linux, macOS) ou une poignée qui ne suit pas les liens (Windows), et son type et son identité sont revérifiés : un objet remplacé entre la vérification et l'écriture est refusé, jamais modifié à travers le chemin.
- Sous Windows, les autorisations explicites et le propriétaire sont rétablis à l'identique. Les autorisations héritées sont recalculées par Windows à partir du dossier parent (même ensemble, ordre parfois différent). Un dossier qui doit repasser d'« héritage coupé » à « héritage actif » peut rester protégé (héritage coupé) : c'est **plus restrictif**, jamais plus permissif, et les **droits effectifs** restent identiques, vérifiés compte par compte. **Rétablir le propriétaire d'origine d'un élément qui appartient à un autre compte demande des droits d'administrateur** : sans eux, le propriétaire n'est pas rétabli et le script le signale explicitement (code de sortie 1), sans prétendre que la restauration est complète.
- Sous Windows, `icacls data\secrets /reset /T /C /Q` rétablit simplement les autorisations héritées du dossier parent.
- Les éléments créés **après** la sauvegarde ne figurent pas dedans : ils ne sont ni restaurés ni signalés par le script.

**Sauvegardes jamais écrasées** : chaque correction crée un nouveau fichier ; une sauvegarde existante n'est jamais remplacée. Si la sauvegarde ne peut pas être écrite, aucune permission du dossier des secrets n'est modifiée.

**Sauvegardes jamais adoptées** : si le dossier des sauvegardes existe déjà sans être réservé à votre compte et contient déjà des fichiers, leur intégrité ne peut pas être établie. Jurgenita interrompt alors la correction sans rien modifier ni s'approprier ces fichiers ; videz ou déplacez ce dossier (ou corrigez ses droits), puis relancez.

**Sous Windows, protection posée sur une poignée** : au moment d'appliquer une autorisation, Jurgenita ouvre chaque élément par une poignée qui ne suit ni les liens ni les jonctions, et vérifie son identité. Un élément remplacé entre l'inventaire et l'écriture (par un lien, une jonction ou un autre objet) est refusé : aucune autorisation n'est jamais appliquée à travers un chemin détourné. Si ce composant de sécurité ne peut pas être chargé, la correction est interrompue plutôt que faite de façon approximative.

**Emplacement des sauvegardes** : par défaut, à côté du dossier des secrets. Vous pouvez le changer avec `JURGENITA_SECRETS_BACKUP_DIR`, mais jamais à l'intérieur du dossier des secrets, ni l'inverse : la correction serait alors interrompue.

**Disques particuliers** : sur un disque réseau, FAT ou exFAT (clé USB, par exemple), les droits ne peuvent pas être garantis. Jurgenita le signale sans rien corriger. Sous WSL, un projet placé sur `/mnt/c` ne garde pas les droits Linux : placez-le dans le système de fichiers Linux (`~/…`).

**Ce qui a été vérifié sous Windows** : les tests Windows (vraies autorisations NTFS) ont été exécutés sur les machines Windows de l'intégration continue GitHub, avec un **compte administrateur, en session élevée**. Restent à vérifier : les **comptes standards** (avec le contrôle de compte d'utilisateur), les **comptes de domaine** et les **comptes Entra ID** (anciennement Azure AD). Sur ces comptes, la protection peut se comporter différemment, par exemple pour la prise de possession ou les groupes du jeton. En cas de doute, lancez d'abord Jurgenita en mode vérification.

---

## 10. Connexion administrateur et hébergement

Toute l'interface et toute l'API (données, publication, accès des marques, Google, Telegram, maintenance…) exigent une **session administrateur**. Restent accessibles sans connexion : la page de connexion, les fichiers de l'interface (sans aucune donnée), l'espace de validation du client (avec son lien secret) et un état minimal (`/api/status` indique seulement si Jurgenita est disponible).

### Première installation (explicite)

Jurgenita ne crée **jamais** d'administrateur au démarrage : elle ne peut pas distinguer une installation neuve d'une installation dont les fichiers ont disparu. La première installation se fait donc par une commande locale, une seule fois :

```
node scripts/admin.mjs initialiser
```

1. La commande crée un **secret administrateur** aléatoire et l'écrit dans `data/secrets/admin-premier-acces.txt`, un fichier lisible par votre seul compte. Elle affiche **seulement le chemin** de ce fichier, jamais le secret. Elle pose aussi le **marqueur d'installation** (voir plus bas).
2. Lancez Jurgenita (`npm start`) et ouvrez-la : la page de connexion s'affiche. Copiez le contenu du fichier dans le champ **Secret administrateur**.
3. Après la première connexion réussie, le fichier est **supprimé**. Gardez le secret dans un gestionnaire de mots de passe.

`initialiser` refuse et ne modifie rien dès qu'une installation existe ou a laissé une trace (`admin.json`, même abîmé, fichier du premier accès, marqueur d'installation, anciens marqueurs). Sur une installation déjà initialisée et cohérente, elle l'indique et s'arrête (code de sortie 3). Sans secret administrateur, `npm start` refuse de démarrer et indique la commande à lancer.

Jurgenita n'enregistre que l'**empreinte** du secret (scrypt, avec un sel aléatoire), dans `data/secrets/admin.json`. Le secret lui-même n'est jamais écrit ailleurs, ni affiché, ni journalisé. Si `admin.json` existe, Jurgenita ne le régénère et ne l'écrase jamais. S'il est abîmé, elle refuse de démarrer, le laisse tel quel et indique la commande à lancer.

**Si `admin.json` disparaît ou devient illisible** (fichier supprimé, dossier des secrets supprimé ou vidé, `data/` supprimé, contenu abîmé ou incohérent) :

- pendant que Jurgenita tourne : le fichier est relu à chaque requête administrateur. Dès la première requête qui constate le problème, **toutes** les sessions sont fermées, les pages et l'API administrateur sont refusées et aucune connexion n'est possible (réponse « Connexion momentanément impossible », le détail est dans le journal). Remettre ensuite le fichier ne rouvre pas les sessions fermées ;
- au redémarrage, et à chaque redémarrage suivant : Jurgenita **refuse de démarrer** et ne crée **aucun** nouveau secret ; `initialiser` refuse aussi ;
- la seule récupération est la commande locale `node scripts/admin.mjs nouveau-secret` (voir plus bas).

#### Marqueur d'installation (toujours hors de `data/`)

Le marqueur est un petit fichier JSON, **sans aucun secret**, qui contient l'identifiant de l'installation (le même que dans `admin.json`) et le chemin du dossier des secrets. Il est **toujours** placé hors de `data/`, même quand `data/` est inscriptible, pour survivre à la suppression de `admin.json`, du dossier des secrets ou de `data/` entier.

| Système | Emplacement par défaut |
|---|---|
| Linux | `$XDG_STATE_HOME/jurgenita/` si la variable est définie, sinon `~/.local/state/jurgenita/` |
| macOS | `~/Library/Application Support/Jurgenita/` |
| Windows | `%LOCALAPPDATA%\Jurgenita\` |

Le fichier s'appelle `installation-<empreinte du chemin des secrets>.json` : deux installations avec des dossiers de secrets différents ont chacune le leur. Le dossier est créé en 700 et le fichier en 600 (hors Windows, où les droits du profil utilisateur s'appliquent).

- **`JURGENITA_MARQUEUR_ADMIN`** (facultatif) : chemin complet du fichier marqueur, par exemple `/var/lib/jurgenita/installation.json`. Il doit rester indépendant de `data/` : un chemin dans `data/`, dans le dossier des secrets, dans le dossier d'exécution ou dans les sauvegardes de droits est **refusé** au démarrage.
- Sans emplacement possible (aucun dossier personnel et aucune variable) : démarrage refusé, avec la variable à définir.

Règles au démarrage :

| Situation | Résultat |
|---|---|
| `admin.json` et marqueur valides, même installation | démarrage |
| `admin.json` absent, marqueur (ou ancien marqueur) présent | refus : « a disparu… », récupération par `nouveau-secret` |
| `admin.json` absent, aucune trace | refus : première installation par `initialiser`, ou récupération par `nouveau-secret` |
| `admin.json` lié à une installation, marqueur absent | refus (marqueur supprimé ou historique incertain) |
| marqueur illisible (droits, chemin impossible) | refus |
| marqueur abîmé, vide, d'un autre format, remplacé par un dossier ou un lien, d'une autre installation ou d'un autre dossier des secrets | refus |

Dans aucun de ces cas un secret n'est créé automatiquement. `admin.json` n'est jamais modifié par un refus. `node scripts/admin.mjs nouveau-secret` répare (nouvel identifiant d'installation, nouveau marqueur, nouveau secret).

Pour repartir réellement de zéro, supprimez le dossier des secrets **et** le marqueur indiqué par `node scripts/admin.mjs etat`, puis lancez `initialiser`.

#### Migration d'une installation existante

- `admin.json` valide sans identifiant d'installation (installation antérieure) : au démarrage suivant, Jurgenita **établit d'abord** le marqueur externe (écriture exclusive), puis relie `admin.json` à l'installation (même empreinte : votre secret ne change pas). Si le marqueur ne peut pas être écrit, le démarrage est refusé et rien n'est modifié. Une migration interrompue reprend au démarrage suivant.
- Anciens marqueurs des versions de développement (`data/secrets/admin-installation.json`, `data/.secrets.admin-initialise`) sans `admin.json` : **aucune** migration automatique, refus ; récupération par `nouveau-secret`.
- Informations insuffisantes : initialisation locale explicite (`initialiser` ou `nouveau-secret`). L'absence de fichiers dans `data/` n'est jamais prise pour une première installation.

### Connexion et déconnexion

- La session est gardée dans un cookie `HttpOnly` et `SameSite=Strict`, que les autres sites ne peuvent ni lire ni utiliser. Chaque connexion crée une **nouvelle** session.
- Elle expire après **12 heures d'inactivité**, et au plus tard **7 jours** après la connexion. Un redémarrage de Jurgenita ferme toutes les sessions.
- Le bouton **Déconnexion**, en haut à droite, ferme la session immédiatement.
- **Limitation des essais**, sans jamais bloquer toute la connexion administrateur :
  - **par visiteur** (adresse réelle) : après **5 essais erronés**, chaque nouvel essai est retardé (1 seconde, puis le double à chaque erreur, jusqu'à 15 minutes). Ce retard est oublié 24 heures après le dernier essai, ou dès une connexion réussie ;
  - **calculs simultanés** : au plus 4 vérifications du secret en même temps (le calcul est volontairement coûteux), plus une place réservée aux appareils connus ;
  - **réserve commune** contre les attaques venues de nombreuses adresses : 30 vérifications d'avance, rechargées d'une par seconde. Les 10 dernières sont gardées pour les visiteurs qui n'ont encore fait aucune erreur. Quand elle est vide, l'attente annoncée (`Retry-After`) est de quelques secondes seulement ;
  - **appareils connus** : une adresse qui s'est connectée avec succès dans les 30 derniers jours (100 au plus, oubliées au redémarrage) ne consomme pas la réserve commune ; elle reste soumise à son propre retard si elle se trompe.
  - Il n'existe plus de plafond global qui bloquerait tout le monde pendant 15 minutes. Le journal note au plus 10 échecs par minute (les autres sont comptés), sans jamais la saisie.

### Nouveau secret (oubli ou rotation)

Sur la machine qui héberge Jurgenita, depuis le dossier `jurgenita` :

```
node scripts/admin.mjs nouveau-secret
```

La commande crée un nouveau secret et un nouvel identifiant d'installation, réécrit **d'abord** le marqueur d'installation, puis remplace l'empreinte et **ferme toutes les sessions ouvertes**, même si Jurgenita tourne. Elle sert aussi à récupérer après la disparition de `admin.json`, du dossier des secrets ou de `data/`, et à réparer un marqueur abîmé. Un marqueur illisible (droits) n'est jamais écrasé : la commande refuse et ne remplace rien. Le nouveau secret est remis dans `data/secrets/admin-premier-acces.txt`, comme au premier accès. Seule une personne qui a accès au disque peut le faire : il n'existe aucune récupération par email ou par le réseau. `node scripts/admin.mjs etat` indique si un premier accès est en attente et où se trouve le marqueur, sans afficher de secret.

### Hébergement : HTTPS obligatoire, par un point d'écoute réservé au reverse proxy

Jurgenita ne parle **jamais directement** au réseau. Elle a deux points d'écoute **séparés**. C'est le port sur lequel arrive une connexion qui décide de sa nature, jamais un en-tête :

| Point d'écoute | Adresse | Accepte | Refuse |
|---|---|---|---|
| **local** (toujours) | `HOST:PORT`, par défaut `127.0.0.1:3000` ; `HOST` doit rester une adresse de bouclage | connexions de cette machine, noms locaux (`127.0.0.1`, `localhost`, `[::1]`) | toute autre connexion (coupée avant lecture) ; tout nom public ; toute requête portant un en-tête de proxy (`X-Forwarded-*`, `Forwarded`, `Via`, `X-Real-IP`) |
| **reverse proxy** (seulement si l'adresse publique est déclarée) | `JURGENITA_PROXY_HOST:JURGENITA_PROXY_PORT`, par défaut `127.0.0.1` | connexions venues d'une adresse IP de `JURGENITA_PROXY_DE_CONFIANCE`, avec le nom public et **une seule** valeur `X-Forwarded-Proto: https` | toute autre connexion (coupée avant lecture) ; tout nom local (`Host: 127.0.0.1`, `localhost`…) ; `X-Forwarded-Proto` absent, vide, `http`, multiple (`https, http`, `http, https`, plusieurs lignes) ou autre |

Conséquences :

- Un reverse proxy branché sur le port du proxy n'est **jamais** pris pour un accès local, même s'il transmet `Host: 127.0.0.1` (réglage par défaut de nginx) : la requête est refusée.
- Un reverse proxy branché par erreur sur le port **local** voit ses requêtes refusées dès qu'il ajoute `X-Forwarded-For` ou `X-Forwarded-Proto`, comme le demande la configuration ci-dessous.
- Sur le point d'écoute du proxy, le cookie de session est `Secure` avec le préfixe `__Host-`, et le visiteur réel est lu dans `X-Forwarded-For`, en partant de la droite et en sautant les proxys déclarés. Sur le point d'écoute local, aucun de ces en-têtes n'est accepté.
- Aucun port public supplémentaire : le point d'écoute local reste sur `127.0.0.1`. Seul le point d'écoute du proxy peut être ouvert à une interface réseau, et uniquement si le reverse proxy est sur une autre machine.

Déclarer une adresse `https://` ne prouve pas que les connexions passent par un proxy HTTPS. C'est le **point d'écoute dédié** et l'**adresse source** de la connexion (vérifiée par le système, impossible à falsifier par un en-tête) qui le prouvent ; c'est ensuite le proxy déclaré qui atteste du HTTPS.

#### Configuration de production

`.env`, reverse proxy sur la même machine :

```
JURGENITA_URL_PUBLIQUE=https://jurgenita.mon-agence.fr
JURGENITA_PROXY_DE_CONFIANCE=127.0.0.1
JURGENITA_PROXY_PORT=3443
# JURGENITA_PROXY_HOST=127.0.0.1   (par défaut)
# HOST=127.0.0.1                   (ne pas changer)
```

Reverse proxy sur une autre machine (par exemple `10.0.0.5`), Jurgenita écoutant pour lui sur son interface `10.0.0.20` :

```
JURGENITA_PROXY_DE_CONFIANCE=10.0.0.5
JURGENITA_PROXY_HOST=10.0.0.20
```

Fermez aussi ce port à toute autre machine dans le pare-feu : c'est une protection supplémentaire, car Jurgenita coupe déjà toute autre connexion.

**nginx** :

```nginx
server {
    listen 443 ssl;
    server_name jurgenita.mon-agence.fr;
    # ssl_certificate … ; ssl_certificate_key … ;
    location / {
        proxy_pass http://127.0.0.1:3443;          # JURGENITA_PROXY_PORT, jamais PORT
        proxy_set_header Host $host;               # obligatoire : nginx enverrait sinon 127.0.0.1:3443 (refusé)
        proxy_set_header X-Forwarded-For $remote_addr;
        proxy_set_header X-Forwarded-Proto https;  # remplace toute valeur venue du visiteur
    }
}
server {
    listen 80;
    server_name jurgenita.mon-agence.fr;
    return 301 https://$host$request_uri;          # jamais de proxy_pass en HTTP
}
```

**Caddy** (HTTPS et redirection automatiques) :

```
jurgenita.mon-agence.fr {
    reverse_proxy 127.0.0.1:3443
}
```

Caddy transmet le nom d'origine et remplace `X-Forwarded-For` et `X-Forwarded-Proto` venus du visiteur (sans `trusted_proxies`). Ne servez pas Jurgenita sous une adresse `http://` dans Caddy : `X-Forwarded-Proto` vaudrait alors `http`, et les requêtes seraient refusées.

#### Démarrage refusé

Jurgenita refuse de démarrer si :

- `HOST` n'est pas une adresse de bouclage (`0.0.0.0`, adresse du réseau…), même avec le proxy configuré ;
- `JURGENITA_URL_PUBLIQUE` n'est pas une adresse `https://` de site seule (sans chemin ni identifiant), ou désigne un nom local ;
- `JURGENITA_URL_PUBLIQUE` est déclarée sans `JURGENITA_PROXY_DE_CONFIANCE` ou sans `JURGENITA_PROXY_PORT` ;
- `JURGENITA_PROXY_DE_CONFIANCE` contient autre chose que des adresses IP exactes : pas de plage (`10.0.0.0/8`), ni `0.0.0.0` ou `::`, qui ne veulent pas dire « toutes » ;
- `JURGENITA_PROXY_PORT` est égal à `PORT`, ou n'est pas un numéro de port ;
- `JURGENITA_PROXY_HOST` n'est pas une adresse IP, ou n'écoute que cette machine alors que le proxy déclaré est ailleurs ;
- `JURGENITA_PROXY_DE_CONFIANCE`, `JURGENITA_PROXY_PORT` ou `JURGENITA_PROXY_HOST` sont définies sans `JURGENITA_URL_PUBLIQUE` ;
- le port du proxy est déjà occupé (pas de repli sur un autre port).

Il n'existe pas d'exception « HTTP sans chiffrement ».

**Changements par rapport aux versions précédentes** :

- `HOST=0.0.0.0` n'est plus accepté : l'accès réseau passe par `JURGENITA_PROXY_PORT` et `JURGENITA_PROXY_HOST` ;
- le reverse proxy doit viser `JURGENITA_PROXY_PORT`, pas `PORT` ;
- un nom ajouté à `JURGENITA_ALLOWED_HOSTS` qui n'est pas local n'est servi que par le point d'écoute du proxy, en HTTPS.

**Limite à connaître** : si le proxy déclaré est `127.0.0.1`, un autre programme de cette machine peut se connecter au port du proxy en se faisant passer pour lui. Réservez la machine à des comptes et programmes de confiance, ou placez le proxy sur une adresse dédiée.
