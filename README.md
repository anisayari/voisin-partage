# Voisin

Voisin permet d’échanger des fichiers entre un PC et les navigateurs des appareils connectés au même réseau local. Le PC héberge l’espace partagé. Photos, vidéos, archives et fichiers sans extension sont transférés tels quels. L’application utilise son propre protocole HTTP et s’ouvre dans le navigateur mobile.

## Démarrer sur Windows

1. Installer Node.js 22 ou plus récent sur le PC.
2. Double-cliquer sur **Ouvrir Voisin.cmd**. Le premier lancement installe les dépendances avec npm et nécessite Internet. Les transferts suivants fonctionnent hors ligne.
3. Dans la page du PC, scanner le QR code avec l’appareil photo du téléphone. On peut aussi ouvrir l’adresse indiquée dans le navigateur du téléphone et saisir les huit chiffres.
4. Choisir un ou plusieurs fichiers sur l’un des appareils. Sur l’autre, sélectionner **Télécharger** dans la liste des fichiers partagés.

Garder le PC allumé pendant les transferts. Pour arrêter le serveur, choisir **Arrêter le partage** sur la page du PC. Pour relancer ou rouvrir l’interface, double-cliquer sur **Ouvrir Voisin.cmd**.

## Stockage et accès

Les fichiers restent dans le dossier utilisateur du PC, sous Downloads/Voisin. Chaque dépôt possède un sous-dossier distinct, avec le fichier dans **contenu** et ses informations dans **info.json**. Deux dépôts de même nom coexistent. Pour retirer un partage, arrêter le serveur, supprimer le sous-dossier correspondant et relancer Voisin. Un dépôt interrompu par un arrêt brutal peut laisser un dossier temporaire commençant par **.part-**, effaçable lorsque le serveur est arrêté.

Chaque appareil associé peut télécharger tous les fichiers de cet espace et y déposer des fichiers. Le code change à chaque démarrage. Une association expire après 24 heures ou au redémarrage du serveur. Le code et le QR se consultent depuis la page du PC sur l’adresse de boucle locale. Le trafic HTTP circule en clair sur le réseau. Utiliser un réseau de confiance.

## Configuration et vérification

Depuis le dossier du projet, exécuter **npm ci**, puis **npm start**. L’adresse du PC est affichée dans le terminal. **npm test** lance les tests de transfert dans un dossier temporaire.

| Variable | Rôle |
| --- | --- |
| VOISIN_IP | Adresse IPv4 privée de la carte réseau à utiliser si le PC en possède plusieurs |
| VOISIN_PORT | Port TCP, par défaut 47831 |
| VOISIN_DIR | Chemin du dossier de stockage dédié |

Si le téléphone ne peut pas ouvrir l’adresse, vérifier que les deux appareils partagent le même réseau, que le Wi-Fi autorise les communications entre appareils et que le pare-feu autorise Voisin sur le port TCP choisi depuis le sous-réseau local.
