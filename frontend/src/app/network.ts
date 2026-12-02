// Profil par défaut : le déploiement Anvil fournit les adresses au démarrage.
export const NETWORK = {
  chainId: 31337, label: 'Anvil local', title: 'Démonstration locale',
  hint: 'Ajoutez Anvil local dans le portefeuille (RPC http://127.0.0.1:8545, chaîne 31337).',
  deployment: null as null | { claimPayAddress: string; tokenAddress: string },
};
