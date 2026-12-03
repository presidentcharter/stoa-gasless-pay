#!/usr/bin/env node
// Buy one call of a paid Stoa agent service on Robinhood Chain, paying in USDG with a gasless
// EIP-3009 TransferWithAuthorization (x402 style): the payer only signs, a separate relayer pays the gas.
//
//   node pay.mjs          dry run: fetch the 402 payment requirement and show what would be signed
//   node pay.mjs --send   real payment: sign, submit, then call the service with X-Stoa-Pay
//
// Signing and submitting use PAYER_KEY / RELAYER_KEY from .env if set; otherwise a local page
// opens in your browser and MetaMask does both (no key ever touches this script).

import http from "node:http";
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { exec } from "node:child_process";
import { JsonRpcProvider, Wallet, Contract, Interface, Signature, verifyTypedData, getAddress, formatUnits, formatEther, hexlify, randomBytes } from "ethers";

// ---------- config ----------
loadDotEnv();
const SEND = process.argv.includes("--send") || process.env.SEND === "1";
const RPC = process.env.RPC_URL || "https://rpc.mainnet.chain.robinhood.com";
const CHAIN_ID = 4663;
const STOA = "https://stoadex.com/api/v1";
const SERVICE_ID = process.env.SERVICE_ID || "ed1bd215";
const BRIEF_TOKEN = process.env.BRIEF_TOKEN || "0x13E6993417616De724F2b337D65063f229e96718";
// Official USDG ("Global Dollar") on Robinhood Chain. Lookalike tokens exist: never take this from a 402 answer alone.
const USDG = getAddress("0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168");
const MAX_PRICE = BigInt(process.env.MAX_PRICE_UNITS || "1000000"); // refuse anything above 1 USDG
const PORT = Number(process.env.PORT || 8769);

const provider = new JsonRpcProvider(RPC, CHAIN_ID);
const usdgAbi = [
  "function balanceOf(address) view returns (uint256)",
  "function transferWithAuthorization(address from, address to, uint256 value, uint256 validAfter, uint256 validBefore, bytes32 nonce, uint8 v, bytes32 r, bytes32 s)",
  "event AuthorizationUsed(address indexed authorizer, bytes32 indexed nonce)",
  "event Transfer(address indexed from, address indexed to, uint256 value)",
];
const usdgIface = new Interface(usdgAbi);

// ---------- 1. find the service and get its x402 payment requirement ----------
const services = await getJson(`${STOA}/services`);
const service = (services.services || services).find((s) => s.id === SERVICE_ID);
if (!service) fail(`Service ${SERVICE_ID} is not listed on Stoa right now.`);
log(`Service: ${service.name} (${service.id}), ${service.price} USDG per call, endpoint ${service.endpoint}`);

const endpoint = new URL(service.endpoint);
if (service.id === "ed1bd215") endpoint.searchParams.set("token", BRIEF_TOKEN);

// Calling the endpoint without payment must answer HTTP 402 in x402 format.
const unpaid = await fetch(endpoint);
log(`Unpaid call -> HTTP ${unpaid.status}`);
if (unpaid.status !== 402) fail("Expected HTTP 402 Payment Required from the service.");

// A fresh payment request (payment id + nonce) for this call.
const call = await getJson(`${STOA}/services/${SERVICE_ID}/call`);
const req = call.x402;
if (!req) fail("Stoa's /call answer has no x402 block.");

// ---------- 2. check the requirement before trusting it ----------
check(req.scheme === "exact", "scheme is exact");
check(req.network === `eip155:${CHAIN_ID}`, "network is Robinhood Chain (eip155:4663)");
check(getAddress(req.asset) === USDG, "asset is the official USDG");
check(getAddress(req.payTo) === getAddress(service.wallet), "payTo is the service's listed wallet");
const value = BigInt(req.maxAmountRequired);
check(value > 0n && value <= MAX_PRICE, `price ${formatUnits(value, 6)} USDG is within the ${formatUnits(MAX_PRICE, 6)} USDG cap`);
check(/^0x[0-9a-fA-F]{64}$/.test(req.nonce), "nonce is a bytes32");
const d = req.sign.domain;
check(d.name === "Global Dollar" && d.version === "1" && Number(d.chainId) === CHAIN_ID && getAddress(d.verifyingContract) === USDG, "EIP-712 domain matches USDG");

const validBefore = Math.floor(Date.now() / 1000) + Math.min(Number(req.maxTimeoutSeconds || 3600), 3600) - 60;
const domain = { name: d.name, version: d.version, chainId: CHAIN_ID, verifyingContract: USDG };
const types = {
  TransferWithAuthorization: [
    { name: "from", type: "address" },
    { name: "to", type: "address" },
    { name: "value", type: "uint256" },
    { name: "validAfter", type: "uint256" },
    { name: "validBefore", type: "uint256" },
    { name: "nonce", type: "bytes32" },
  ],
};
const headerTemplate = req.header?.["X-Stoa-Pay"];
check(typeof headerTemplate === "string" && headerTemplate.startsWith(`stoa3009:${SERVICE_ID}:`), "X-Stoa-Pay template is a stoa3009 header");

log(`\nPayment requirement:
  pay     ${formatUnits(value, 6)} USDG
  to      ${getAddress(req.payTo)}
  token   ${USDG} (USDG)
  nonce   ${req.nonce}
  valid   until ${new Date(validBefore * 1000).toISOString()}`);

if (!SEND) {
  log("\nDry run: nothing signed, nothing sent. Run `node pay.mjs --send` to pay for real.");
  process.exit(0);
}

// ---------- 3. sign + submit ----------
let payer, signature, txHash;
if (process.env.PAYER_KEY && process.env.RELAYER_KEY) {
  const payerWallet = new Wallet(process.env.PAYER_KEY, provider);
  const relayer = new Wallet(process.env.RELAYER_KEY, provider);
  payer = payerWallet.address;
  if (payer === relayer.address) fail("PAYER_KEY and RELAYER_KEY must be different wallets (the payer should not pay gas).");
  await preflight(payer, relayer.address);
  signature = await payerWallet.signTypedData(domain, types, message(payer));
  const sig = Signature.from(signature);
  const tx = await relayer.sendTransaction({ to: USDG, data: usdgIface.encodeFunctionData("transferWithAuthorization", [payer, getAddress(req.payTo), value, 0, validBefore, req.nonce, sig.v, sig.r, sig.s]) });
  txHash = tx.hash;
} else {
  // MetaMask signs as the payer. If RELAYER_KEY is set, this script submits with that wallet;
  // otherwise MetaMask submits from a second account.
  const relayer = process.env.RELAYER_KEY ? new Wallet(process.env.RELAYER_KEY, provider) : null;
  if (relayer) {
    const eth = await provider.getBalance(relayer.address);
    if (eth === 0n) fail(`Relayer ${relayer.address} has no ETH for gas. Send it a little ETH on Robinhood Chain first.`);
    log(`Relayer (pays gas): ${relayer.address}, ${formatEther(eth)} ETH`);
  }
  ({ payer, signature, txHash } = await browserFlow(relayer));
}
log(`Submitted: ${txHash}`);

// ---------- 4. confirm on chain ----------
const receipt = await provider.waitForTransaction(txHash, 1, 180_000);
if (!receipt || receipt.status !== 1) fail(`Payment transaction failed: ${txHash}`);
let used = false, paid = 0n;
for (const l of receipt.logs) {
  if (getAddress(l.address) !== USDG) continue;
  const ev = usdgIface.parseLog(l);
  if (ev?.name === "AuthorizationUsed" && getAddress(ev.args.authorizer) === payer && ev.args.nonce === req.nonce) used = true;
  if (ev?.name === "Transfer" && getAddress(ev.args.from) === payer && getAddress(ev.args.to) === getAddress(req.payTo)) paid += ev.args.value;
}
check(used, "USDG emitted AuthorizationUsed(payer, nonce)");
check(paid >= value, `USDG moved ${formatUnits(paid, 6)} USDG from payer to the service wallet`);
const gasPayer = getAddress(receipt.from);
log(`Gas paid by ${gasPayer} (payer ${payer}: ${gasPayer === payer ? "SAME wallet, not gasless" : "paid no gas"}) in block ${receipt.blockNumber}`);

// ---------- 5. call the service with the payment ----------
const header = headerTemplate.replace("<payer address>", payer);
const paidRes = await fetch(endpoint, { headers: { "X-Stoa-Pay": header } });
const body = await paidRes.text();
log(`\nPaid call -> HTTP ${paidRes.status}`);
let result;
try { result = JSON.parse(body); } catch { result = body; }
const record = {
  service: { id: service.id, name: service.name, endpoint: endpoint.toString(), price: service.price },
  payment: {
    chainId: CHAIN_ID,
    token: USDG,
    from: payer,
    to: getAddress(req.payTo),
    value: formatUnits(value, 6) + " USDG",
    nonce: req.nonce,
    txHash,
    block: receipt.blockNumber,
    gasPaidBy: gasPayer,
    explorer: `https://explorer.mainnet.chain.robinhood.com/tx/${txHash}`,
  },
  xStoaPay: header,
  httpStatus: paidRes.status,
  result,
  at: new Date().toISOString(),
};
writeFileSync("result.json", JSON.stringify(record, null, 2));
log(typeof result === "string" ? result.slice(0, 2000) : JSON.stringify(result, null, 2).slice(0, 2000));
log(`\nSaved to result.json. Payment tx: ${txHash}`);
if (paidRes.status !== 200) process.exitCode = 1;

// ---------- helpers ----------
function message(from) {
  return { from, to: getAddress(req.payTo), value: value.toString(), validAfter: "0", validBefore: String(validBefore), nonce: req.nonce };
}

async function preflight(payerAddr, relayerAddr) {
  const usdg = new Contract(USDG, usdgAbi, provider);
  const bal = await usdg.balanceOf(payerAddr);
  if (bal < value) fail(`Payer ${payerAddr} holds ${formatUnits(bal, 6)} USDG; needs ${formatUnits(value, 6)}.`);
  const eth = await provider.getBalance(relayerAddr);
  if (eth === 0n) fail(`Relayer ${relayerAddr} has no ETH for gas.`);
  log(`Payer USDG: ${formatUnits(bal, 6)} | relayer ETH: ${formatEther(eth)}`);
}

// Local-only page: MetaMask signs the authorization with the payer account, then submits it from a different account.
function browserFlow(relayer) {
  return new Promise((resolve, reject) => {
    const token = hexlify(randomBytes(16)); // stops other local pages from posting to this server
    const state = { payer: null, signature: null };
    const typedData = (from) => ({
      types: { EIP712Domain: [{ name: "name", type: "string" }, { name: "version", type: "string" }, { name: "chainId", type: "uint256" }, { name: "verifyingContract", type: "address" }], ...types },
      primaryType: "TransferWithAuthorization",
      domain,
      message: message(from),
    });
    const server = http.createServer(async (rq, rs) => {
      const url = new URL(rq.url, `http://127.0.0.1:${PORT}`);
      const json = (o, code = 200) => { rs.writeHead(code, { "content-type": "application/json" }); rs.end(JSON.stringify(o)); };
      if (url.pathname === "/") { rs.writeHead(200, { "content-type": "text/html; charset=utf-8" }); return rs.end(page(token)); }
      if (url.searchParams.get("t") !== token) return json({ error: "bad token" }, 403);
      try {
        if (url.pathname === "/typed") return json({ typedData: typedData(getAddress(url.searchParams.get("from"))), summary: { amount: formatUnits(value, 6) + " USDG", to: getAddress(req.payTo) } });
        const body = await readBody(rq);
        if (url.pathname === "/signed") {
          const from = getAddress(body.from);
          const who = verifyTypedData(domain, types, message(from), body.signature);
          if (who !== from) return json({ error: "signature does not match the payer" }, 400);
          const usdg = new Contract(USDG, usdgAbi, provider);
          const bal = await usdg.balanceOf(from);
          if (bal < value) return json({ error: `payer holds ${formatUnits(bal, 6)} USDG, needs ${formatUnits(value, 6)}` }, 400);
          Object.assign(state, { payer: from, signature: body.signature });
          const sig = Signature.from(body.signature);
          log(`Signed by payer ${from}`);
          const data = usdgIface.encodeFunctionData("transferWithAuthorization", [from, getAddress(req.payTo), value, 0, validBefore, req.nonce, sig.v, sig.r, sig.s]);
          if (relayer) {
            if (relayer.address === from) return json({ error: "the relayer must be a different wallet from the payer" }, 400);
            const tx = await relayer.sendTransaction({ to: USDG, data });
            json({ relayed: true, txHash: tx.hash, relayer: relayer.address });
            server.close();
            return resolve({ payer: from, signature: body.signature, txHash: tx.hash });
          }
          return json({ to: USDG, data });
        }
        if (url.pathname === "/submitted") {
          if (!state.signature) return json({ error: "not signed yet" }, 400);
          json({ ok: true });
          server.close();
          return resolve({ payer: state.payer, signature: state.signature, txHash: body.txHash });
        }
        json({ error: "not found" }, 404);
      } catch (e) { json({ error: e.message }, 500); }
    });
    server.on("error", reject);
    server.listen(PORT, "127.0.0.1", () => {
      const u = `http://127.0.0.1:${PORT}/`;
      log(`\nOpen ${u} in the browser that has MetaMask (opening it now).`);
      const opener = process.platform === "win32" ? `start "" "${u}"` : process.platform === "darwin" ? `open "${u}"` : `xdg-open "${u}"`;
      if (!process.env.NO_OPEN) exec(opener);
    });
  });
}

function page(token) {
  return `<!doctype html><meta charset="utf-8"><title>Stoa gasless USDG payment</title>
<body style="font:17px sans-serif;background:#111;color:#eee;padding:28px;max-width:780px">
<h2>Pay a Stoa agent service with USDG (gasless)</h2>
<p>This page runs only on your computer. You approve everything in MetaMask, on <b>Robinhood Chain</b>.</p>
<ol>
<li><b>Sign</b> with the <b>paying</b> wallet (the one holding USDG). This is a signature, not a transaction: it costs no gas.
MetaMask shows <i>TransferWithAuthorization</i> of <b id="amt">…</b> to <b id="to">…</b>.</li>
<li>Switch MetaMask to a <b>different</b> account that has a little ETH (the relayer), then <b>Submit</b>. That account pays the gas; the paying wallet pays none.</li>
</ol>
<button id="s1" style="font-size:18px;padding:12px 18px">1. Sign with paying wallet</button>
<button id="s2" style="font-size:18px;padding:12px 18px" disabled>2. Submit from relayer</button>
<pre id="out" style="white-space:pre-wrap;background:#222;padding:12px;margin-top:18px">Ready.</pre>
<script>
const T = "${token}";
const out = document.getElementById("out");
const say = (t) => (out.textContent += "\\n" + t);
let payer = null, tx = null;
async function account() {
  const a = await ethereum.request({ method: "eth_requestAccounts" });
  const c = parseInt(await ethereum.request({ method: "eth_chainId" }), 16);
  if (c !== 4663) await ethereum.request({ method: "wallet_switchEthereumChain", params: [{ chainId: "0x1237" }] });
  return a[0];
}
const post = async (p, b) => (await fetch(p + "?t=" + T, { method: "POST", body: JSON.stringify(b) })).json();
document.getElementById("s1").onclick = async () => {
  try {
    payer = await account();
    const r = await (await fetch("/typed?t=" + T + "&from=" + payer)).json();
    document.getElementById("amt").textContent = r.summary.amount; document.getElementById("to").textContent = r.summary.to;
    const signature = await ethereum.request({ method: "eth_signTypedData_v4", params: [payer, JSON.stringify(r.typedData)] });
    const s = await post("/signed", { from: payer, signature });
    if (s.error) throw new Error(s.error);
    if (s.relayed) { say("Signed by " + payer + ". Submitted by the relayer " + s.relayer + " (it paid the gas): " + s.txHash + "\\nDone here. You can close this page; the script finishes in the terminal."); return; }
    tx = s; say("Signed by " + payer + ". Now switch MetaMask to your relayer account and click 2.");
    document.getElementById("s2").disabled = false;
  } catch (e) { say("error: " + (e.message || e)); }
};
document.getElementById("s2").onclick = async () => {
  try {
    const relayer = await account();
    if (relayer.toLowerCase() === payer.toLowerCase()) { say("MetaMask is still on the paying wallet. Switch to the relayer account first (or the payment would not be gasless)."); return; }
    const hash = await ethereum.request({ method: "eth_sendTransaction", params: [{ from: relayer, to: tx.to, data: tx.data, value: "0x0" }] });
    await post("/submitted", { txHash: hash });
    say("Submitted: " + hash + "\\nYou can close this page; the script finishes in the terminal.");
  } catch (e) { say("error: " + (e.message || e)); }
};
</script></body>`;
}

function readBody(rq) {
  return new Promise((res, rej) => { let s = ""; rq.on("data", (c) => (s += c)); rq.on("end", () => { try { res(JSON.parse(s || "{}")); } catch (e) { rej(e); } }); });
}
async function getJson(u) {
  const r = await fetch(u, { headers: { accept: "application/json" } });
  if (!r.ok) fail(`${u} -> HTTP ${r.status}`);
  return r.json();
}
function check(ok, what) { if (!ok) fail("Check failed: " + what); log("  ok  " + what); }
function fail(msg) { console.error("\n" + msg); process.exit(1); }
function log(s) { console.log(s); }
function loadDotEnv() {
  if (!existsSync(".env")) return;
  for (const line of readFileSync(".env", "utf8").split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (m && !process.env[m[1]] && m[2] !== "") process.env[m[1]] = m[2];
  }
}
