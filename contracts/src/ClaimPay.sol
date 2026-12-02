// SPDX-License-Identifier: MIT
pragma solidity ^0.8.35;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";

contract ClaimPay {
    using SafeERC20 for IERC20;
    error InvalidProvider();
    error InvalidArbiter();
    error EmptyMilestones();
    error MilestoneDataMismatch();
    error EmptyMilestoneDescription(uint256 index);
    error InvalidMilestoneAmount(uint256 index);
    error AgreementNotFound(uint256 agreementId);
    error MilestoneNotFound(uint256 agreementId, uint256 milestoneIndex);
    error InvalidPaymentToken();
    error NotAgreementProvider(uint256 agreementId, address caller);
    error InvalidMilestoneStatus(uint256 agreementId, uint256 milestoneIndex, MilestoneStatus currentStatus);
    error NotAgreementClient(uint256 agreementId, address caller);
    error NoDisputeResolverConfigured(uint256 agreementId);
    error NotAgreementResolver(uint256 agreementId, address caller);
    error DisputeResolverAlreadyConfigured(uint256 agreementId);
    error NotAgreementParty(uint256 agreementId, address caller);
    error SettlementProposalNotFound(uint256 agreementId, uint256 milestoneIndex);
    error SettlementProposerCannotAccept(uint256 agreementId, uint256 milestoneIndex);
    error SettlementProposalMismatch(
        uint256 agreementId,
        uint256 milestoneIndex,
        DisputeResolution expectedResolution,
        DisputeResolution proposedResolution
    );

    event AgreementCreated(
        uint256 indexed agreementId,
        address indexed client,
        address indexed provider,
        address arbiter,
        uint256 milestoneCount
    );

    event MilestoneSubmitted(uint256 indexed agreementId, uint256 indexed milestoneIndex, address indexed provider);

    event MilestonePaid(
        uint256 indexed agreementId, uint256 indexed milestoneIndex, address indexed provider, uint256 amount
    );

    event AgreementCompleted(uint256 indexed agreementId);

    event MilestoneDisputed(uint256 indexed agreementId, uint256 indexed milestoneIndex, address indexed client);

    event MilestoneRefunded(
        uint256 indexed agreementId, uint256 indexed milestoneIndex, address indexed client, uint256 amount
    );

    event DisputeResolved(
        uint256 indexed agreementId,
        uint256 indexed milestoneIndex,
        address indexed resolver,
        DisputeResolution resolution
    );

    event SettlementProposed(
        uint256 indexed agreementId,
        uint256 indexed milestoneIndex,
        address indexed proposer,
        DisputeResolution resolution
    );

    event SettlementAccepted(
        uint256 indexed agreementId,
        uint256 indexed milestoneIndex,
        address indexed acceptor,
        DisputeResolution resolution
    );

    enum AgreementStatus {
        Active,
        Completed
    }

    enum MilestoneStatus {
        Pending,
        Submitted,
        Disputed,
        Paid,
        Refunded
    }

    struct Milestone {
        string description;
        uint256 amount;
        MilestoneStatus status;
    }

    enum DisputeResolution {
        PayProvider,
        RefundClient
    }

    struct SettlementProposal {
        address proposer;
        DisputeResolution resolution;
    }

    struct Agreement {
        address client;
        address provider;
        address arbiter;
        AgreementStatus status;
        Milestone[] milestones;
    }

    /// @notice Jeton immuable à vérifier avant toute autorisation de prélèvement.
    IERC20 public immutable paymentToken;

    /// @notice Nombre d’accords créés, terminés ou non ; leurs identifiants vont de 1 à ce total.
    uint256 public agreementCount;
    mapping(uint256 => Agreement) private _agreements;
    mapping(uint256 => mapping(uint256 => SettlementProposal)) private _settlementProposals;

    /// @notice Fixe le jeton de paiement pour toute la durée de vie de cette instance.
    /// @param paymentTokenAddress Adresse non nulle du jeton ERC-20 ; vérifier ensuite paymentToken().
    constructor(address paymentTokenAddress) {
        if (paymentTokenAddress == address(0)) {
            revert InvalidPaymentToken();
        }

        paymentToken = IERC20(paymentTokenAddress);
    }

    /// @notice Crée un accord et dépose en une seule fois le montant total des jalons.
    /// @dev Les rôles sont validés avant tout prélèvement. ClaimPay ne peut pas agir comme prestataire ou tiers.
    /// @custom:suite Étape 2 (V1 : un jalon sans tiers). Après le dépôt, le prestataire appelle submitMilestone.
    /// @param provider Prestataire, distinct du client, de l'adresse nulle et de ClaimPay.
    /// @param arbiter Tiers distinct des parties et de ClaimPay, ou adresse nulle pour un accord sans tiers.
    /// @param descriptions Descriptions non vides des jalons, dans l'ordre de leurs indices.
    /// @param amounts Montants strictement positifs, en unités brutes du jeton, un par description.
    /// @return agreementId Identifiant de l'accord créé après le dépôt.
    function createAgreement(
        address provider,
        address arbiter,
        string[] calldata descriptions,
        uint256[] calldata amounts
    ) external returns (uint256 agreementId) {
        if (provider == address(0) || provider == msg.sender || provider == address(this)) {
            revert InvalidProvider();
        }
        if (arbiter != address(0) && (arbiter == msg.sender || arbiter == provider || arbiter == address(this))) {
            revert InvalidArbiter();
        }
        if (descriptions.length == 0) {
            revert EmptyMilestones();
        }
        if (descriptions.length != amounts.length) {
            revert MilestoneDataMismatch();
        }

        uint256 totalAmount;

        for (uint256 i; i < descriptions.length; ++i) {
            if (bytes(descriptions[i]).length == 0) {
                revert EmptyMilestoneDescription(i);
            }
            if (amounts[i] == 0) {
                revert InvalidMilestoneAmount(i);
            }

            totalAmount += amounts[i];
        }

        paymentToken.safeTransferFrom(msg.sender, address(this), totalAmount);

        agreementCount++;
        agreementId = agreementCount;

        Agreement storage agreement = _agreements[agreementId];

        agreement.client = msg.sender;
        agreement.provider = provider;
        agreement.arbiter = arbiter;
        agreement.status = AgreementStatus.Active;

        for (uint256 i; i < descriptions.length; ++i) {
            agreement.milestones
                .push(Milestone({description: descriptions[i], amount: amounts[i], status: MilestoneStatus.Pending}));
        }

        emit AgreementCreated(agreementId, msg.sender, provider, arbiter, descriptions.length);
    }

    /// @notice Étape 3 (V1) : le prestataire déclare un jalon en attente livré ; aucun fonds ne sort.
    /// @custom:suite Si le client accepte : approveMilestone (V1). S’il conteste : disputeMilestone (interface V2 envisagée). Sans décision, le jalon reste soumis.
    /// @param agreementId Identifiant de l’accord, à partir de 1.
    /// @param milestoneIndex Indice du jalon, à partir de 0.
    function submitMilestone(uint256 agreementId, uint256 milestoneIndex) external {
        Agreement storage agreement = _agreements[agreementId];
        if (agreement.client == address(0)) {
            revert AgreementNotFound(agreementId);
        }
        if (msg.sender != agreement.provider) {
            revert NotAgreementProvider(agreementId, msg.sender);
        }
        if (milestoneIndex >= agreement.milestones.length) {
            revert MilestoneNotFound(agreementId, milestoneIndex);
        }

        Milestone storage milestone = agreement.milestones[milestoneIndex];
        if (milestone.status != MilestoneStatus.Pending) {
            revert InvalidMilestoneStatus(agreementId, milestoneIndex, milestone.status);
        }

        milestone.status = MilestoneStatus.Submitted;

        emit MilestoneSubmitted(agreementId, milestoneIndex, msg.sender);
    }

    /// @notice Le client conteste un jalon soumis sans payer ni rembourser.
    /// @custom:suite Contrat disponible, interface V2 envisagée : avec tiers, resolveDispute ; sans tiers, proposeSettlement puis acceptSettlement.
    /// @param agreementId Identifiant de l’accord, à partir de 1.
    /// @param milestoneIndex Indice du jalon, à partir de 0.
    function disputeMilestone(uint256 agreementId, uint256 milestoneIndex) external {
        Agreement storage agreement = _agreements[agreementId];

        if (agreement.client == address(0)) {
            revert AgreementNotFound(agreementId);
        }

        if (msg.sender != agreement.client) {
            revert NotAgreementClient(agreementId, msg.sender);
        }

        if (milestoneIndex >= agreement.milestones.length) {
            revert MilestoneNotFound(agreementId, milestoneIndex);
        }

        Milestone storage milestone = agreement.milestones[milestoneIndex];

        if (milestone.status != MilestoneStatus.Submitted) {
            revert InvalidMilestoneStatus(agreementId, milestoneIndex, milestone.status);
        }

        milestone.status = MilestoneStatus.Disputed;

        emit MilestoneDisputed(agreementId, milestoneIndex, msg.sender);
    }

    /// @notice Le tiers désigné règle un jalon contesté en un seul transfert intégral.
    /// @custom:suite Interface V2 envisagée. Après la décision, lire getMilestone ; sans tiers, utiliser proposeSettlement.
    /// @param agreementId Identifiant de l’accord, à partir de 1.
    /// @param milestoneIndex Indice du jalon, à partir de 0.
    /// @param resolution Paiement au prestataire ou remboursement au client.
    function resolveDispute(uint256 agreementId, uint256 milestoneIndex, DisputeResolution resolution) external {
        Agreement storage agreement = _agreements[agreementId];

        if (agreement.client == address(0)) {
            revert AgreementNotFound(agreementId);
        }

        if (agreement.arbiter == address(0)) {
            revert NoDisputeResolverConfigured(agreementId);
        }

        if (msg.sender != agreement.arbiter) {
            revert NotAgreementResolver(agreementId, msg.sender);
        }

        if (milestoneIndex >= agreement.milestones.length) {
            revert MilestoneNotFound(agreementId, milestoneIndex);
        }

        Milestone storage milestone = agreement.milestones[milestoneIndex];

        if (milestone.status != MilestoneStatus.Disputed) {
            revert InvalidMilestoneStatus(agreementId, milestoneIndex, milestone.status);
        }

        bool allMilestonesSettled = _settleMilestone(agreementId, milestoneIndex, agreement, milestone, resolution);

        emit DisputeResolved(agreementId, milestoneIndex, msg.sender, resolution);

        if (allMilestonesSettled) {
            emit AgreementCompleted(agreementId);
        }
    }

    /// @notice Sur un accord sans tiers, une partie propose une issue pour un jalon contesté, sans déplacer de fonds.
    /// @custom:suite Interface V2 envisagée : si l’autre partie accepte, acceptSettlement ; sinon une nouvelle proposition peut remplacer celle-ci.
    /// @param agreementId Identifiant de l’accord, à partir de 1.
    /// @param milestoneIndex Indice du jalon, à partir de 0.
    /// @param resolution Issue proposée pour la totalité du jalon.
    function proposeSettlement(uint256 agreementId, uint256 milestoneIndex, DisputeResolution resolution) external {
        Agreement storage agreement = _agreements[agreementId];

        if (agreement.client == address(0)) {
            revert AgreementNotFound(agreementId);
        }

        if (msg.sender != agreement.client && msg.sender != agreement.provider) {
            revert NotAgreementParty(agreementId, msg.sender);
        }

        if (agreement.arbiter != address(0)) {
            revert DisputeResolverAlreadyConfigured(agreementId);
        }

        if (milestoneIndex >= agreement.milestones.length) {
            revert MilestoneNotFound(agreementId, milestoneIndex);
        }

        Milestone storage milestone = agreement.milestones[milestoneIndex];

        if (milestone.status != MilestoneStatus.Disputed) {
            revert InvalidMilestoneStatus(agreementId, milestoneIndex, milestone.status);
        }

        SettlementProposal storage proposal = _settlementProposals[agreementId][milestoneIndex];

        proposal.proposer = msg.sender;
        proposal.resolution = resolution;

        emit SettlementProposed(agreementId, milestoneIndex, msg.sender, resolution);
    }

    /// @notice L’autre partie accepte la proposition en vigueur et déclenche le transfert convenu.
    /// @custom:suite Interface V2 envisagée : si l’issue a changé, relire getSettlementProposal ; après succès, lire getMilestone.
    /// @param agreementId Identifiant de l’accord, à partir de 1.
    /// @param milestoneIndex Indice du jalon, à partir de 0.
    /// @param expectedResolution Issue que l’appelant accepte explicitement.
    function acceptSettlement(uint256 agreementId, uint256 milestoneIndex, DisputeResolution expectedResolution)
        external
    {
        Agreement storage agreement = _agreements[agreementId];

        if (agreement.client == address(0)) {
            revert AgreementNotFound(agreementId);
        }

        if (msg.sender != agreement.client && msg.sender != agreement.provider) {
            revert NotAgreementParty(agreementId, msg.sender);
        }

        if (agreement.arbiter != address(0)) {
            revert DisputeResolverAlreadyConfigured(agreementId);
        }

        if (milestoneIndex >= agreement.milestones.length) {
            revert MilestoneNotFound(agreementId, milestoneIndex);
        }

        Milestone storage milestone = agreement.milestones[milestoneIndex];

        if (milestone.status != MilestoneStatus.Disputed) {
            revert InvalidMilestoneStatus(agreementId, milestoneIndex, milestone.status);
        }

        SettlementProposal storage proposal = _settlementProposals[agreementId][milestoneIndex];

        if (proposal.proposer == address(0)) {
            revert SettlementProposalNotFound(agreementId, milestoneIndex);
        }

        if (msg.sender == proposal.proposer) {
            revert SettlementProposerCannotAccept(agreementId, milestoneIndex);
        }

        if (expectedResolution != proposal.resolution) {
            revert SettlementProposalMismatch(agreementId, milestoneIndex, expectedResolution, proposal.resolution);
        }

        DisputeResolution acceptedResolution = proposal.resolution;

        delete _settlementProposals[agreementId][milestoneIndex];

        bool allMilestonesSettled =
            _settleMilestone(agreementId, milestoneIndex, agreement, milestone, acceptedResolution);

        emit SettlementAccepted(agreementId, milestoneIndex, msg.sender, acceptedResolution);

        if (allMilestonesSettled) {
            emit AgreementCompleted(agreementId);
        }
    }

    /// @notice Étape 4 (V1) : le client accepte un jalon soumis et verse son montant au prestataire.
    /// @dev Si le transfert échoue, ni le paiement ni la clôture ne sont enregistrés.
    /// @custom:suite Si tous les jalons sont réglés, fin du parcours ; sinon consulter les autres avec getMilestone.
    /// @param agreementId Identifiant de l’accord, à partir de 1.
    /// @param milestoneIndex Indice du jalon, à partir de 0.
    function approveMilestone(uint256 agreementId, uint256 milestoneIndex) external {
        Agreement storage agreement = _agreements[agreementId];

        if (agreement.client == address(0)) {
            revert AgreementNotFound(agreementId);
        }

        if (msg.sender != agreement.client) {
            revert NotAgreementClient(agreementId, msg.sender);
        }

        if (milestoneIndex >= agreement.milestones.length) {
            revert MilestoneNotFound(agreementId, milestoneIndex);
        }

        Milestone storage milestone = agreement.milestones[milestoneIndex];

        if (milestone.status != MilestoneStatus.Submitted) {
            revert InvalidMilestoneStatus(agreementId, milestoneIndex, milestone.status);
        }

        milestone.status = MilestoneStatus.Paid;

        bool allMilestonesSettled = _allMilestonesSettled(agreement);

        if (allMilestonesSettled) {
            agreement.status = AgreementStatus.Completed;
        }

        paymentToken.safeTransfer(agreement.provider, milestone.amount);

        emit MilestonePaid(agreementId, milestoneIndex, agreement.provider, milestone.amount);

        if (allMilestonesSettled) {
            emit AgreementCompleted(agreementId);
        }
    }

    /// @notice Lit les rôles et l’état d’un accord sans déplacer de fonds (consultation V1).
    /// @custom:suite Lire getMilestone pour chacun des indices retournés implicitement par milestoneCount.
    /// @param agreementId Identifiant de l’accord, à partir de 1.
    /// @return client Adresse ayant financé l’accord.
    /// @return provider Adresse du prestataire.
    /// @return arbiter Adresse du tiers, nulle en son absence.
    /// @return status État global de l’accord.
    /// @return milestoneCount Nombre de jalons.
    function getAgreement(uint256 agreementId)
        external
        view
        returns (address client, address provider, address arbiter, AgreementStatus status, uint256 milestoneCount)
    {
        if (agreementId == 0 || agreementId > agreementCount) {
            revert AgreementNotFound(agreementId);
        }
        Agreement storage agreement = _agreements[agreementId];
        return (agreement.client, agreement.provider, agreement.arbiter, agreement.status, agreement.milestones.length);
    }

    /// @notice Règle un jalon après contestation pour resolveDispute ou acceptSettlement.
    /// @dev Les appelants vérifient les droits et le statut avant le transfert. L’échec annule aussi les écritures.
    /// @param agreementId Identifiant de l’accord, à partir de 1.
    /// @param milestoneIndex Indice du jalon, à partir de 0.
    /// @param agreement Accord à mettre à jour si tous ses jalons sont réglés.
    /// @param milestone Jalon dont le montant est transféré.
    /// @param resolution Issue déterminant le bénéficiaire.
    /// @return allMilestonesSettled Vrai lorsque tous les jalons sont payés ou remboursés.
    function _settleMilestone(
        uint256 agreementId,
        uint256 milestoneIndex,
        Agreement storage agreement,
        Milestone storage milestone,
        DisputeResolution resolution
    ) private returns (bool allMilestonesSettled) {
        address recipient;

        if (resolution == DisputeResolution.PayProvider) {
            milestone.status = MilestoneStatus.Paid;
            recipient = agreement.provider;
        } else {
            milestone.status = MilestoneStatus.Refunded;
            recipient = agreement.client;
        }

        allMilestonesSettled = _allMilestonesSettled(agreement);

        if (allMilestonesSettled) {
            agreement.status = AgreementStatus.Completed;
        }

        paymentToken.safeTransfer(recipient, milestone.amount);

        if (resolution == DisputeResolution.PayProvider) {
            emit MilestonePaid(agreementId, milestoneIndex, agreement.provider, milestone.amount);
        } else {
            emit MilestoneRefunded(agreementId, milestoneIndex, agreement.client, milestone.amount);
        }

        return allMilestonesSettled;
    }

    /// @notice Vérifie si l’appelant peut clôturer l’accord, sans modifier son état.
    /// @param agreement Accord dont les jalons sont examinés.
    /// @return Vrai si chaque jalon est payé ou remboursé.
    function _allMilestonesSettled(Agreement storage agreement) private view returns (bool) {
        for (uint256 i; i < agreement.milestones.length; ++i) {
            MilestoneStatus status = agreement.milestones[i].status;

            if (status != MilestoneStatus.Paid && status != MilestoneStatus.Refunded) {
                return false;
            }
        }

        return true;
    }

    /// @notice Lit la description, le montant et l’état du jalon (consultation V1).
    /// @custom:suite Si le jalon est soumis : approveMilestone en V1 ou disputeMilestone via le contrat ; payé ou remboursé : fin.
    /// @param agreementId Identifiant de l’accord, à partir de 1.
    /// @param milestoneIndex Indice du jalon, à partir de 0.
    /// @return description Libellé public de la livraison.
    /// @return amount Montant en unités brutes du jeton.
    /// @return status État courant du jalon.
    function getMilestone(uint256 agreementId, uint256 milestoneIndex)
        external
        view
        returns (string memory description, uint256 amount, MilestoneStatus status)
    {
        if (agreementId == 0 || agreementId > agreementCount) {
            revert AgreementNotFound(agreementId);
        }
        Agreement storage agreement = _agreements[agreementId];
        if (milestoneIndex >= agreement.milestones.length) {
            revert MilestoneNotFound(agreementId, milestoneIndex);
        }
        Milestone storage milestone = agreement.milestones[milestoneIndex];
        return (milestone.description, milestone.amount, milestone.status);
    }

    /// @notice Lit la proposition amiable sans la modifier (interface V2 envisagée).
    /// @custom:suite Vérifier exists avant de proposer acceptSettlement à l’autre partie.
    /// @param agreementId Identifiant de l’accord, à partir de 1.
    /// @param milestoneIndex Indice du jalon, à partir de 0.
    /// @return exists Indique si une offre existe réellement.
    /// @return proposer Auteur de la dernière offre, nul en son absence.
    /// @return resolution Issue proposée ; à ignorer si exists est faux.
    function getSettlementProposal(uint256 agreementId, uint256 milestoneIndex)
        external
        view
        returns (bool exists, address proposer, DisputeResolution resolution)
    {
        if (agreementId == 0 || agreementId > agreementCount) {
            revert AgreementNotFound(agreementId);
        }

        Agreement storage agreement = _agreements[agreementId];

        if (milestoneIndex >= agreement.milestones.length) {
            revert MilestoneNotFound(agreementId, milestoneIndex);
        }

        SettlementProposal storage proposal = _settlementProposals[agreementId][milestoneIndex];

        return (proposal.proposer != address(0), proposal.proposer, proposal.resolution);
    }
}
