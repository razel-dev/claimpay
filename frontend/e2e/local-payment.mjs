// Test navigateur local : le portefeuille injecté relaie vers deux comptes Anvil.
// Chaque écriture provient d’un clic. Les lectures finales utilisent un autre client RPC.
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { resolve, sep, extname } from 'node:path';
import { chromium } from 'playwright-core';
import { Contract, JsonRpcProvider, parseUnits } from 'ethers';

const rpc = new JsonRpcProvider('http://127.0.0.1:8545', undefined, {cacheTimeout: -1});
const root = fileURLToPath(new URL('../dist/claimpay/browser/', import.meta.url));
const abi = JSON.parse(await readFile(new URL('../src/contracts/abi/ClaimPay.json', import.meta.url), 'utf8'));
const cfg = JSON.parse(await readFile(resolve(root, 'claimpay.local.json'), 'utf8'));
assert.equal((await rpc.getNetwork()).chainId, 31337n);
assert.match(await rpc.send('web3_clientVersion', []), /^anvil/i);
assert.equal(cfg.chainId, 31337);
const accounts = await rpc.send('eth_accounts', []);
const [client, provider] = accounts;
assert.ok(client && provider && client !== provider);
const claim = new Contract(cfg.claimPayAddress, abi, rpc);
const token = new Contract(cfg.tokenAddress, ['function balanceOf(address) view returns(uint256)','function allowance(address,address) view returns(uint256)'], rpc);
assert.equal((await claim.paymentToken()).toLowerCase(), cfg.tokenAddress.toLowerCase());
const before = await Promise.all([client, provider, cfg.claimPayAddress].map(a => token.balanceOf(a)));
const amount = parseUnits('100', 6);
assert.ok(before[0] >= amount);
const originalCount = await claim.agreementCount();
const types = {'.html':'text/html','.js':'text/javascript','.css':'text/css','.json':'application/json','.svg':'image/svg+xml','.ico':'image/x-icon'};
const server = createServer(async (req, res) => {
  try {
    const path = new URL(req.url, 'http://localhost').pathname;
    const file = resolve(root, '.' + (path === '/' ? '/index.html' : path));
    if (!file.startsWith(resolve(root) + sep)) { res.writeHead(403).end(); return; }
    const body = await readFile(file);
    res.writeHead(200, {'Content-Type': types[extname(file)] || 'application/octet-stream'}).end(body);
  } catch { res.writeHead(404).end(); }
});
await new Promise((ok, fail) => { server.once('error', fail); server.listen(0, '127.0.0.1', ok); });
const url = 'http://127.0.0.1:' + server.address().port;
let browser;
const errors = [];
const writes = [];
const lower = v => String(v).toLowerCase();
async function openWallet(account, mode = 'local') {
  const page = await browser.newPage({viewport:{width:1280,height:900}});
  page.setDefaultTimeout(35000);
  page.on('pageerror', e => errors.push(e.message));
  await page.exposeFunction('claimpayTestRpc', async ({method, params = []}) => {
    if (method === 'eth_accounts' || method === 'eth_requestAccounts') return [account];
    if (method === 'eth_sendTransaction') {
      const [tx] = params;
      assert.equal(lower(tx.from), lower(account));
      assert.ok([cfg.claimPayAddress,cfg.tokenAddress].map(lower).includes(lower(tx.to)));
      assert.equal(BigInt(tx.value || '0x0'), 0n);
      const hash = await rpc.send(method, params);
      writes.push([lower(account), lower(tx.to), hash]);
      return hash;
    }
    const reads = ['eth_chainId','eth_blockNumber','eth_call','eth_getCode','eth_getBalance','eth_getTransactionByHash','eth_getTransactionReceipt','eth_getBlockByNumber','eth_getBlockByHash','eth_getTransactionCount','eth_gasPrice','eth_estimateGas','eth_maxPriorityFeePerGas','eth_feeHistory','net_version'];
    assert.ok(reads.includes(method), 'RPC hors périmètre : '+method);
    return rpc.send(method, params);
  });
  await page.addInitScript(mode => {
    const events = new EventTarget();
    let chain = mode === 'local' ? '0x7a69' : '0xaa36a7';
    window.walletCalls = [];
    window.ethereum = {request: async args => {
      window.walletCalls.push(args);
      if (args.method === 'eth_chainId') return chain;
      if (args.method === 'wallet_switchEthereumChain') {
        if (mode === 'refused' || mode === 'unknown') {
          throw Object.assign(new Error('Switch refused'), {code:mode === 'refused' ? 4001 : 4902});
        }
        if (mode !== 'unchanged') {
          chain = args.params[0].chainId;
          events.dispatchEvent(new Event('chainChanged'));
        }
        return null;
      }
      return window.claimpayTestRpc(args);
    },
      on: (event, listener) => events.addEventListener(event, listener),
      removeListener: (event, listener) => events.removeEventListener(event, listener)};
  }, mode);
  await page.goto(url);
  await page.getByTestId('connect-wallet').click();
  const failure = {refused:/refusée/i,unknown:/Ajoutez Anvil/i,unchanged:/Sélectionnez le réseau/i}[mode];
  if (failure) await page.getByTestId('error').filter({hasText:failure}).waitFor();
  else await page.getByTestId('wallet-account').waitFor();
  const calls = await page.evaluate(() => window.walletCalls);
  assert.deepEqual(calls.filter(c => c.method === 'wallet_switchEthereumChain').map(c => c.params),
    mode === 'local' ? [] : [[{chainId:'0x7a69'}]]);
  assert.equal(calls.some(c => c.method === 'eth_sendTransaction'), false);
  assert.equal(calls.some(c => c.method === 'eth_requestAccounts'), !failure);
  if (mode === 'switch') {
    const sequence = calls.map(c => c.method);
    assert.deepEqual(sequence.slice(0,4), ['eth_chainId','wallet_switchEthereumChain','eth_chainId','eth_requestAccounts']);
  }
  return page;
}
async function status(page, id, value) {
  await page.getByTestId(id).filter({hasText:value}).waitFor();
}
async function loadAgreement(page,id) {
  await page.getByTestId('agreement-id').fill(id.toString());
  await page.getByTestId('load-agreement').click();
  await page.getByTestId('loaded-agreement-id').waitFor();
}
try {
  browser = await chromium.launch({headless:true, executablePath: process.env.CHROME_BIN || undefined});
  for (const mode of ['refused','unknown','unchanged']) await (await openWallet(client, mode)).close();
  const c = await openWallet(client,'switch');
  await c.getByTestId('provider-address').fill(provider);
  await c.getByTestId('milestone-description').fill('Maquette de démonstration');
  await c.getByTestId('milestone-amount').fill('100');
  await c.getByTestId('authorize-token').click();
  // Le bouton suivant doit rester inactif jusqu’à la confirmation ERC-20.
  await c.waitForFunction(() => !document.querySelector('[data-testid="create-agreement"]')?.disabled && !!document.querySelector('[data-testid="create-agreement"]'));
  assert.equal(await token.allowance(client,cfg.claimPayAddress), amount);
  assert.equal(await token.balanceOf(cfg.claimPayAddress), before[2]);
  await c.getByTestId('create-agreement').click();
  await status(c,'milestone-status-0',/En attente/i);
  const id = await claim.agreementCount();
  assert.equal(id, originalCount+1n);
  assert.equal(await token.balanceOf(cfg.claimPayAddress), before[2]+amount);
  assert.equal(await token.balanceOf(client), before[0]-amount);
  const p = await openWallet(provider);
  await loadAgreement(p,id);
  await p.getByTestId('submit-milestone-0').click();
  await status(p,'milestone-status-0',/Soumis/i);
  assert.equal(await token.balanceOf(provider),before[1]);
  await loadAgreement(c,id);
  await c.getByTestId('approve-milestone-0').click();
  await status(c,'milestone-status-0',/Payé/i);
  await status(c,'agreement-status',/Terminé/i);
  const [, , milestoneStatus] = await claim.getMilestone(id,0);
  const [, , , agreementStatus] = await claim.getAgreement(id);
  assert.equal(milestoneStatus,3n);
  assert.equal(agreementStatus,1n);
  assert.equal(await token.balanceOf(provider),before[1]+amount);
  assert.equal(await token.balanceOf(cfg.claimPayAddress),before[2]);
  assert.equal(await token.balanceOf(client),before[0]-amount);
  assert.deepEqual(writes.map(([a,to])=>[a,to]), [[client,cfg.tokenAddress],[client,cfg.claimPayAddress],[provider,cfg.claimPayAddress],[client,cfg.claimPayAddress]].map(pair=>pair.map(lower)));
  assert.deepEqual(errors,[]);
  console.log('E2E PASS | 4 transactions via Chromium | 100 mUSDC déposés puis reçus par le prestataire | Paid / Completed');
} finally {
  if (browser) await browser.close();
  await new Promise(ok=>server.close(ok));
  rpc.destroy();
}
