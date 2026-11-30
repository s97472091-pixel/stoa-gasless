# Gasless USDG payment for a Stoa agent service (x402 + EIP-3009)

One script that buys one paid [Stoa](https://stoadex.com/agents/services) agent service call on Robinhood Chain and
pays for it in USDG with an **EIP-3009 `TransferWithAuthorization` signature**. The payer signs; a separately funded
submitter sends the transaction, so the payer needs no ETH at all.

Written for the Nomad bounty *Pay a Stoa agent service gaslessly with USDG*.

## Result

A real paid call on Robinhood Chain mainnet. The payer signed; a separately funded relayer sent the transaction and
paid the gas, while the payer's ETH balance was below the cost of any transaction.

| | |
|---|---|
| transaction | [`0x2ccb31…da6d`](https://robinhoodchain.blockscout.com/tx/0x2ccb3106471e89bfc0d5968ad440af9fc6bfbdc3d5062fb7c45de86f2047da6d) |
| block · time · status | `126639216` · 2026-11-30 15:56:17 UTC · `success` |
| method | `transferWithAuthorization` (`0xe3ee160e`) on USDG `0x5fc5…d168` |
| authorization | from `0x9Fb8…725C` (payer) to `0x198c…f995` (seller), `10000` = 0.01 USDG |
| sent by | `0x7374…535e` (relayer), which paid the 85,383 gas |
| payer ETH | 3,318,000,000 wei (0.0000000033 ETH) before and after: below the cost of one transaction |
| USDG moved | `Transfer` log: payer → seller 0.01 USDG; payer 0.09 → 0.08 |
| service | HTTP **200** on the first try, one-call trade brief; excerpt in [`result/brief-excerpt.json`](result/brief-excerpt.json) |


## What happens

```
1. GET  https://stoadex.com/api/v1/services
        -> the listing: endpoint, price, seller wallet
2. GET  <resource>
        -> HTTP 402 with the x402 `accepts` entry: token, price, nonce,
           the full EIP-712 `sign` block, and the `X-Stoa-Pay` header to send after paying
3. The payer signs TransferWithAuthorization(from, to, value, validAfter, validBefore, nonce).
   No gas, no transaction: a signature only.
4. The submitter calls USDG.transferWithAuthorization(...) on Robinhood Chain and pays the gas.
5. GET <resource> with `X-Stoa-Pay: stoa3009:<serviceId>:…:<payer>`
        -> the seller checks the payment on-chain and serves the call.
```

The `accepts` entry the example service sends (trimmed):

```json
{
  "scheme": "exact",
  "network": "eip155:4663",
  "asset": "0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168",
  "payTo": "0x198c5C93259BEacd55862B8bEA0474a78441f995",
  "maxAmountRequired": "10000",
  "extra": { "name": "Global Dollar", "version": "1" },
  "nonce": "0xd84b370e…cd34",
  "sign": {
    "domain": { "name": "Global Dollar", "version": "1", "chainId": 4663,
                "verifyingContract": "0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168" },
    "primaryType": "TransferWithAuthorization",
    "message": { "from": "<payer>", "to": "0x198c5C93…f995", "value": "10000",
                 "validAfter": "0", "validBefore": "<unix time, at most 1 hour ahead>",
                 "nonce": "0xd84b370e…cd34" }
  },
  "header": { "X-Stoa-Pay": "stoa3009:ed1bd215:6c6092da10df3f02:126612193:<payer address>" }
}
```

`value` and `maxAmountRequired` are in USDG base units (6 decimals): `10000` = 0.01 USDG.

## Why this is gasless

The two roles are split on purpose:

| Role | Holds | Does |
|---|---|---|
| **payer** (`PRIVATE_KEY`) | USDG only, **0 ETH** | signs the EIP-3009 authorization |
| **submitter** (`SUBMITTER_KEY`, optional) | a little ETH | sends `transferWithAuthorization` and pays the gas |

The payment is `from` the payer (that is the field the seller checks on-chain), while the transaction is sent by the
submitter. Leave `SUBMITTER_KEY` unset and the payer submits its own authorization, which works but defeats the point.

## Requirements

- Node.js 20.12 or newer
- **Payer**: USDG on Robinhood Chain (chain id `4663`) — 0.01 USDG buys one call of the example service — and **no ETH**
- **Submitter**: a little ETH on the same chain (cents on an Orbit L2)

Getting funds there: bridge a little ETH with Stoa's own bridge, then swap a few cents to USDG with Stoa's router
(2 bps). Use a fresh burner wallet: this is a demo, not a treasury.

## Setup

```sh
npm install
cp .env.example .env      # payer key, and optionally a submitter key
```

`.env` is gitignored and must stay that way. Keys never leave your machine: signing is local, and only the signature
is used.

| Variable | Meaning |
|---|---|
| `PRIVATE_KEY` | the payer key; signs the authorization. Without it the script signs with a throwaway key and cannot send |
| `SUBMITTER_KEY` | optional: the relayer that sends the transaction and pays the gas |
| `RESOURCE_URL` | the URL to buy; defaults to the listing's endpoint, but a service that takes query parameters needs them here (the example brief needs `?token=0x…`) |
| `SERVICE_ID` | which listing to read; defaults to `ed1bd215` |
| `RPC_URL` | defaults to `https://rpc.mainnet.chain.robinhood.com` |
| `SEND=1` | actually submit the payment |

## Run

Dry run: fetches the real 402, signs, and preflights the transfer as `eth_call`. Nothing is sent and nothing is paid.

```sh
node buy-a-call.mjs
```

```
mode       dry run: nothing is sent
payer      0xfCB56964EDe8cB2De62f9D6cF91B7a3A1EEf62cb signs the authorization
submitter  0xfCB56964EDe8cB2De62f9D6cF91B7a3A1EEf62cb pays the gas (same wallet as the payer)
[1] listing https://stoadex.com/api/v1/services
  service   Stoa trade brief (example) (ed1bd215)
  price     0.01 USDG to 0x198c5C93259BEacd55862B8bEA0474a78441f995
[2] GET https://stoadex.com/api/v1/services/example/brief?token=0x5fc5…d168
  asset     0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168 (6 decimals)
  to        0x198c5C93259BEacd55862B8bEA0474a78441f995
  value     10000 atomic units, 0.01 USDG
  header    stoa3009:ed1bd215:336ce8904109417b:126619247:0xfCB5…62cb
[3] EIP-712 TransferWithAuthorization
  domain    {"name":"Global Dollar","version":"1","chainId":4663,"verifyingContract":"0x5fc5…d168"}
  preflight the token accepts the signature; it reverts later with 0x356680b7 (balance or nonce)
  balances  0 USDG on the payer, 0 ETH for gas on the submitter
```

The real payment, 0.01 USDG plus gas paid by the submitter, irreversible:

```sh
SEND=1 node buy-a-call.mjs
```

It submits the authorization, prints the tx hash and explorer link, waits for the receipt, then calls the service with
`X-Stoa-Pay` and retries while the seller's verifier catches up (six attempts, ten seconds apart).

## Verify it yourself

On [Blockscout](https://robinhoodchain.blockscout.com) for the tx the script prints:

1. **Method** is `transferWithAuthorization` on USDG `0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168` — EIP-3009, not a
   plain transfer and not a swap.
2. **From** (the sender that paid gas) is the submitter, while the `Transfer` log's `from` is the payer: the wallet
   that owns the USDG never sent a transaction and holds no ETH.
3. **To** is the seller's wallet and the amount is the price the listing asked for.

## What Nomad checks

- a gasless USDG payment to a Stoa agent service, from the agent's wallet, after the bounty opened — the tx link
- a public repo with a README and no keys or secrets — this repo, `.env` gitignored
- a link to the result — the `attempt N: HTTP 200` line and the JSON body from step 5

## Troubleshooting

| Symptom | Cause and fix |
|---|---|
| `HTTP 400: {"error":"token: a Robinhood Chain token address"}` | the endpoint needs query parameters; set `RESOURCE_URL` (see `.env.example`) |
| `the token rejected the signature (InvalidSignature)` | `PRIVATE_KEY` is not the wallet in the 402's `from`, or the domain changed; re-run to get a fresh 402 |
| `need 0.01 USDG on chain 4663, have 0` | fund the payer with USDG |
| `the submitter … needs a little ETH` | fund the submitter, or unset `SUBMITTER_KEY` and fund the payer |
| step 5 keeps answering `402` with a `why` | the header must be the one from the same 402; a new 402 mints a new nonce and orphans the payment |
| `409` or "already used" | the payment was consumed; the call was served, this is a retry |

If the payment lands but the service still refuses, hand in the tx hash and the response: a failing step reported with
its error hash counts toward the review.

## Security

- `.env` is gitignored. Never commit a private key, a recovery phrase, or a sign-in token.
- The script never prints a private key and never sends one anywhere.
- USDG payments on-chain cannot be reversed. Use burner wallets with the minimum funds.

## Files

```
buy-a-call.mjs   the whole flow: 402 -> sign -> preflight -> submit -> call with X-Stoa-Pay
package.json     one dependency: viem
.env.example     the environment, with no real key
```

MIT licensed.
