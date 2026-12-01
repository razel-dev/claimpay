import { Component, computed, effect, inject, signal, untracked } from '@angular/core';
import { ClaimPayService, formatTokenAmount, parseTokenAmount } from './claimpay.service';

type Agreement = Awaited<ReturnType<ClaimPayService['readAgreement']>>;

@Component({
  selector: 'app-root',
  standalone: true,
  templateUrl: './app.component.html',
  styleUrl: './app.component.css',
})
export class AppComponent {
  protected readonly web3 = inject(ClaimPayService);
  protected readonly formatAmount = formatTokenAmount;
  protected readonly provider = signal('');
  protected readonly description = signal('');
  protected readonly amount = signal('');
  protected readonly lookupId = signal('');
  protected readonly agreement = signal<Agreement | null>(null);
  protected readonly providerBalance = signal<bigint | null>(null);
  protected readonly allowance = signal<bigint | null>(null);
  protected readonly feedback = signal('');
  protected readonly error = signal('');
  protected readonly readingNote = signal('');
  protected readonly lendingNote = signal('');
  private readonly pending = signal(false);
  private lastSession = '';
  private lastLoadedId = '';
  private version = 0;
  private allowanceRequest = 0;

  protected readonly busy = computed(() => this.pending() || this.web3.busy());
  protected readonly normalizedAmount = computed(() => this.amount().trim().replace(',', '.'));
  protected readonly rawAmount = computed(() => {
    try {
      const n = parseTokenAmount(this.normalizedAmount());
      return n > 0n ? n : null;
    } catch {
      return null;
    }
  });
  protected readonly enough = computed(() => {
    const approved = this.allowance();
    const amount = this.rawAmount();
    return approved !== null && amount !== null && approved >= amount;
  });
  protected readonly providerValid = computed(() => {
    const address = this.provider().trim();
    const session = this.web3.session();
    return /^0x[0-9a-fA-F]{40}$/.test(address) && !/^0x0{40}$/i.test(address)
      && address.toLowerCase() !== session?.account.toLowerCase()
      && address.toLowerCase() !== session?.claimPayAddress.toLowerCase();
  });
  protected readonly createReady = computed(() => this.enough() && this.providerValid()
    && this.description().trim().length > 0);

  constructor() {
    effect(() => {
      const session = this.web3.session();
      const key = session ? this.sessionKey() : '';
      untracked(() => {
        if (this.lastSession === key) return;
        const previous = this.lastSession;
        this.lastSession = key;
        const version = ++this.version;
        this.allowanceRequest++;
        this.agreement.set(null);
        this.providerBalance.set(null);
        this.allowance.set(null);
        this.readingNote.set('');
        this.lendingNote.set('');
        if (!session) {
          this.error.set('');
          if (previous) this.feedback.set('Le portefeuille a changé. Reconnectez-le pour relire les données du compte actif.');
          return;
        }
        void this.refreshAllowance(key);
        if (this.lastLoadedId) void this.restoreAgreement(this.lastLoadedId, key, version);
      });
    });
  }

  private sessionKey(): string {
    const s = this.web3.session();
    return s ? `${s.chainId}:${s.claimPayAddress.toLowerCase()}:${s.account.toLowerCase()}` : '';
  }

  private current(key: string, version: number): boolean {
    return !!key && key === this.sessionKey() && version === this.version;
  }

  private message(err: unknown): string {
    return err instanceof Error ? err.message : 'Action impossible. Vérifiez le portefeuille et la connexion au réseau de démonstration.';
  }

  private async run(job: () => Promise<void>): Promise<void> {
    if (this.busy()) return;
    this.pending.set(true);
    this.feedback.set('');
    this.error.set('');
    try { await job(); } catch (err) { this.error.set(this.message(err)); }
    finally { this.pending.set(false); }
  }

  protected connect(): void {
    void this.run(async () => {
      await this.web3.connect();
      this.feedback.set('Portefeuille connecté au réseau de démonstration.');
    });
  }

  private async refreshAllowance(key: string): Promise<void> {
    const request = ++this.allowanceRequest;
    const current = () => key === this.sessionKey() && request === this.allowanceRequest;
    try {
      const allowance = await this.web3.readAllowance();
      if (current()) {
        this.allowance.set(allowance);
        this.lendingNote.set('');
      }
    } catch (err) {
      if (current()) {
        this.allowance.set(null);
        this.lendingNote.set('Autorisation illisible : ' + this.message(err));
      }
    }
  }

  protected authorize(): void {
    if (!this.web3.session() || !this.rawAmount()) return;
    void this.run(async () => {
      const key = this.sessionKey();
      const version = ++this.version;
      await this.web3.approveToken(this.normalizedAmount());
      if (!this.current(key, version)) return;
      this.feedback.set('Autorisation confirmée. Aucun fonds déplacé. Vous pouvez maintenant créer l’accord.');
      await this.refreshAllowance(key);
    });
  }

  protected create(): void {
    if (!this.web3.session() || !this.createReady()) return;
    void this.run(async () => {
      const key = this.sessionKey();
      const version = ++this.version;
      const id = await this.web3.createAgreement(this.provider().trim(), this.description().trim(), this.normalizedAmount());
      if (!this.current(key, version)) return;
      this.feedback.set(`Accord n° ${id} créé. Les fonds du jalon sont déposés sur ClaimPay.`);
      this.lookupId.set(String(id));
      this.lastLoadedId = String(id);
      this.agreement.set(null);
      this.providerBalance.set(null);
      this.allowance.set(null);
      await Promise.all([this.restoreAgreement(String(id), key, version), this.refreshAllowance(key)]);
    });
  }

  protected load(): void {
    const id = this.lookupId().trim();
    if (!this.web3.session() || !/^[1-9][0-9]*$/.test(id)) return;
    void this.run(async () => {
      const key = this.sessionKey();
      const version = ++this.version;
      this.agreement.set(null);
      this.providerBalance.set(null);
      this.lastLoadedId = '';
      await this.fetchAgreement(id, key, version);
      if (this.current(key, version)) this.feedback.set(`Accord n° ${id} chargé.`);
    });
  }

  private async restoreAgreement(id: string, key: string, version: number): Promise<void> {
    try { await this.fetchAgreement(id, key, version); }
    catch (err) {
      if (this.current(key, version)) {
        this.agreement.set(null);
        this.providerBalance.set(null);
        this.readingNote.set('Fiche non actualisée. Utilisez « Charger ». ' + this.message(err));
      }
    }
  }

  private async fetchAgreement(id: string, key: string, version: number): Promise<void> {
    this.readingNote.set('');
    const agreement = await this.web3.readAgreement(id);
    if (!this.current(key, version)) return;
    this.lastLoadedId = String(agreement.id);
    this.agreement.set(agreement);
    this.providerBalance.set(null);
    try {
      const balance = await this.web3.readBalance(agreement.provider);
      if (this.current(key, version)) this.providerBalance.set(balance);
    } catch (err) {
      if (this.current(key, version)) this.readingNote.set('Solde du prestataire indisponible. ' + this.message(err));
    }
  }

  protected act(index: number, action: 'submit' | 'pay'): void {
    const agreement = this.agreement();
    if (!agreement || !this.web3.session()) return;
    void this.run(async () => {
      const key = this.sessionKey();
      const version = ++this.version;
      if (action === 'submit') await this.web3.submitMilestone(agreement.id, index);
      else await this.web3.approveMilestone(agreement.id, index);
      if (!this.current(key, version)) return;
      this.feedback.set(action === 'submit' ? 'Jalon soumis. Le client peut maintenant le payer.' : 'Paiement confirmé : les fonds ont été versés au prestataire.');
      await this.restoreAgreement(String(agreement.id), key, version);
    });
  }

  protected validId(): boolean { return /^[1-9][0-9]*$/.test(this.lookupId().trim()); }
  protected agreementLabel(status: number): string { return ['Actif', 'Terminé'][status] ?? 'Statut inconnu'; }
  protected milestoneLabel(status: number): string { return ['En attente', 'Soumis', 'Contesté', 'Payé', 'Remboursé'][status] ?? 'Statut inconnu'; }
  protected txLabel(action: string): string {
    return ({ approve: 'Autorisation mUSDC', create: 'Création d’accord', submit: 'Soumission du jalon', pay: 'Paiement du jalon' } as Record<string, string>)[action] ?? 'Transaction';
  }
}
