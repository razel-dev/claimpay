// SPDX-License-Identifier: MIT
pragma solidity ^0.8.35;

import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";

contract MockUSDC is ERC20 {
    /// @notice Initialise le nom et le symbole du jeton de démonstration, sans allocation initiale.
    constructor() ERC20("Mock USD Coin", "mUSDC") {}

    /// @notice Indique la précision utilisée par la démo pour afficher les montants.
    /// @return Six décimales : un mUSDC représente un million d’unités brutes.
    function decimals() public pure override returns (uint8) {
        return 6;
    }

    /// @notice Crée des jetons de test ; tout compte peut appeler cette méthode, hors interface V1.
    /// @dev Une fois le client approvisionné, il peut autoriser ClaimPay via approve sur ce jeton.
    /// @param to Adresse créditée.
    /// @param amount Quantité à créer en unités brutes.
    function mint(address to, uint256 amount) external {
        _mint(to, amount);
    }
}
