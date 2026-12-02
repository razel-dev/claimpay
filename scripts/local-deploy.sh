#!/usr/bin/env bash
# Démo locale uniquement. Ne lit ni ne demande de clé : Anvil signe pour ses comptes de test.
set -euo pipefail

fail() { printf 'Erreur : %s\n' "$*" >&2; exit 1; }
[[ $# -eq 0 ]] || fail 'Aucun argument accepté : réseau local imposé.'
for tool in cast forge jq; do
    command -v "$tool" >/dev/null || fail "Installer $tool avant le déploiement."
done
root="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd -P)"
cd -- "$root/contracts"
readonly rpc='http://127.0.0.1:8545' chain_id=31337 mint_amount=1000000000
export NO_PROXY="127.0.0.1,localhost,${NO_PROXY:-}" no_proxy="127.0.0.1,localhost,${no_proxy:-}"

# Le RPC n'est pas paramétrable : les comptes déverrouillés sont réservés à cette démo.
actual_chain="$(cast chain-id --rpc-url "$rpc")" || fail "Anvil inaccessible sur $rpc."
[[ "$actual_chain" == "$chain_id" ]] || fail "Réseau $actual_chain refusé (attendu : $chain_id)."
cast rpc --rpc-url "$rpc" web3_clientVersion |
    jq -e 'type == "string" and (ascii_downcase | startswith("anvil"))' >/dev/null ||
    fail 'Le nœud RPC ne s’identifie pas comme Anvil.'
accounts="$(cast rpc --rpc-url "$rpc" eth_accounts)"
address_at() {
    jq -er --argjson i "$1" '.[$i] | strings | select(test("^0x[0-9A-Fa-f]{40}$"))' <<<"$accounts"
}
client="$(address_at 0)" || fail 'Compte local n°0 (client) introuvable.'
provider="$(address_at 1)" || fail 'Compte local n°1 (prestataire) introuvable.'
[[ "${client,,}" != "${provider,,}" ]] || fail 'Les deux comptes doivent être distincts.'

deploy() {
    local result address bytecode
    result="$(forge create --rpc-url "$rpc" --broadcast --unlocked --from "$client" --json "$@")" ||
        { printf 'Échec du déploiement de %s\n' "$1" >&2; return 1; }
    address="$(jq -er '.deployedTo | strings | select(test("^0x[0-9A-Fa-f]{40}$"))' <<<"$result")" ||
        { printf 'Adresse de déploiement absente pour %s\n' "$1" >&2; return 1; }
    bytecode="$(cast code --rpc-url "$rpc" "$address")" || return 1
    [[ "$bytecode" =~ ^0x([[:xdigit:]]{2})+$ ]] ||
        { printf 'Aucun code à %s\n' "$address" >&2; return 1; }
    printf '%s\n' "$address"
}

token="$(deploy src/mocks/MockUSDC.sol:MockUSDC)"
claimpay="$(deploy src/ClaimPay.sol:ClaimPay --constructor-args "$token")"
linked_token="$(cast call --rpc-url "$rpc" "$claimpay" 'paymentToken()(address)')"
[[ "${linked_token,,}" == "${token,,}" ]] || fail 'ClaimPay ne référence pas le MockUSDC déployé.'
[[ "$(cast call --rpc-url "$rpc" "$token" 'decimals()(uint8)')" == 6 ]] || fail 'MockUSDC doit avoir 6 décimales.'

receipt="$(cast send --rpc-url "$rpc" --unlocked --from "$client" --json "$token" 'mint(address,uint256)' "$client" "$mint_amount")"
jq -e '.status == "0x1" or .status == "1" or .status == 1' <<<"$receipt" >/dev/null ||
    fail 'La transaction de mint n’a pas été confirmée avec succès.'
# Lire les octets ABI, sans annotation de présentation des grands nombres.
balance() {
    local raw
    raw="$(cast call --rpc-url "$rpc" "$token" 'balanceOf(address)' "$1")" || return 1
    cast to-dec "$raw"
}
[[ "$(balance "$client")" == "$mint_amount" ]] || fail 'Solde du client inattendu après le mint.'
[[ "$(balance "$provider")" == 0 ]] || fail 'Solde initial du prestataire inattendu.'

# Un fichier incomplet ne doit jamais être visible par Angular.
target="$root/frontend/public"
mkdir -p -- "$target"
tmp="$(mktemp "$target/.claimpay.local.XXXXXX")"
trap 'if [[ -f "$tmp" ]]; then unlink "$tmp"; fi' EXIT
jq -n --argjson chainId "$chain_id" --arg claimPayAddress "$claimpay" --arg tokenAddress "$token" \
    '{chainId: $chainId, claimPayAddress: $claimPayAddress, tokenAddress: $tokenAddress}' >"$tmp"
chmod 644 "$tmp"
mv -f -- "$tmp" "$target/claimpay.local.json"
printf 'Anvil (%s) | client : %s (1 000 mUSDC) | prestataire : %s (0 mUSDC)\n' "$chain_id" "$client" "$provider"
printf 'ClaimPay : %s\nMockUSDC : %s\nConfiguration : %s/claimpay.local.json\n' "$claimpay" "$token" "$target"
