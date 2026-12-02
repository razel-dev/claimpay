# ClaimPay

ClaimPay part d’une question simple : comment un prestataire peut-il commencer une mission en sachant que l’argent est disponible, sans que le client ait à payer un travail qu’il n’a pas encore accepté ?

## La philosophie de ClaimPay

**Financer une mission et accepter une livraison sont deux décisions distinctes.** Prenons une maquette : le client réserve le montant convenu avant le début du travail. Le prestataire peut vérifier que le jalon est financé, puis soumettre sa livraison. La soumission seule ne déclenche pas le paiement : c’est la validation du client qui libère les fonds dans le parcours normal.

La blockchain ne sait pas si la maquette répond au besoin. Ce jugement appartient aux personnes. Le rôle de ClaimPay est plus précis : rendre visible l’engagement financier, conserver la trace des décisions et appliquer la règle de paiement convenue.

À terme, l’ambition est de rendre ce mécanisme aussi simple à utiliser pour une mission en plusieurs étapes que pour une seule livraison : chacun doit pouvoir comprendre ce qui est financé, ce qui reste à valider et ce qui se passe en cas de désaccord. Le contrat prend déjà en charge plusieurs jalons et le règlement des litiges ; la première interface se concentre sur un seul jalon, sans tiers, de sa création à son paiement.

## Voir la démonstration

[Ouvrir ClaimPay sur Sepolia](https://effortless-twilight-ab9353.netlify.app). L’accueil est public. La démonstration utilise des mUSDC de test sans valeur réelle.

1. Connecter un portefeuille de test sur **Sepolia** (identifiant réseau : `11155111`).
2. Dans **Suivre un accord**, saisir **1** et cliquer sur **Charger**.
3. Vérifier le résultat : accord **Terminé**, jalon **Livraison de la maquette** marqué **Payé**, montant **100 mUSDC**.

Cette consultation ne crée pas d’accord et ne demande aucune transaction. Sans portefeuille, on peut aussi consulter directement la [transaction de paiement sur Sepolia Etherscan](https://sepolia.etherscan.io/tx/0x36646802b33f646a287fa312b386b5e241337c5b176bb51db06f7a832b0a2096).

## Comprendre le parcours d’un paiement

Le client [autorise le montant](docs/SMART_CONTRACT.md#autoriser), puis [finance l’accord](docs/SMART_CONTRACT.md#creer). Le prestataire [soumet la livraison](docs/SMART_CONTRACT.md#soumettre) sans être payé à cette étape. Si le client accepte, il [valide et paie](docs/SMART_CONTRACT.md#payer) depuis l’interface V1.

Si le client refuse la livraison, le contrat permet de [contester le jalon](docs/SMART_CONTRACT.md#contester). Ce parcours existe dans le contrat ; son intégration à l’interface est envisagée pour la V2. Chaque fiche du guide indique qui agit, ce qui arrive aux fonds et quelle méthode utiliser ensuite.

## Comment fonctionne le contrat ?

**Les fonds sont déposés dans ClaimPay dès la création de l’accord.** Le client autorise d’abord ClaimPay à dépenser le jeton de paiement (`approve` sur le contrat du jeton). Puis `createAgreement` prélève le total des jalons. Autoriser ne déplace pas de fonds ; créer l’accord les place sous séquestre.

Le prestataire soumet un jalon. Le client peut alors l’approuver pour payer le prestataire, ou le contester. En cas de contestation :

* **Avec tiers désigné** : seul ce tiers peut choisir entre paiement intégral du jalon au prestataire et remboursement intégral au client.
* **Sans tiers** : une partie propose l’une de ces issues, l’autre doit l’accepter. Sans accord, il n’y a ni transfert ni déblocage automatique.

L’accord devient `Completed` lorsque tous les jalons sont payés ou remboursés. Pour les paramètres, les erreurs, les événements et des exemples concrets, voir le [guide français du contrat](docs/SMART_CONTRACT.md).

## Technologies

### Smart contracts

* Solidity
* Foundry
* OpenZeppelin
* MockUSDC

### Frontend

Le [guide du frontend Angular et TypeScript](frontend/README.md) décrit les deux configurations : Anvil pour une démonstration locale et Sepolia pour interagir avec les contrats du réseau de test public.

### ABI de ClaimPay pour le front

L’[ABI versionnée](frontend/src/contracts/abi/ClaimPay.json) décrit les appels, événements et erreurs que le front peut encoder ou décoder. Elle provient de la clé `abi` de l’artefact compilé `contracts/out/ClaimPay.sol/ClaimPay.json`. Elle ne contient ni bytecode, ni adresse de déploiement, ni identifiant de réseau. L’adresse du contrat et le réseau devront être configurés séparément.

Depuis la racine du dépôt, avec Foundry, les sous-modules Solidity initialisés, Bash et `jq` :

```bash
bash scripts/claimpay-abi.sh --check  # recompile et compare sans modifier le fichier du front
bash scripts/claimpay-abi.sh --write  # régénère le JSON après une modification volontaire
```

Ne pas éditer ce JSON à la main. Si l’interface change, relire le diff du JSON, adapter les appels concernés et soumettre le tout dans la même PR. La CI exécute `--check` et refuse un fichier absent ou différent. Elle ne garantit pas que le comportement métier ou l’ordre des valeurs d’un enum n’a pas changé : ces points relèvent des tests Solidity.

Le front Angular importe ce JSON comme donnée statique. Deux points propres à ClaimPay :

* `approve` pour autoriser le dépôt appartient au **contrat du jeton ERC-20** ; `approveMilestone` pour payer un jalon appartient à **ClaimPay**. Le front appellera deux adresses distinctes.
* Pour une proposition amiable, lire `exists` dans `getSettlementProposal` : `PayProvider` vaut `0` et reste une issue valide. Transmettre l’issue affichée à `acceptSettlement`, sans la remplacer par une valeur par défaut.

## Structure du projet

* `contracts/` : smart contracts, tests et scripts de déploiement
* `frontend/` : code de l’interface utilisateur
* `docs/` : documentation fonctionnelle et technique
* `deployments/` : informations relatives aux déploiements

## État du projet

Le parcours client–prestataire a été testé de bout en bout sur Sepolia : autorisation de 100 mUSDC, dépôt à la création de l’accord, soumission du jalon puis paiement. L’interface hébergée sur Netlify permet de relire cet accord terminé.

## Avertissement

ClaimPay est un projet expérimental. Il n’est pas destiné à gérer des fonds réels dans sa version actuelle.
