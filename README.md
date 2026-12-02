# Voisin

Voisin échange des fichiers de tout type sur ton réseau local. Un ordinateur héberge l’espace. Les autres appareils le rejoignent avec leur navigateur.

## Windows

Installer Node.js 22 ou plus récent puis double-cliquer sur **Ouvrir Voisin.cmd**. Le premier lancement installe les dépendances, construit l’application de bureau et ajoute **Voisin** au menu Démarrer. Les lancements suivants fonctionnent hors ligne.

Cliquer sur l’icône violette à deux flèches près de l’horloge (elle peut se trouver dans les icônes masquées). Le menu permet d’ouvrir l’interface web, d’afficher le QR code, d’activer ou désactiver le serveur et de choisir le lancement à l’ouverture de session. Cette dernière option est désactivée par défaut.

## macOS 13 et versions ultérieures

Décompresser **Voisin-macOS.zip**, placer **Voisin.app** dans **Applications** et l’ouvrir. Le paquet contient le serveur et son runtime pour Mac Intel et Apple Silicon. Le menu à deux flèches en haut de l’écran permet d’ouvrir l’interface ou le QR code et de gérer le serveur et le démarrage. Sur ton réseau domestique, choisir **Autoriser ce réseau domestique…** pour ouvrir les transferts. **Oublier le réseau autorisé** révoque cette autorisation. La distribution utilise une signature locale ad hoc et ne bénéficie pas de la notarisation Apple.

Pour reconstruire le paquet sur un Mac avec Node.js et les outils de développement Apple, lancer `npm ci` et `bash macos/build.sh`.

## Échanger des fichiers

1. Sur l’hôte, ouvrir **Afficher le QR code**. Depuis le téléphone, scanner le code sur le même réseau, ou ouvrir l’adresse et saisir les huit chiffres. Un autre ordinateur peut rejoindre cet espace de la même façon.
2. Choisir **Choisir des fichiers** ou déposer plusieurs fichiers. Ils forment un échange.
3. Sur l’autre appareil, cliquer sur **Ouvrir l’échange**. **Répondre avec des fichiers** ajoute des fichiers dans ce même échange. Laisser la page ouverte pour voir les réceptions en direct.
4. **Tout télécharger** dans un échange crée son ZIP. Le même bouton sur la page principale crée un ZIP de tous les échanges. Les noms identiques reçoivent un suffixe dans l’archive. Chaque fichier peut aussi être téléchargé séparément.
5. Les barres indiquent les octets envoyés, reçus par le serveur ou transmis au navigateur. Le navigateur termine l’enregistrement sur l’appareil.

## Réseau et accès

Sur Windows, Voisin surveille le profil de la carte utilisée et ouvre le partage uniquement sur une IPv4 privée dont le profil Windows est **Privé**. Sur un profil public, de domaine ou inconnu, seule la boucle locale reste disponible. Sur macOS, Voisin mémorise uniquement le réseau domestique que tu autorises, identifié par l’interface, l’adresse locale et le routeur (IP et adresse matérielle). Un changement d’adresse peut nécessiter une nouvelle autorisation. Cette reconnaissance dépend des informations fournies par le réseau.

Le serveur vérifie périodiquement l’état réseau. Quand il détecte la perte d’autorisation, il ferme le port LAN, interrompt les transferts réseau, invalide les associations distantes et renouvelle le code. Une sonde silencieuse perd son autorisation au bout de 6,5 secondes. Voisin laisse les règles du pare-feu et les profils du système sous ton contrôle. En cas de changement de carte, désactiver puis réactiver Voisin pour sélectionner la nouvelle interface.

Les fichiers circulent en HTTP sur le réseau autorisé. Chaque appareil associé peut voir et télécharger **tous** les échanges. Une association expire après 24 heures ou au redémarrage du serveur. L’adresse de gestion et le QR code sont réservés à l’hôte. L’accès LAN est limité au sous-réseau IPv4 de l’interface sélectionnée.

## Stockage et développement

Les fichiers restent dans **Downloads/Voisin** sur l’hôte. Chaque dépôt possède un sous-dossier distinct contenant le fichier dans **contenu** et ses informations dans **info.json**. Pour retirer un partage, arrêter le serveur, supprimer son sous-dossier et relancer Voisin. Les dossiers temporaires **.part-** d’un arrêt brutal peuvent être effacés lorsque le serveur est arrêté.

Depuis le dossier du projet, **npm ci** installe les dépendances, **npm start** lance le serveur au premier plan et **npm test** vérifie les transferts en boucle locale. Sur macOS, les tests utilisent aussi l’alias de boucle locale 127.0.0.2 (la CI configure cet alias). Les menus natifs utilisent le port TCP 47831. Le serveur en ligne de commande accepte les variables suivantes.

| Variable | Rôle |
| --- | --- |
| VOISIN_IP | Adresse IPv4 privée de la carte à utiliser |
| VOISIN_PORT | Port TCP du serveur |
| VOISIN_DIR | Dossier de stockage dédié |
