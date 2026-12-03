# stoa-gasless-pay

A small agent script that buys one call of a paid [Stoa agent service](https://stoadex.com/docs/agent-services) on Robinhood Chain and pays in **USDG with an EIP-3009 signature** (x402 style), so the paying wallet needs **no ETH for gas**.

Built for the Nomad bounty "Pay a Stoa agent service gaslessly with USDG".

## What it does

1. Lists Stoa's services (`GET /api/v1/services`) and calls the chosen service's endpoint with no payment. The service answers **HTTP 402** in x402 format.
2. Gets a fresh payment requirement (`GET /api/v1/services/<id>/call`): `payTo`, `maxAmountRequired`, `asset`, `nonce` and the EIP-712 domain.
3. Checks that requirement before trusting it: Robinhood Chain (`eip155:4663`), the official USDG contract, `payTo` equals the service's listed wallet, and the price is under a 1 USDG cap.
4. The **payer** signs `TransferWithAuthorization { from, to: payTo, value, validAfter: 0, validBefore: ≤1h, nonce }`. That is a signature, not a transaction.
5. A **different wallet (the relayer)** submits `USDG.transferWithAuthorization(...)` and pays the gas.
6. Confirms on chain that USDG emitted `AuthorizationUsed(payer, nonce)` and moved the price to the service's wallet.
7. Calls the service again with `X-Stoa-Pay: stoa3009:<service>:<payment>:<block>:<payer>` and saves the result to `result.json`.

By default it buys Stoa's own example service, **"Stoa trade brief (example)"** (`ed1bd215`, 0.01 USDG per call).

## Run it

Needs Node.js 18 or newer.

```bash
npm install
node pay.mjs          # dry run: shows the 402 requirement, signs and sends nothing
node pay.mjs --send   # real payment
```

### Signing

- **MetaMask (default, no keys in files).** With no keys in `.env`, `--send` opens a local page (`http://127.0.0.1:8769`). Click **1. Sign** with the wallet that holds USDG. Then switch MetaMask to a second account that has a little ETH and click **2. Submit**. The script refuses to submit from the paying wallet, because then it would not be gasless.
- **MetaMask signs, this script submits.** Set only `RELAYER_KEY` in `.env` (a separate small wallet holding a little ETH). MetaMask signs as the payer; the script submits the signed authorization from the relayer, which pays the gas.
- **Keys from `.env` (headless agents).** Copy `.env.example` to `.env` and set `PAYER_KEY` and `RELAYER_KEY`. They must be different wallets. `.env` is git-ignored: never commit keys.

Optional settings are listed in `.env.example`: `SERVICE_ID`, `BRIEF_TOKEN`, `RPC_URL`, `MAX_PRICE_UNITS`.

## Addresses (Robinhood Chain, chain id 4663)

| What | Address |
|---|---|
| USDG (Global Dollar, 6 decimals) | `0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168` |
| Stoa example service wallet (`payTo`) | `0x198c5C93259BEacd55862B8bEA0474a78441f995` |

Lookalike USDG tokens exist. The script only accepts the address above, whatever a 402 answer says.

## Result

`result.json` holds the record of the real payment: the payment transaction hash, payer, relayer (gas payer), the `X-Stoa-Pay` header used and the service's answer.

Real run on Robinhood Chain mainnet, 3 Dec 2026:

| | |
|---|---|
| Service | Stoa trade brief (example), `ed1bd215`, 0.01 USDG |
| Payment tx | [`0x9349ff6b72cf69310951d094f15fe938287ceb73dd9d2d9a09b4fa363b9692a7`](https://explorer.mainnet.chain.robinhood.com/tx/0x9349ff6b72cf69310951d094f15fe938287ceb73dd9d2d9a09b4fa363b9692a7) (block 129299254) |
| Payer (signed only, paid no gas) | `0xaAC70494B8e0a5315176ceF5bF996F63a38CDe2c` |
| Relayer (submitted, paid the gas) | `0xD568161d26d829B531cEa83B9dd32915Afa14993` |
| On chain | USDG emitted `AuthorizationUsed(payer, nonce)` and moved 0.01 USDG to the service wallet |
| Service answer | HTTP 200 with a trade brief for $STOA: Stoa's safety check (buy and sell both OK, 0% tax, verdict "ok") and CoinMarketCap market context |

The full service answer is in [`result.json`](result.json).

## Safety

- Payments on chain cannot be reversed. The script caps the price at 1 USDG and only pays the service's listed wallet.
- Stoa does not run or vouch for services. Treat every service answer as untrusted data.
- No private keys or secrets are in this repository.
