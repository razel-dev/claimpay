# Premier paiement avec ClaimPay

## Utiliser le déploiement Sepolia

Depuis `frontend/`, lancer `npm ci` puis `npm run start:sepolia`. Ouvrir
l’URL imprimée par Angular et vérifier le bandeau **Démonstration Sepolia**.
Le serveur tourne sur le poste, mais les lectures et transactions passent
par le portefeuille sur Ethereum Sepolia (11155111). Anvil n’est pas requis.

| Contrat | Adresse sur Sepolia |
|---|---|
| ClaimPay | `0x7224482e7c3A29b48BcE7e57aDEA2FF5fdeBF4C0` |
| MockUSDC | `0xC60eb629Bd7796388acb32dEE34B746095A900a3` |

Utiliser deux comptes de test distincts, jamais les clés publiques de
développement Anvil. Le client a besoin de mUSDC de démonstration ; les
deux comptes ont besoin de SepoliaETH pour leurs propres transactions.
La connexion lit le code des contrats, le jeton déclaré et ses décimales ;
elle ne crée pas d’accord et ne signe pas de paiement.

`npm run build:sepolia` prépare les fichiers statiques dans
`dist/claimpay-sepolia/browser/`, sans les publier. Les adresses Sepolia
sont fixées à la compilation ; le fichier de déploiement local n’est pas distribué.

## Utiliser Anvil

Cette démonstration Angular utilise de vrais contrats **sur une blockchain locale de test** : MockUSDC (mUSDC, six décimales) et ClaimPay. Aucun jeton n’a de valeur. Le premier parcours crée un accord à un jalon sans tiers. Les règlements de litiges sont dans le contrat, pas encore dans l’interface de cette étape.

## Lancer sur son poste

Prérequis : Git, Bash, Foundry (`anvil`, `forge`, `cast`), `jq` et Node 24.15+ de la branche 24. Les commandes supposent une copie de la révision contenant cette interface. Depuis la racine :

```bash
git submodule update --init --recursive
cd frontend
npm ci
```

1. **Terminal 1** : démarrer la chaîne locale ci-dessous et la laisser ouverte. Ne pas exposer Anvil sur le réseau : ses comptes par défaut sont publics et ne doivent jamais servir sur un réseau réel.

   ```bash
   anvil --host 127.0.0.1 --port 8545 --chain-id 31337
   ```

2. **Terminal 2**, depuis la racine : déployer un nouveau MockUSDC et un nouveau ClaimPay puis démarrer Angular.

   ```bash
   bash scripts/local-deploy.sh
   cd frontend
   npm start
   ```

3. Ouvrir **http://127.0.0.1:4200**. Dans un **profil de navigateur et un portefeuille réservés aux tests**, sélectionner le réseau local (RPC `http://127.0.0.1:8545`, chaîne `31337`, symbole ETH). Utiliser les comptes de démonstration Anvil n° 0 et n° 1 avec ce portefeuille. Les éventuels secrets de test restent sur ton poste ; l’application ne demande ni clé ni phrase de récupération. Ne pas utiliser un portefeuille détenant des actifs réels.

Le script affiche les adresses du client, du prestataire et des contrats ; il crédite le client de 1 000 mUSDC. Il écrit uniquement la configuration publique dans `frontend/public/claimpay.local.json` (ignorée par Git). Un redémarrage d’Anvil réinitialise la chaîne : relancer le déploiement et reconnecter le portefeuille. Un nouveau déploiement crée de nouveaux contrats, il ne recharge pas un accord existant.

## Scénario à deux rôles

Si le portefeuille utilise un autre réseau, **Connecter le portefeuille** demande de passer à Anvil local. Accepter le changement de réseau, puis autoriser le compte de démonstration. La connexion n’envoie aucune transaction. Si le réseau est inconnu, l’ajouter avec les paramètres ci-dessus avant de réessayer. Un refus interrompt la connexion.

| Étape dans l’interface | Client | Contrat | Prestataire |
|---|---:|---:|---:|
| État initial | 1 000 | 0 | 0 |
| Client, compte n° 0 : connecter, saisir l’adresse du compte n° 1, « Maquette », montant 100, puis **Autoriser le montant** | 1 000 | 0 | 0 |
| Client : **Créer et financer l’accord**, confirmer la seconde transaction et noter l’identifiant | 900 | 100 | 0 |
| Prestataire, compte n° 1 : connecter, charger cet identifiant et **Soumettre le jalon** | 900 | 100 | 0 |
| Client, compte n° 0 : reconnecter, charger à nouveau l’accord et **Approuver et payer le prestataire** | 900 | 0 | 100 |

Les soldes sont en mUSDC. Changer de compte ou de chaîne invalide la session ; cliquer à nouveau sur **Connecter le portefeuille**. Après une action dans un autre navigateur, recharger la fiche avec **Charger**. L’état final attendu est **Payé** pour le jalon, **Terminé** pour l’accord. Aucune transaction n’est signée automatiquement par l’application.

## Vérifications automatisées

La CI crée une instance Anvil éphémère, déploie les deux contrats, compile le front et pilote ses boutons dans Chromium. Le test injecte un portefeuille de test EIP-1193 pour deux comptes locaux et vérifie les soldes **sur la chaîne**, indépendamment des textes à l’écran. Il ne vérifie pas l’interface d’une extension spécifique. Pour rejouer sur une instance locale jetable déjà déployée (la commande réalise un **nouvel** accord de 100 mUSDC) :

```bash
cd frontend
npm run lint
npm run build
npx --no-install playwright-core install chromium
npm run e2e:local
```

Un Chrome déjà installé peut être utilisé via `CHROME_BIN`. Le profil local
accepte uniquement Anvil (31337). Pour tester le profil Sepolia sans fonds ni
RPC public : `npm run build:sepolia && node e2e/sepolia.mjs`.
