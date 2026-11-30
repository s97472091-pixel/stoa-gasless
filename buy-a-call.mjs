#!/usr/bin/env node
/**
 * Buy one paid Stoa agent service call and pay for it gaslessly in USDG (EIP-3009).
 *
 *   1. GET /api/v1/services           -> the listing (endpoint, price, seller)
 *   2. GET <resource>                 -> 402 with the x402 `accepts` entry
 *   3. sign EIP-712 TransferWithAuthorization: no gas, no transaction
 *   4. USDG.transferWithAuthorization -> a runner or relayer submits it and pays the gas
 *   5. GET <resource> + X-Stoa-Pay    -> the seller checks the payment and serves
 *
 * Dry run unless SEND=1.
 *
 *   node buy-a-call.mjs        # parse and sign, nothing is sent or paid
 *   SEND=1 node buy-a-call.mjs # real payment, irreversible
 *
 * Env: PRIVATE_KEY, RESOURCE_URL, SERVICE_ID, RPC_URL, SEND.
 */
import {
  createPublicClient,
  createWalletClient,
  defineChain,
  encodeFunctionData,
  erc20Abi,
  formatUnits,
  http,
  parseAbi,
  parseSignature,
} from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";

try {
  process.loadEnvFile(".env"); // optional; never commit .env
} catch {
  /* no .env */
}

const env = process.env;
const STOA = "https://stoadex.com";
const SERVICE_ID = env.SERVICE_ID ?? "ed1bd215";
const RPC_URL = env.RPC_URL ?? "https://rpc.mainnet.chain.robinhood.com";
const CHAIN_ID = 4663;
const NETWORK = `eip155:${CHAIN_ID}`;
const SEND = env.SEND === "1";

const TTL_SECONDS = 600; // the 402 allows at most one hour
const POLLS = 6; // the seller's verifier reads the chain and can lag behind the receipt
const POLL_MS = 10_000;
const TIMEOUT_MS = 20_000;

// EIP-3009: a wrong domain, or a `from` that did not sign, reverts with this selector.
const INVALID_SIGNATURE = "0x8baa579f";

const chain = defineChain({
  id: CHAIN_ID,
  name: "Robinhood Chain",
  nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
  rpcUrls: { default: { http: [RPC_URL] } },
  blockExplorers: { default: { name: "Blockscout", url: "https://robinhoodchain.blockscout.com" } },
});

const client = createPublicClient({ chain, transport: http(RPC_URL) });

const TRANSFER_ABI = parseAbi([
  "function transferWithAuthorization(address from, address to, uint256 value, uint256 validAfter, uint256 validBefore, bytes32 nonce, uint8 v, bytes32 r, bytes32 s)",
]);

const step = (n, msg) => console.log(`\n[${n}] ${msg}`);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function request(url, headers) {
  const res = await fetch(url, { headers, signal: AbortSignal.timeout(TIMEOUT_MS) });
  const text = await res.text();
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    body = text;
  }
  return { status: res.status, body };
}

async function findService() {
  const { status, body } = await request(`${STOA}/api/v1/services`);
  if (status !== 200) throw new Error(`listing failed: HTTP ${status}`);
  const services = Array.isArray(body?.services) ? body.services : [];
  const service = services.find((s) => s.id === SERVICE_ID);
  if (!service) {
    throw new Error(`no service ${SERVICE_ID} in the listing (have: ${services.map((s) => s.id).join(", ") || "none"})`);
  }
  return service;
}

/** The 402 carries everything the payment needs: token, price, nonce and the header to send after it. */
async function readOffer(resourceUrl) {
  const { status, body } = await request(resourceUrl);
  if (status === 400) {
    throw new Error(`HTTP 400: ${JSON.stringify(body)} — this endpoint takes query parameters; set RESOURCE_URL`);
  }
  if (status !== 402) {
    throw new Error(`expected HTTP 402, got ${status}: ${JSON.stringify(body).slice(0, 300)}`);
  }
  const accepts = Array.isArray(body?.accepts) ? body.accepts : [];
  const accept = accepts.find((a) => a.network === NETWORK && a.sign?.message);
  if (!accept) {
    const offered = accepts.map((a) => a.network).join(", ") || "none";
    throw new Error(`no EIP-3009 offer for ${NETWORK} in this 402 (offered: ${offered})`);
  }
  const header = accept.header?.["X-Stoa-Pay"];
  if (!header) throw new Error("the 402 did not carry the X-Stoa-Pay header to send after paying");
  return { accept, header };
}

function typedDataFor(accept, payer) {
  const { domain, message } = accept.sign;
  return {
    domain: {
      name: domain.name,
      version: domain.version,
      chainId: Number(domain.chainId),
      verifyingContract: domain.verifyingContract,
    },
    types: {
      TransferWithAuthorization: [
        { name: "from", type: "address" },
        { name: "to", type: "address" },
        { name: "value", type: "uint256" },
        { name: "validAfter", type: "uint256" },
        { name: "validBefore", type: "uint256" },
        { name: "nonce", type: "bytes32" },
      ],
    },
    primaryType: "TransferWithAuthorization",
    message: {
      from: payer,
      to: message.to,
      value: BigInt(message.value),
      validAfter: BigInt(message.validAfter ?? 0),
      validBefore: BigInt(Math.floor(Date.now() / 1000) + TTL_SECONDS),
      nonce: message.nonce,
    },
  };
}

/** The 402 writes the header with a placeholder where the payer address goes. */
function headerFor(template, payer) {
  const header = template.replace(/<payer[^>]*>/gi, payer);
  if (header.includes("<")) throw new Error(`cannot fill in the payment header: ${template}`);
  return header;
}

/** Run the transfer as eth_call: no gas, and a wrong domain or signer is caught here instead of on-chain. */
async function preflight(asset, message, v, r, s) {
  const data = encodeFunctionData({
    abi: TRANSFER_ABI,
    functionName: "transferWithAuthorization",
    args: [message.from, message.to, message.value, message.validAfter, message.validBefore, message.nonce, Number(v), r, s],
  });
  try {
    await client.call({ to: asset, data });
    return "the token accepts the signature and the transfer would go through";
  } catch (err) {
    const revert = err?.cause?.data ?? err?.cause?.cause?.data ?? err?.data ?? null;
    if (typeof revert === "string" && revert.slice(0, 10) === INVALID_SIGNATURE) {
      throw new Error("the token rejected the signature (InvalidSignature): wrong EIP-712 domain or signer");
    }
    return `the token accepts the signature; it reverts later with ${revert ?? "an unreadable reason"} (balance or nonce)`;
  }
}

async function main() {
  const key = env.PRIVATE_KEY?.trim();
  if (key && !/^0x[0-9a-fA-F]{64}$/.test(key)) throw new Error("PRIVATE_KEY must be 0x and 64 hex digits");
  const account = key ? privateKeyToAccount(key) : privateKeyToAccount(generatePrivateKey());
  const payer = account.address;

  // The payer only signs. With SUBMITTER_KEY set, a separately funded wallet sends the
  // transaction and pays the gas: that is what makes the payment gasless for the payer.
  const submitterKey = env.SUBMITTER_KEY?.trim();
  if (submitterKey && !/^0x[0-9a-fA-F]{64}$/.test(submitterKey)) {
    throw new Error("SUBMITTER_KEY must be 0x and 64 hex digits");
  }
  const submitter = submitterKey ? privateKeyToAccount(submitterKey) : account;

  console.log(`mode       ${SEND ? "SEND: real, irreversible payment" : "dry run: nothing is sent"}`);
  console.log(`payer      ${payer}${key ? "" : " (throwaway key, dry run only)"} signs the authorization`);
  console.log(`submitter  ${submitter.address} pays the gas${submitterKey ? " (relayer)" : " (same wallet as the payer)"}`);

  step(1, `listing ${STOA}/api/v1/services`);
  const service = await findService();
  const resourceUrl = env.RESOURCE_URL ?? service.endpoint;
  console.log(`  service   ${service.name} (${service.id})`);
  console.log(`  price     ${service.price} USDG to ${service.wallet}`);

  step(2, `GET ${resourceUrl}`);
  const { accept, header } = await readOffer(resourceUrl);
  const decimals = await client.readContract({ address: accept.asset, abi: erc20Abi, functionName: "decimals" });
  const value = BigInt(accept.sign.message.value);
  const headerValue = headerFor(header, payer);
  console.log(`  asset     ${accept.asset} (${decimals} decimals)`);
  console.log(`  to        ${accept.sign.message.to}`);
  console.log(`  value     ${value} atomic units, ${formatUnits(value, decimals)} USDG`);
  console.log(`  nonce     ${accept.sign.message.nonce}`);
  console.log(`  header    ${headerValue}`);

  step(3, "EIP-712 TransferWithAuthorization");
  const typedData = typedDataFor(accept, payer);
  console.log(`  domain    ${JSON.stringify(typedData.domain)}`);
  console.log(`  message   ${JSON.stringify(typedData.message, (_, x) => (typeof x === "bigint" ? x.toString() : x))}`);
  const signature = await account.signTypedData(typedData);
  const { r, s, v } = parseSignature(signature);
  console.log(`  signature ${signature}`);
  console.log(`  preflight ${await preflight(accept.asset, typedData.message, v, r, s)}`);

  const [balance, gasPrice] = await Promise.all([
    client.readContract({ address: accept.asset, abi: erc20Abi, functionName: "balanceOf", args: [payer] }),
    client.getBalance({ address: submitter.address }),
  ]);
  console.log(
    `  balances  ${formatUnits(balance, decimals)} USDG on the payer, ${formatUnits(gasPrice, 18)} ETH for gas on the submitter`,
  );

  if (!SEND) {
    console.log("\nDry run done: the offer was parsed, signed and preflighted. Nothing was sent or paid.");
    console.log("SEND=1 node buy-a-call.mjs pays it for real.");
    return;
  }
  if (balance < value) {
    throw new Error(`need ${formatUnits(value, decimals)} USDG on chain ${CHAIN_ID}, have ${formatUnits(balance, decimals)}`);
  }
  if (gasPrice === 0n) {
    throw new Error(`the submitter ${submitter.address} needs a little ETH on chain ${CHAIN_ID} to send the transaction`);
  }

  step(4, "USDG.transferWithAuthorization");
  const wallet = createWalletClient({ account: submitter, chain, transport: http(RPC_URL) });
  const txHash = await wallet.writeContract({
    address: accept.asset,
    abi: TRANSFER_ABI,
    functionName: "transferWithAuthorization",
    args: [
      typedData.message.from,
      typedData.message.to,
      typedData.message.value,
      typedData.message.validAfter,
      typedData.message.validBefore,
      typedData.message.nonce,
      Number(v),
      r,
      s,
    ],
  });
  console.log(`  tx        ${txHash}`);
  console.log(`  explorer  https://robinhoodchain.blockscout.com/tx/${txHash}`);
  await client
    .waitForTransactionReceipt({ hash: txHash, timeout: 120_000 })
    .then((receipt) => console.log(`  receipt   status=${receipt.status} block=${receipt.blockNumber}`))
    .catch(() => console.log("  receipt   not confirmed yet; asking the seller anyway"));

  step(5, "GET the service with X-Stoa-Pay");
  // Same header, same nonce. Re-reading the 402 now would mint a new nonce and orphan this payment.
  let result;
  for (let attempt = 1; attempt <= POLLS; attempt++) {
    result = await request(resourceUrl, { "X-Stoa-Pay": headerValue });
    const why = result.body?.why ? ` (${result.body.why})` : "";
    console.log(`  attempt ${attempt}: HTTP ${result.status}${why}`);
    if (result.status !== 402) break;
    if (attempt < POLLS) await sleep(POLL_MS);
  }
  console.log(`\n${typeof result.body === "string" ? result.body.slice(0, 2000) : JSON.stringify(result.body, null, 2)}`);

  if (result.status >= 200 && result.status < 300) {
    console.log("\nDone: one paid Stoa agent service call, paid with a USDG signature.");
  } else if (result.status === 409 || JSON.stringify(result.body ?? "").includes("used")) {
    console.log("\nThe seller says this payment was already used: the call was served, this is the retry.");
  } else {
    console.log(`\nThe payment was sent but the service answered HTTP ${result.status}.`);
    console.log("Hand in the tx hash and this response: a failing step reported with its error counts too.");
  }
  console.log(`Tx to hand in: https://robinhoodchain.blockscout.com/tx/${txHash}`);
}

main().catch((err) => {
  console.error(`\nerror: ${err.message}`);
  process.exitCode = 1;
});
