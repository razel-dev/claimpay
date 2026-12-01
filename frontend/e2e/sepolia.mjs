// Teste le vrai bundle Sepolia avec un portefeuille simulé ; aucun accès RPC externe.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { chromium } from 'playwright-core';
import { id } from 'ethers';

const root = new URL('../dist/claimpay-sepolia/browser/', import.meta.url);
const claim = '0x7224482e7c3a29b48bce7e57adea2ff5fdebf4c0';
const token = '0xc60eb629bd7796388acb32dee34b746095a900a3';
const account = '0x1111111111111111111111111111111111111111';
const selector = id('paymentToken()').slice(0, 10);
const browser = await chromium.launch({executablePath: process.env.CHROME_BIN || undefined});
try {
  for (const scenario of ['connexion', 'mauvais jeton', 'réseau inchangé']) {
    const page = await browser.newPage();
    const calls = [];
    let chain = '0x7a69';
    await page.route('**/*', async route => {
      const {origin, pathname} = new URL(route.request().url());
      assert.equal(origin, 'http://claimpay.test');
      const file = pathname === '/' ? 'index.html' : pathname.slice(1);
      if (!/^[\w.-]+\.(html|js|css)$/.test(file)) return route.abort();
      const contentType = file.endsWith('.js') ? 'text/javascript' : file.endsWith('.css') ? 'text/css' : 'text/html';
      await route.fulfill({body: await readFile(new URL(file, root)), contentType});
    });
    await page.exposeFunction('walletRpc', async ({method, params = []}) => {
      calls.push(method);
      if (method === 'eth_chainId') return chain;
      if (method === 'wallet_switchEthereumChain') {
        assert.deepEqual(params, [{chainId: '0xaa36a7'}]);
        if (scenario !== 'réseau inchangé') chain = params[0].chainId;
        return null;
      }
      if (method === 'eth_accounts' || method === 'eth_requestAccounts') return [account];
      if (method === 'eth_getCode') {
        assert.ok([claim, token].includes(params[0].toLowerCase()));
        return '0x6000';
      }
      if (method === 'eth_call') {
        const {to, data} = params[0];
        let value;
        if (to.toLowerCase() === claim && data === selector) value = scenario === 'mauvais jeton' ? account : token;
        else if (to.toLowerCase() === token && data === '0x313ce567') value = '0x6';
        else if (to.toLowerCase() === token && data.startsWith('0xdd62ed3e')) value = '0x0';
        else throw Error('Lecture inattendue : ' + data);
        return '0x' + value.slice(2).padStart(64, '0');
      }
      throw Error('Appel non autorisé : ' + method);
    });
    await page.addInitScript(() => { window.ethereum = {request: args => window.walletRpc(args), on() {}}; });
    await page.goto('http://claimpay.test');
    await page.getByText('Démonstration Sepolia', {exact:true}).waitFor();
    await page.getByTestId('connect-wallet').click();
    if (scenario === 'connexion') await page.getByTestId('allowance').waitFor();
    else await page.getByTestId('error').filter({hasText: scenario === 'mauvais jeton' ? /jeton déclaré/ : /Sélectionnez le réseau Sepolia/}).waitFor();
    assert.equal(calls.includes('eth_requestAccounts'), scenario !== 'réseau inchangé');
    assert.ok(!calls.includes('eth_sendTransaction'));
    console.log('Sepolia : ' + scenario + ' OK');
    await page.close();
  }
} finally {
  await browser.close();
}
