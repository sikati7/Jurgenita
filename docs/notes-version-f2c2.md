# Notes de version — F2c-2 : publication programmée

## Ce qui change

1. **L'heure de publication suit le fuseau de la marque.**
   - Un contenu approuvé part quand sa date et son heure sont atteintes dans le fuseau de sa marque (Profil → fuseau). Si le profil n'a pas de fuseau valide, c'est Africa/Douala.
   - Avant F2c-2, c'était l'heure du serveur. Sur un serveur réglé sur un autre fuseau que la marque, un contenu pouvait donc partir une heure (ou plus) trop tôt ou trop tard.
2. **Plus d'heure de remplacement.**
   - Avant, un contenu approuvé sans heure partait à 09:00. Désormais, un contenu sans date ou sans heure valides n'est jamais publié.
   - Il est signalé une fois, sur Telegram et dans la console du serveur, et son statut n'est pas modifié. Corrigez sa date et son heure dans le calendrier.
   - L'heure proposée à la création reste 18:00.
3. **Changements d'heure.**
   - Une heure qui n'existe pas ce jour-là (passage à l'heure d'été) est ajustée à la première minute valide qui suit. Le message le précise : « L'heure programmée de 02:30 n'existe pas ce jour-là. L'horaire a été ajusté à 03:00. »
   - Une heure qui existe deux fois (retour à l'heure d'hiver) est publiée à sa première occurrence.
4. **Nouveaux refus.** Les demandes suivantes sont refusées si la date ou l'heure est absente ou invalide, et rien n'est enregistré :
   - approuver un contenu ;
   - l'envoyer en validation au client ;
   - modifier la date ou l'heure d'un contenu approuvé ou en validation ;
   - le modifier d'une façon qui retire son approbation.

   Le client ne peut pas approuver un contenu sans date et heure valides. Il peut toujours demander une modification.
5. **Profil illisible.** Si le profil d'une marque est illisible ou corrompu, aucune publication programmée n'a lieu pour cette marque, sans aucun repli sur un fuseau par défaut. Le problème est signalé une fois. Les publications reprennent dès que le profil est réparé.

## Avant de redémarrer avec cette version

Les contenus déjà approuvés gardent leur statut : rien n'est modifié automatiquement. Leur heure réelle de publication peut changer.

1. Après la mise à jour du code, et **avant de redémarrer** Jurgenita, lancez avec le **même fuseau (TZ) que le serveur** :

   ```
   TZ=Europe/Paris node scripts/liste-programmation.mjs
   ```

   Remplacez `Europe/Paris` par le fuseau réel du serveur. L'ancien calcul dépend de ce fuseau : avec un autre TZ, la colonne « avant » serait fausse.

2. Le script liste les contenus approuvés, hors démonstration, dans trois catégories :
   - `INSTANT_CHANGE` : l'instant de publication change (ancienne heure, nouvelle heure dans le fuseau de la marque, et leur équivalent UTC) ;
   - `DEVIENT_NON_PUBLIABLE` : publiable avant (par exemple heure vide, autrefois 09:00), jamais publié désormais ;
   - `DATE_HEURE_ABSENTE_OU_INVALIDE` : date ou heure absente ou invalide.

   Le script n'écrit rien, ne modifie aucun statut, ne lit aucun secret et ne fait aucun appel réseau. Il se termine avec le code 0 si rien n'est concerné, 1 sinon.

3. Corrigez au besoin les contenus listés, puis redémarrez. La même liste s'affiche au démarrage, **avant** l'ouverture du serveur et avant le premier passage du programmateur.

## Limites connues

- **Heure déjà passée** : un contenu approuvé dont l'heure est déjà passée part au prochain passage du programmateur, comme avant.
- **Signalements répétés au redémarrage** : le « déjà signalé » est gardé en mémoire. Après un redémarrage, un problème toujours présent est signalé une fois de plus. Un envoi Telegram qui échoue est réessayé au passage suivant.
- **Affichage dans l'interface** : les problèmes ne sont pas encore affichés sur les cartes du calendrier. Ce sera fait dans un lot ultérieur (F2c-5).
- **Contrôle de sûreté des fuseaux** : si les données de fuseau montrent plusieurs changements d'heure à moins de 16 h de l'heure programmée, le contenu n'est pas publié et il est signalé (« heure incalculable de façon sûre »). Aucun fuseau réel connu n'est concerné. L'absence de tels cas (hypothèse H de F2c-1, au moins 48 h entre deux changements) n'est démontrée que sur une machine où la base de fuseaux du système est celle de Node (F2c-1, test T22).
