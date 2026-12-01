import { Injectable, signal } from '@angular/core';
import {
  BrowserProvider,
  Contract,
  MaxUint256,
  ZeroAddress,
  formatUnits,
  getAddress,
  isError,
  parseUnits,
  toQuantity,
  type Eip1193Provider,
  type TransactionReceipt,
} from 'ethers';
import claimPayAbi from '../contracts/abi/ClaimPay.json';

import { NETWORK } from './network';
const TOKEN_DECIMALS = 6;
const ERC20_ABI = [
  'function decimals() view returns (uint8)',
  'function balanceOf(address account) view returns (uint256)',
  'function allowance(address owner, address spender) view returns (uint256)',
  'function approve(address spender, uint256 amount) returns (bool)',
];

export interface ClaimPaySession {
  account: string;
  chainId: number;
  claimPayAddress: string;
  tokenAddress: string;
}

export interface ClaimPayMilestone {
  description: string;
  amount: bigint;
  status: number;
}

export interface ClaimPayAgreement {
  id: bigint;
  client: string;
  provider: string;
  arbiter: string;
  status: number;
  milestones: ClaimPayMilestone[];
}

export interface ClaimPayTransaction {
  action: 'approve' | 'create' | 'submit' | 'pay';
  hash: string;
  status: 'submitted' | 'confirmed' | 'failed';
}

type LocalConfig = Omit<ClaimPaySession, 'account'>;

interface Wallet extends Eip1193Provider {
  on(event: 'accountsChanged' | 'chainChanged' | 'disconnect', listener: () => void): void;
  removeListener?(event: 'accountsChanged' | 'chainChanged' | 'disconnect', listener: () => void): void;
}

interface ConnectedContext {
  session: ClaimPaySession;
  wallet: Wallet;
  provider: BrowserProvider;
  claimPay: Contract;
  token: Contract;
  signal: AbortSignal;
}

class ClaimPayError extends Error {}

/** Convertit un montant affiché en unités brutes du jeton à six décimales. */
export function parseTokenAmount(value: string): bigint {
  const normalized = value.trim().replace(',', '.').replace(/^0+(?=\d)/, '');
  if (!/^\d+(?:\.\d{1,6})?$/.test(normalized)) {
    throw new ClaimPayError('Saisissez un montant positif avec au plus six décimales.');
  }
  if (normalized.length > 79) throw new ClaimPayError('Le montant dépasse la limite du jeton.');
  const amount = parseUnits(normalized, TOKEN_DECIMALS);
  if (amount === 0n || amount > MaxUint256) {
    throw new ClaimPayError('Le montant doit être strictement positif et tenir dans un uint256.');
  }
  return amount;
}

/** Convertit les unités brutes du contrat en montant lisible. */
export function formatTokenAmount(value: bigint): string {
  return formatUnits(value, TOKEN_DECIMALS);
}

@Injectable({ providedIn: 'root' })
export class ClaimPayService {
  private readonly sessionState = signal<ClaimPaySession | null>(null);
  private readonly busyState = signal(false);
  private readonly transactionState = signal<ClaimPayTransaction | null>(null);
  private readonly providerDetectedState = signal(Boolean(this.injectedWallet()));

  readonly network = NETWORK;
  readonly session = this.sessionState.asReadonly();
  readonly busy = this.busyState.asReadonly();
  readonly transaction = this.transactionState.asReadonly();
  readonly providerDetected = this.providerDetectedState.asReadonly();

  private wallet?: Wallet;
  private context?: ConnectedContext;
  private cancellation = new AbortController();
  private readonly walletEvents = ['accountsChanged', 'chainChanged', 'disconnect'] as const;

  /** Prépare la session V1 : réseau, compte, contrats et jeton. Ne signe aucun paiement. */
  async connect(): Promise<void> {
    return this.exclusive(async () => {
      const wallet = this.bindWallet();
      this.invalidateSession();
      if (!(await this.isTargetNetwork(wallet))) {
        try {
          await wallet.request({
            method: 'wallet_switchEthereumChain', params: [{ chainId: toQuantity(NETWORK.chainId) }],
          });
        } catch (error) {
          if ((error as { code?: number } | null)?.code === 4902) {
            throw new ClaimPayError(NETWORK.hint);
          }
          throw error;
        }
      }
      // La bascule acceptée peut avoir émis chainChanged et invalidé le signal précédent.
      const beforePrompt = this.cancellation.signal;
      await this.requireTargetNetwork(wallet);
      this.assertActive(beforePrompt);
      const accounts: unknown = await wallet.request({ method: 'eth_requestAccounts' });
      const cancellation = this.cancellation.signal;
      const account = firstAccount(accounts);
      const config = await this.untilInvalidated(cancellation, this.loadConfig());

      const provider = new BrowserProvider({
        request: async (request) => {
          if (request.method === 'eth_sendTransaction') {
            await this.verifyWallet(context);
            this.assertActive(context.signal);
          }
          return wallet.request(request);
        },
      }, NETWORK.chainId, { cacheTimeout: -1, pollingInterval: 500 });
      const context: ConnectedContext = {
        session: { account, ...config },
        wallet,
        provider,
        claimPay: new Contract(config.claimPayAddress, claimPayAbi, provider),
        token: new Contract(config.tokenAddress, ERC20_ABI, provider),
        signal: cancellation,
      };

      await this.untilInvalidated(cancellation, this.verifyDeployment(context));
      await this.untilInvalidated(cancellation, this.verifyWallet(context));
      this.assertActive(cancellation);
      this.context = context;
      this.sessionState.set({ ...context.session });
    });
  }

  /** Compare une adresse au compte connecté pour présenter les actions de son rôle. */
  isAccount(account: string): boolean {
    return this.session()?.account.toLowerCase() === account.toLowerCase();
  }

  /** Charge un accord et ses jalons sans demander de transaction. */
  async readAgreement(id: string | bigint): Promise<ClaimPayAgreement> {
    return this.read((context) => this.getAgreement(context, agreementId(id)));
  }

  /** Lit le solde total en mUSDC de l’adresse, pas le montant reçu pour un seul accord. */
  async readBalance(account?: string): Promise<bigint> {
    return this.read((context) => this.balance(
      context, account === undefined ? context.session.account : address(account),
    ));
  }

  /** Lit le plafond que le client a accordé à ClaimPay ; ce n’est pas un dépôt. */
  async readAllowance(): Promise<bigint> {
    return this.read((context) => this.allowance(context));
  }

  /** Étape 1 : autorise le montant sur le jeton. Après confirmation, passer à createAgreement. */
  async approveToken(amount: string): Promise<void> {
    return this.write(async (context) => {
      const units = parseTokenAmount(amount);
      await this.requireBalance(context, units);
      await this.send(context, 'approve', context.token, 'approve', [context.session.claimPayAddress, units]);
    });
  }

  /** Étape 2 : finance un jalon sans tiers. Renvoie l’identifiant émis par ClaimPay, pas le hash. */
  async createAgreement(provider: string, description: string, amount: string): Promise<bigint> {
    return this.write(async (context) => {
      const recipient = address(provider);
      if ([context.session.account, context.session.claimPayAddress, ZeroAddress].includes(recipient)) {
        throw new ClaimPayError('Le prestataire doit être une adresse différente du client et du contrat.');
      }
      const title = description.trim();
      if (!title) throw new ClaimPayError('Donnez une description au jalon.');
      const units = parseTokenAmount(amount);
      await this.requireBalance(context, units);
      if (await this.allowance(context) < units) {
        throw new ClaimPayError('Autorisez d’abord le montant dans la transaction ERC-20, puis créez l’accord.');
      }
      const receipt = await this.send(context, 'create', context.claimPay, 'createAgreement', [
        recipient, ZeroAddress, [title], [units],
      ]);
      for (const log of receipt.logs) {
        if (getAddress(log.address) !== context.session.claimPayAddress) continue;
        const event = context.claimPay.interface.parseLog(log);
        if (event?.name === 'AgreementCreated') return event.args[0] as bigint;
      }
      throw new ClaimPayError('Transaction confirmée, mais l’événement de création est introuvable.');
    });
  }

  /** Étape 3 : déclare la livraison sans payer. Suite V1 : approveMilestone ; en cas de litige, disputeMilestone existe uniquement côté contrat. */
  async submitMilestone(id: string | bigint, index = 0): Promise<void> {
    return this.write(async (context) => {
      const agreement = await this.getAgreement(context, agreementId(id));
      if (context.session.account !== agreement.provider) {
        throw new ClaimPayError('Seul le prestataire de cet accord peut soumettre le jalon.');
      }
      this.requireMilestone(agreement, index, 0, 'soumis');
      await this.send(context, 'submit', context.claimPay, 'submitMilestone', [agreement.id, index]);
    });
  }

  /** Étape 4 : le client verse au prestataire le montant déjà déposé. Relire ensuite l’accord. */
  async approveMilestone(id: string | bigint, index = 0): Promise<void> {
    return this.write(async (context) => {
      const agreement = await this.getAgreement(context, agreementId(id));
      if (context.session.account !== agreement.client) {
        throw new ClaimPayError('Seul le client de cet accord peut approuver et payer le jalon.');
      }
      this.requireMilestone(agreement, index, 1, 'payé');
      await this.send(context, 'pay', context.claimPay, 'approveMilestone', [agreement.id, index]);
    });
  }

  /** Revérifie la session et les contrats, demande la transaction puis contrôle le statut du reçu. */
  private async send(
    context: ConnectedContext,
    action: ClaimPayTransaction['action'],
    contract: Contract,
    method: string,
    args: readonly unknown[],
  ): Promise<TransactionReceipt> {
    await this.verifyWallet(context);
    await this.verifyDeployment(context);
    this.assertActive(context.signal);
    const hash: string = await context.provider.send('eth_sendTransaction', [{
      from: context.session.account,
      to: await contract.getAddress(),
      chainId: toQuantity(NETWORK.chainId),
      data: contract.interface.encodeFunctionData(method, args),
    }]);
    this.assertActive(context.signal);
    this.transactionState.set({ action, hash, status: 'submitted' });
    const receipt = await this.waitForReceipt(context, hash);
    this.assertActive(context.signal);
    if (receipt.status !== 1) {
      this.transactionState.set({ action, hash, status: 'failed' });
      throw new ClaimPayError(`La transaction a échoué sur ${NETWORK.label}.`);
    }
    this.transactionState.set({ action, hash, status: 'confirmed' });
    return receipt;
  }

  /** Attend le reçu ; un délai dépassé ne signifie pas que la transaction a échoué. */
  private async waitForReceipt(context: ConnectedContext, hash: string): Promise<TransactionReceipt> {
    const deadline = Date.now() + 120_000;
    while (Date.now() < deadline) {
      this.assertActive(context.signal);
      const receipt = await context.provider.getTransactionReceipt(hash);
      if (receipt) return receipt;
      await this.untilInvalidated(context.signal, new Promise<void>((resolve) => setTimeout(resolve, 1_000)));
    }
    throw new ClaimPayError('Confirmation en attente : vérifiez la transaction dans le portefeuille avant de réessayer.');
  }

  /** Assemble l’en-tête et les jalons lus par indice sur la même instance de ClaimPay. */
  private async getAgreement(context: ConnectedContext, id: bigint): Promise<ClaimPayAgreement> {
    const [client, provider, arbiter, status, count] = await context.claimPay.getAgreement(id);
    this.assertActive(context.signal);
    const milestones = await Promise.all(Array.from({ length: Number(count) }, async (_, index) => {
      const [description, amount, milestoneStatus] = await context.claimPay.getMilestone(id, index);
      return { description, amount, status: Number(milestoneStatus) };
    }));
    return { id, client, provider, arbiter, status: Number(status), milestones };
  }

  /** Refuse l’action si l’indice, l’état de l’accord ou celui du jalon ne conviennent pas. */
  private requireMilestone(agreement: ClaimPayAgreement, index: number, status: number, action: string): void {
    if (!Number.isSafeInteger(index) || index < 0 || index >= agreement.milestones.length) {
      throw new ClaimPayError('Ce jalon est introuvable.');
    }
    if (agreement.status !== 0 || agreement.milestones[index].status !== status) {
      throw new ClaimPayError(`Le jalon n’est pas dans l’état requis pour être ${action}.`);
    }
  }

  /** Vérifie que le compte dispose du montant en jetons, indépendamment du plafond autorisé. */
  private async requireBalance(context: ConnectedContext, amount: bigint): Promise<void> {
    if (await this.balance(context, context.session.account) < amount) {
      throw new ClaimPayError('Le solde en mUSDC est insuffisant.');
    }
  }

  /** Interroge balanceOf sur le jeton configuré. */
  private balance(context: ConnectedContext, account: string): Promise<bigint> {
    return context.token.balanceOf(account);
  }

  /** Interroge le plafond pour le couple compte actif–contrat ClaimPay. */
  private allowance(context: ConnectedContext): Promise<bigint> {
    return context.token.allowance(context.session.account, context.session.claimPayAddress);
  }

  /** Utilise le déploiement du profil Sepolia ou lit la configuration du déploiement local. */
  private async loadConfig(): Promise<LocalConfig> {
    if (NETWORK.deployment) {
      return {
        chainId: NETWORK.chainId,
        claimPayAddress: address(NETWORK.deployment.claimPayAddress),
        tokenAddress: address(NETWORK.deployment.tokenAddress),
      };
    }
    try {
      const response = await fetch('claimpay.local.json', { cache: 'no-store' });
      if (!response.ok) throw new Error();
      const config = await response.json();
      if (config.chainId !== NETWORK.chainId) throw new Error();
      const claimPayAddress = address(config.claimPayAddress);
      const tokenAddress = address(config.tokenAddress);
      if (claimPayAddress === ZeroAddress || tokenAddress === ZeroAddress || claimPayAddress === tokenAddress) {
        throw new Error();
      }
      return { chainId: NETWORK.chainId, claimPayAddress, tokenAddress };
    } catch {
      throw new ClaimPayError('Configuration locale introuvable ou invalide (claimpay.local.json). Lancez le déploiement Anvil.');
    }
  }

  /** Vérifie la présence des deux contrats, l’adresse du jeton associé et ses décimales. */
  private async verifyDeployment(context: ConnectedContext): Promise<void> {
    const { provider, claimPay, token, session } = context;
    const [claimPayCode, tokenCode] = await Promise.all([
      provider.getCode(session.claimPayAddress),
      provider.getCode(session.tokenAddress),
    ]);
    if (claimPayCode === '0x' || tokenCode === '0x') {
      throw new ClaimPayError(`Contrat absent sur ${NETWORK.label}. Vérifiez les adresses du déploiement.`);
    }
    const [paymentToken, decimals] = await Promise.all([claimPay.paymentToken(), token.decimals()]);
    if (getAddress(paymentToken) !== session.tokenAddress || decimals !== BigInt(TOKEN_DECIMALS)) {
      throw new ClaimPayError('Le jeton déclaré par ClaimPay ou sa précision ne correspond pas à la configuration du réseau.');
    }
  }

  /** Recherche dans le navigateur un portefeuille compatible avec les appels et événements utilisés. */
  private injectedWallet(): Wallet | undefined {
    const wallet = (globalThis as typeof globalThis & { ethereum?: Wallet }).ethereum;
    return typeof wallet?.request === 'function' && typeof wallet.on === 'function' ? wallet : undefined;
  }

  /** Associe les événements du portefeuille à l’invalidation de la session. */
  private bindWallet(): Wallet {
    const wallet = this.injectedWallet();
    this.providerDetectedState.set(Boolean(wallet));
    if (!wallet) throw new ClaimPayError('Aucun portefeuille compatible détecté.');
    if (wallet !== this.wallet) {
      for (const event of this.walletEvents) {
        this.wallet?.removeListener?.(event, this.invalidateSession);
        wallet.on(event, this.invalidateSession);
      }
      this.wallet = wallet;
    }
    return wallet;
  }

  /** Abandonne les opérations liées à l’ancien compte ou réseau et efface la session. */
  private readonly invalidateSession = (): void => {
    this.cancellation.abort();
    this.cancellation = new AbortController();
    this.context = undefined;
    this.sessionState.set(null);
  };

  /** Compare le réseau annoncé par le portefeuille à celui du profil actif. */
  private async isTargetNetwork(wallet: Wallet): Promise<boolean> {
    const chainId: unknown = await wallet.request({ method: 'eth_chainId' });
    return typeof chainId === 'string' && /^0x[0-9a-f]+$/i.test(chainId) && BigInt(chainId) === BigInt(NETWORK.chainId);
  }

  /** Interrompt le parcours si le portefeuille n’est pas sur le réseau attendu. */
  private async requireTargetNetwork(wallet: Wallet): Promise<void> {
    if (!(await this.isTargetNetwork(wallet))) {
      throw new ClaimPayError(`Sélectionnez le réseau ${NETWORK.label} (chaîne ${NETWORK.chainId}) dans votre portefeuille.`);
    }
  }

  /** Vérifie que le portefeuille, le compte et le réseau correspondent encore à la session. */
  private async verifyWallet(context: ConnectedContext): Promise<void> {
    this.assertActive(context.signal);
    try {
      const accounts: unknown = await context.wallet.request({ method: 'eth_accounts' });
      if (firstAccount(accounts) !== context.session.account || context.wallet !== this.injectedWallet()) {
        throw new ClaimPayError('Le compte du portefeuille a changé. Reconnectez-vous.');
      }
      await this.requireTargetNetwork(context.wallet);
    } catch (error) {
      if (!context.signal.aborted) this.invalidateSession();
      throw error;
    }
    this.assertActive(context.signal);
  }

  /** Interrompt le traitement si la session a été invalidée. */
  private assertActive(signal: AbortSignal): void {
    if (signal.aborted) throw invalidated();
  }

  /** Fait échouer l’attente si la session change ; ne révoque pas une transaction déjà envoyée. */
  private untilInvalidated<T>(signal: AbortSignal, work: Promise<T>): Promise<T> {
    return new Promise((resolve, reject) => {
      const abort = () => reject(invalidated());
      signal.addEventListener('abort', abort, { once: true });
      work.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
      if (signal.aborted) abort();
    });
  }

  /** Encadre une opération avec le contrôle du portefeuille et de la durée de vie de la session. */
  private async read<T>(operation: (context: ConnectedContext) => Promise<T>): Promise<T> {
    try {
      const context = this.context;
      if (!context) throw new ClaimPayError(`Connectez le portefeuille à ${NETWORK.label}.`);
      await this.untilInvalidated(context.signal, this.verifyWallet(context));
      const value = await this.untilInvalidated(context.signal, operation(context));
      this.assertActive(context.signal);
      return value;
    } catch (error) {
      throw frenchError(error);
    }
  }

  /** Empêche deux opérations exclusives simultanées et libère le verrou même en cas d’erreur. */
  private async exclusive<T>(operation: () => Promise<T>): Promise<T> {
    if (this.busy()) throw new ClaimPayError('Une opération est déjà en cours.');
    this.busyState.set(true);
    try {
      return await operation();
    } catch (error) {
      throw frenchError(error);
    } finally {
      this.busyState.set(false);
    }
  }

  /** Combine contrôle de session et exclusion mutuelle pour une écriture. */
  private async write<T>(operation: (context: ConnectedContext) => Promise<T>): Promise<T> {
    return this.exclusive(() => this.read(operation));
  }
}

/** Construit le message demandant de reconnecter une session périmée. */
function invalidated(): ClaimPayError {
  return new ClaimPayError('Le compte ou le réseau a changé. Reconnectez le portefeuille avant de continuer.');
}

/** Valide et normalise une adresse avant de la comparer aux rôles de l’accord. */
function address(value: unknown): string {
  try {
    if (typeof value !== 'string') throw new Error();
    return getAddress(value.trim());
  } catch {
    throw new ClaimPayError('Adresse Ethereum invalide.');
  }
}

/** Extrait l’adresse active de la liste de comptes du portefeuille. */
function firstAccount(accounts: unknown): string {
  if (!Array.isArray(accounts) || !accounts.length) throw new ClaimPayError('Aucun compte autorisé dans le portefeuille.');
  return address(accounts[0]);
}

/** Valide l’identifiant avant la lecture de l’accord. */
function agreementId(value: string | bigint): bigint {
  if (typeof value === 'string' && !/^\d+$/.test(value.trim())) {
    throw new ClaimPayError('L’identifiant d’accord doit être un entier positif.');
  }
  const id = BigInt(value);
  if (id <= 0n || id > MaxUint256) throw new ClaimPayError('Identifiant d’accord invalide.');
  return id;
}

/** Traduit les erreurs de l’application et du portefeuille en messages destinés à l’utilisateur. */
function frenchError(error: unknown): ClaimPayError {
  if (error instanceof ClaimPayError) return error;
  if (isError(error, 'ACTION_REJECTED') || (error as { code?: number } | null)?.code === 4001) {
    return new ClaimPayError('Demande refusée dans le portefeuille.');
  }
  if (isError(error, 'CALL_EXCEPTION')) {
    if (error.revert?.name === 'AgreementNotFound') return new ClaimPayError('Accord introuvable.');
    return new ClaimPayError('Le contrat a refusé l’opération. Vérifiez le solde et l’état de l’accord.');
  }
  if (isError(error, 'INSUFFICIENT_FUNDS')) {
    return new ClaimPayError('Le compte ne dispose pas d’assez d’ETH de test pour les frais.');
  }
  if (isError(error, 'TIMEOUT')) {
    return new ClaimPayError('Confirmation en attente : vérifiez la transaction dans le portefeuille avant de réessayer.');
  }
  return new ClaimPayError(`Opération impossible. Vérifiez la connexion du portefeuille à ${NETWORK.label}.`);
}
