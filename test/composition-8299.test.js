// ERC-8299 (WYRIWE) → ERC-KYA composition vectors (companion; not part of the ERC assets).
//
// ERC-8299 ("WYRIWE — Input Provenance for AI Inference", ethereum/ERCs#1810) defines an EIP-712
// signed commitment to an inference's inputs (raw_input_hash, sanitization_pipeline_hash,
// input_hash). ERC-8299 standardises WHAT an inference consumed; ERC-KYA records WHAT was
// concluded about the agent. These vectors exercise the composition through the EXISTING
// `ATTESTED` path: an adapter verifies the signed attestation and calls `attest()`, so the adapter
// is the recorded issuer. No new admission mode, and the KYA normative core stays unaware of
// ERC-8299.
//
// Cases:
//
//   C1  a valid attestation becomes a KYA assertion whose ISSUER is the ADAPTER — not the attesting
//       gateway, and not the relayer
//   C2  rejected: the attestation is about a different agent than the asserted subject
//   C3  an OPERATIONAL FAILURE is not a negative conclusion: a malformed or malleable signature
//       refuses to issue, does not issue level 0, and leaves NO assertion behind
//   C4  source provenance is retained: evidenceHash re-derives from the signed attestation and names
//       the RECOVERED signer; claimDigest commits the binding hashes
//   C5  rejected: a well-formed signature from a key OTHER than the pinned attestor
//   C6  rejected: a subject naming another registry, chain or subject type; or an attestation naming
//       a registry other than the pinned one
//   C7  the level is the scheme's FIXED provenance-committed level, not a graded score
//   C9  the level is the scheme's: level 0, an undeclared level, a non-ordered scheme, a zero
//       attestor and a zero maxValidity are refused at construction; the scheme is pinned
//   C10 the adapter's level refusal and the registry's KYA_LevelNotDeclared refusal are the SAME rule
//       on the SAME committed mask (the `0b1011` gap scheme), both keyed off `resultDomain`
//   R   the attestation is bound to THIS chain's EIP-712 domain (ERC-8299 §4 replay protection)
//   L1  lifecycle (review by pipavlo82 on kya-standard#3): issue, revoke, resubmit the same signed
//       attestation -> refused, level stays 0. A revocation is final for that evidence
//   L2  resubmitting while the first assertion is still active -> refused (no duplicate)
//   L3  expiresAt = 0 ("never") is refused: the caller does not choose the lifetime
//   L4  expiry is bounded by att.timestamp + maxValidity: bound + 1 refuses, the bound issues
//   L5  a stale attestation (older than maxValidity) cannot be issued at all
//   L6  a forward-dated attestation is refused: the bound is anchored to att.timestamp, so a
//       timestamp ahead of the chain would stretch the bound the scheme pinned
//
// Every case is mutation-checked by tools/mutate-composition-8299.js: each guard is deleted in turn
// and the case that claims to cover it must be the one that fails.
//
// WHAT GRADE OF EVIDENCE THIS IS. The adapter verifies ERC-8299 §5 step 1 (the EIP-712 signature
// recovers to the pinned attestor) and binds the attestation to the subject. It does NOT perform §5
// steps 2–4 — recomputing raw_input_hash or applying the sanitization spec to re-derive input_hash.
// Those need the raw input and the off-chain spec, and are the relying party's recomputation against
// the committed hashes. So these vectors establish that the adapter records a PROVENANCE-COMMITTED
// conclusion from a signed commitment — not a consumption-bound one, and not that the pipeline was
// correctly applied (scheme-authoring-notes §2).
//
// Run: node tools/compile.js && node test/composition-8299.test.js
const assert = require("assert");
const { Harness, expectRevert, ethers } = require("./harness");

const coder = ethers.AbiCoder.defaultAbiCoder();
const ERC8004 = ethers.keccak256(ethers.toUtf8Bytes("erc8004"));
const b32 = (n) => ethers.zeroPadValue(ethers.toBeHex(BigInt(n)), 32);

// ERC-8299 §4 domain: name, version, chainId only (no verifyingContract). The harness VM is mainnet.
const CHAIN_ID = 1n;
const DOMAIN = { name: "ERC8004AttestationGateway", version: "1", chainId: Number(CHAIN_ID) };
const TYPES = {
  WyriweAttestation: [
    { name: "agentId", type: "bytes32" },
    { name: "registry", type: "address" },
    { name: "modelHash", type: "bytes32" },
    { name: "rawInputHash", type: "bytes32" },
    { name: "sanitizationPipelineHash", type: "bytes32" },
    { name: "inputHash", type: "bytes32" },
    { name: "outputHash", type: "bytes32" },
    { name: "timestamp", type: "uint256" },
  ],
};
const SECP256K1_N = 0xFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFEBAAEDCE6AF48A03BBFD25E8CD0364141n;

function subject8004(chainId, identityRegistry, agentId) {
  return {
    subjectType: ERC8004,
    subjectData: coder.encode(["uint256", "address", "uint256"], [chainId, identityRegistry, agentId]),
  };
}
function SI(uri, hash, mode, binding, verifier, predecessor, resultKind, levelMask) {
  return { schemeURI: uri, schemeHash: hash, mode, binding, resultKind, levelMask, verifier, predecessor };
}
// The high-s twin of a low-s signature: s -> n - s, v flipped. Same curve point, other encoding.
function malleate(sig) {
  const r = sig.slice(0, 66);
  const s = BigInt("0x" + sig.slice(66, 130));
  const v = parseInt(sig.slice(130, 132), 16);
  return r + (SECP256K1_N - s).toString(16).padStart(64, "0") + (v === 27 ? "1c" : "1b");
}

let passed = 0;
async function test(name, fn) {
  try { await fn(); passed++; console.log("  ✓", name); }
  catch (e) { console.log("  ✗", name, "\n     ", e.message); process.exitCode = 1; }
}

(async () => {
  const h = await Harness.create();
  const A = (n) => ethers.getAddress(h.accounts[n].toString());

  // The attestor and a stranger are real signing keys (the harness accounts keep none).
  const attestor = ethers.Wallet.createRandom();
  const stranger = ethers.Wallet.createRandom();

  const schemes = await h.deploy("KYASchemeRegistry");
  const kya = await h.deploy("KYARegistry", [schemes.addr]);
  const identity = await h.deploy("MockIdentityRegistry");

  // An ATTESTED, IDENTITY-bound, ORDERED_LEVEL scheme declaring levels {0, 1}: level 0 = "not
  // verified", level 1 = provenance-committed. A provenance commitment is not graded.
  const MASK_0_1 = 0b11n;
  const ISSUED_LEVEL = 1;
  const reg = await schemes.send("registerScheme", [
    SI("ipfs://scheme-8299", ethers.id("scheme://input-provenance-committed-via-8299"),
       0 /* ATTESTED */, 0 /* IDENTITY */, ethers.ZeroAddress, ethers.ZeroHash, 0 /* ORDERED_LEVEL */, MASK_0_1),
  ]);
  const schemeId = reg.logs.find((l) => l.name === "SchemeRegistered").args.schemeId;

  const MAX_VALIDITY = 90n * 24n * 3600n;
  const ctorArgs = (sid, level, maxValidity = MAX_VALIDITY, att = attestor.address) =>
    [kya.addr, sid, level, att, CHAIN_ID, identity.addr, maxValidity];
  const adapter = await h.deploy("WyriweAttestation8299Adapter", ctorArgs(schemeId, ISSUED_LEVEL));

  const AGENT = (await identity.send("register", ["ipfs://agent-a.json"], "agentOwner")).result;
  const OTHER_AGENT = (await identity.send("register", ["ipfs://agent-b.json"], "stranger")).result;
  const FRESH_AGENT = (await identity.send("register", ["ipfs://agent-c.json"], "agentOwner")).result;
  const L_AGENT = (await identity.send("register", ["ipfs://agent-l.json"], "agentOwner")).result;

  const subj = subject8004(CHAIN_ID, identity.addr, AGENT);
  const expires = BigInt(Number(h.timestamp) + 30 * 24 * 3600);

  // A WYRIWE attestation about `agentId`, signed by `wallet` under `domain`.
  async function attestation(agentId, overrides = {}, wallet = attestor, domain = DOMAIN) {
    const att = {
      agentId: b32(agentId),
      registry: identity.addr,
      modelHash: ethers.id("model-manifest"),
      rawInputHash: ethers.id("raw-input"),
      sanitizationPipelineHash: ethers.id("sanitization-pipeline"),
      inputHash: ethers.id("sanitized-input"),
      outputHash: ethers.id("model-output"),
      timestamp: h.timestamp,
      ...overrides,
    };
    return { att, signature: await wallet.signTypedData(domain, TYPES, att) };
  }
  const issue = (s, att, signature, exp, uri, from = "relayer") =>
    adapter.send("issueFromAttestation", [s, att, signature, exp, uri], from);
  const issuedEvent = (r) => r.logs.find((l) => l.name === "AssertionIssuedFromAttestation");

  console.log("\nERC-8299 (WYRIWE) → ERC-KYA composition\n");

  // --- C1 ------------------------------------------------------------------
  await test("C1 a valid attestation becomes a KYA assertion whose ISSUER is the adapter, not the gateway or the relayer", async () => {
    const { att, signature } = await attestation(AGENT);
    const ev = issuedEvent(await issue(subj, att, signature, expires, "ipfs://c1"));
    assert.ok(ev, "expected AssertionIssuedFromAttestation");
    assert.equal(ev.args.inputHash, att.inputHash);
    assert.equal(Number(ev.args.level), ISSUED_LEVEL);
    const a = await kya.call("getAssertion", [ev.args.assertionId]);
    assert.equal(ethers.getAddress(a.issuer), adapter.addr, "the adapter is the recorded issuer");
    assert.notEqual(ethers.getAddress(a.issuer), A("relayer"), "the relayer must not become the issuer");
    assert.notEqual(ethers.getAddress(a.issuer), attestor.address, "the gateway key must not become the issuer");
    assert.equal(a.schemeId, schemeId, "issued under the scheme the adapter is bound to");
  });

  // --- C2 ------------------------------------------------------------------
  await test("C2 rejected: the attestation is about a different agent than the asserted subject", async () => {
    const { att, signature } = await attestation(OTHER_AGENT);
    await expectRevert(issue(subj, att, signature, expires, "ipfs://e"), "SubjectMismatch");
  });

  // --- C3 ------------------------------------------------------------------
  await test("C3 an OPERATIONAL FAILURE is not a negative conclusion: a malformed or malleable signature refuses, never issues level 0", async () => {
    const fresh = subject8004(CHAIN_ID, identity.addr, FRESH_AGENT);
    const { att, signature } = await attestation(FRESH_AGENT);
    await expectRevert(issue(fresh, att, "0x1234", expires, "ipfs://e"), "MalformedSignature");
    await expectRevert(issue(fresh, att, malleate(signature), expires, "ipfs://e"), "MalformedSignature");
    // Load-bearing: after the failures NO assertion exists. Had either been mapped to level 0,
    // `resolve` would now carry a durable negative conclusion nobody reached.
    const resolved = await kya.call("resolve", [fresh, schemeId, [adapter.addr]]);
    assert.equal(Number(resolved[0]), 0, "no level");
    assert.equal(resolved[2], ethers.ZeroHash, "an operational failure must leave NO assertion behind");
  });

  // --- C4 ------------------------------------------------------------------
  await test("C4 provenance retained: evidenceHash names the recovered signer and every field; claimDigest commits the binding hashes", async () => {
    const { att, signature } = await attestation(AGENT, { inputHash: ethers.id("in-c4"), outputHash: ethers.id("out-c4") });
    const id = issuedEvent(await issue(subj, att, signature, expires, "ipfs://c4")).args.assertionId;
    const a = await kya.call("getAssertion", [id]);
    assert.equal(Number(a.level), ISSUED_LEVEL);
    assert.ok(Number(a.issuedAt) > 0, "the provenance-committed verdict IS recorded");
    assert.equal(a.claimDigest, ethers.keccak256(coder.encode(
      ["bytes32", "bytes32", "bytes32", "bytes32", "bytes32"],
      [att.rawInputHash, att.sanitizationPipelineHash, att.inputHash, att.outputHash, att.modelHash])),
      "claimDigest commits the attestation's binding hashes");
    assert.equal(a.evidenceHash, ethers.keccak256(coder.encode(
      ["string", "address", "bytes32", "address", "bytes32", "bytes32", "bytes32", "bytes32", "bytes32", "uint256"],
      ["wyriwe-attestation", attestor.address, att.agentId, att.registry, att.modelHash,
       att.rawInputHash, att.sanitizationPipelineHash, att.inputHash, att.outputHash, att.timestamp])),
      "evidenceHash re-derives from the signed attestation and the recovered signer");
  });

  // --- C5 ------------------------------------------------------------------
  await test("C5 rejected: a well-formed signature from a key other than the pinned attestor", async () => {
    const { att, signature } = await attestation(AGENT, {}, stranger);
    const e = await expectRevert(issue(subj, att, signature, expires, "ipfs://e"), "BadAttestor");
    assert.ok(String(e.reason).includes(ethers.getAddress(stranger.address)), "the refusal names the recovered signer");
  });

  // --- C6 ------------------------------------------------------------------
  await test("C6 rejected: a subject naming another registry, chain or subject type; or an attestation naming another registry", async () => {
    const { att, signature } = await attestation(AGENT);
    await expectRevert(issue(subject8004(CHAIN_ID, A("stranger"), AGENT), att, signature, expires, "ipfs://e"), "UnsupportedSubject");
    await expectRevert(issue(subject8004(CHAIN_ID + 1n, identity.addr, AGENT), att, signature, expires, "ipfs://e"), "UnsupportedSubject");
    const wrongType = { subjectType: ethers.keccak256(ethers.toUtf8Bytes("account")), subjectData: subj.subjectData };
    await expectRevert(issue(wrongType, att, signature, expires, "ipfs://e"), "UnsupportedSubject");
    const foreign = await attestation(AGENT, { registry: A("stranger") });
    await expectRevert(issue(subj, foreign.att, foreign.signature, expires, "ipfs://e"), "UnsupportedSubject");
  });

  // --- C7 ------------------------------------------------------------------
  await test("C7 the level is the scheme's fixed provenance-committed level, not a graded score", async () => {
    const at = subject8004(CHAIN_ID, identity.addr, OTHER_AGENT);
    for (const tag of ["alpha", "beta"]) {
      const { att, signature } = await attestation(OTHER_AGENT, { inputHash: ethers.id(`in-${tag}`), modelHash: ethers.id(`model-${tag}`) });
      const ev = issuedEvent(await issue(at, att, signature, expires, "ipfs://e"));
      // Read the REGISTRY, not only the adapter's own event; the two must agree.
      const stored = Number((await kya.call("getAssertion", [ev.args.assertionId])).level);
      assert.equal(stored, ISSUED_LEVEL, `every valid attestation records the provenance level, got ${stored}`);
      assert.equal(Number(ev.args.level), stored, "the emitted level must agree with what was recorded");
    }
  });

  // --- C9 ------------------------------------------------------------------
  await test("C9 the level is the scheme's: level 0, an undeclared level, a non-ordered scheme, a zero attestor and a zero maxValidity are refused at construction; the scheme is pinned", async () => {
    const deployFails = async (args, err) => {
      try { await h.deploy("WyriweAttestation8299Adapter", args); }
      catch (e) { assert.ok(String(e.message).includes(err), `expected ${err}, got: ${e.message}`); return; }
      assert.fail(`construction should have reverted with ${err}`);
    };
    await deployFails(ctorArgs(schemeId, 0), "LevelNotDeclared");                      // level 0 is never issued
    await deployFails(ctorArgs(schemeId, 2), "LevelNotDeclared");                      // not in the {0,1} mask
    await deployFails(ctorArgs(schemeId, ISSUED_LEVEL, MAX_VALIDITY, ethers.ZeroAddress), "InvalidAttestor");
    await deployFails(ctorArgs(schemeId, ISSUED_LEVEL, 0n), "InvalidMaxValidity");
    const { result: cat } = await schemes.send("registerScheme", [
      SI("ipfs://cat", ethers.id("cat8299"), 0, 0, ethers.ZeroAddress, ethers.ZeroHash, 1 /* CATEGORICAL */, 0b1110n),
    ]);
    await deployFails(ctorArgs(cat, 1), "SchemeNotOrdered");
    assert.equal(await adapter.call("schemeId", []), schemeId);
  });

  // --- C10 -----------------------------------------------------------------
  await test("C10 the adapter's level refusal and the registry's KYA_LevelNotDeclared refusal agree on one committed domain", async () => {
    const GAP_MASK = 0b1011n;   // ordered levels {0,1,3}; level 2 is undeclared
    const { result: gap } = await schemes.send("registerScheme", [
      SI("ipfs://gap8299", ethers.id("gap8299"), 0, 0, ethers.ZeroAddress, ethers.ZeroHash, 0, GAP_MASK),
    ]);
    const [kind, mask] = await kya.call("resultDomain", [gap]);
    assert.equal(Number(kind), 0);
    assert.equal(BigInt(mask), GAP_MASK);
    // (1) Registry side, per-bit: the gap level 2 is refused, the declared level 3 admitted.
    const d = ethers.id("c10-8299");
    const e2 = await expectRevert(kya.send("attest", [subj, gap, 2, d, expires, "ipfs://e", d], "relayer"), "KYA_LevelNotDeclared");
    assert.ok(String(e2.reason).includes(",2)"), "the registry refusal names the undeclared level");
    await kya.send("attest", [subj, gap, 3, d, expires, "ipfs://e", d], "relayer");
    // (2) Adapter side: it cannot be built to issue level 2, and names the same mask.
    let reason = "";
    try { await h.deploy("WyriweAttestation8299Adapter", ctorArgs(gap, 2)); } catch (e) { reason = String(e.message); }
    assert.ok(reason.includes("LevelNotDeclared"), `expected LevelNotDeclared, got: ${reason}`);
    assert.ok(reason.includes(`,${GAP_MASK},`), "the constructor refusal names the scheme's committed mask");
    // (3) The declared level 3 constructs and issues.
    const gapAdapter = await h.deploy("WyriweAttestation8299Adapter", ctorArgs(gap, 3));
    const { att, signature } = await attestation(OTHER_AGENT);
    const r = await gapAdapter.send("issueFromAttestation", [subject8004(CHAIN_ID, identity.addr, OTHER_AGENT), att, signature, expires, "ipfs://e"], "relayer");
    assert.equal(Number(issuedEvent(r).args.level), 3);
  });

  // --- R -------------------------------------------------------------------
  await test("R an attestation signed for another chainId does not verify on this chain", async () => {
    const { att, signature } = await attestation(AGENT, {}, attestor, { ...DOMAIN, chainId: Number(CHAIN_ID) + 999 });
    await expectRevert(issue(subj, att, signature, expires, "ipfs://e"), "BadAttestor");
  });

  // --- L1–L6 lifecycle --------------------------------------------------------
  // A signed attestation backs at most one assertion, ever, and the caller does not choose how
  // long that assertion lives. Each case isolates one guard; each guard has its own mutant.
  const lsubj = subject8004(CHAIN_ID, identity.addr, L_AGENT);
  const latt = (tag, overrides = {}) => attestation(L_AGENT, { inputHash: ethers.id(`lifecycle-${tag}`), ...overrides });
  const level = async () => Number((await kya.call("resolve", [lsubj, schemeId, [adapter.addr]]))[0]);

  await test("L1 issue, revoke, resubmit the same signed attestation -> refused, level stays 0 (a revocation is final for that evidence)", async () => {
    const { att, signature } = await latt("l1");
    const id = issuedEvent(await issue(lsubj, att, signature, expires, "ipfs://l1")).args.assertionId;
    assert.equal(await level(), ISSUED_LEVEL);
    await kya.send("revoke", [id, 1], "deployer");            // the scheme controller revokes
    assert.equal(await level(), 0, "revoked -> level 0");
    await expectRevert(issue(lsubj, att, signature, expires, "ipfs://l1b"), "AttestationAlreadyConsumed");
    assert.equal(await level(), 0, "the replay must not bring the conclusion back");
  });

  await test("L2 resubmitting while the first assertion is still active -> refused (no duplicate assertion)", async () => {
    const { att, signature } = await latt("l2");
    await issue(lsubj, att, signature, expires, "ipfs://l2");
    await expectRevert(issue(lsubj, att, signature, expires, "ipfs://l2b", "stranger"), "AttestationAlreadyConsumed");
  });

  await test("L3 expiresAt = 0 (never expires) is refused; the caller does not choose the lifetime", async () => {
    const { att, signature } = await latt("l3");
    await expectRevert(issue(lsubj, att, signature, 0n, "ipfs://l3"), "ExpiryOutOfBounds");
  });

  await test("L4 expiry is bounded by att.timestamp + maxValidity: one second past refuses, exactly at the bound issues", async () => {
    const { att, signature } = await latt("l4");
    const bound = att.timestamp + MAX_VALIDITY;
    const e = await expectRevert(issue(lsubj, att, signature, bound + 1n, "ipfs://l4"), "ExpiryOutOfBounds");
    assert.ok(String(e.reason).includes(`,${bound})`), "the refusal names the latest allowed expiry");
    const r = await issue(lsubj, att, signature, bound, "ipfs://l4b");
    assert.equal(BigInt((await kya.call("getAssertion", [issuedEvent(r).args.assertionId])).expiresAt), bound);
  });

  await test("L5 a stale attestation (older than maxValidity) cannot be issued at all", async () => {
    const { att, signature } = await latt("l5", { timestamp: h.timestamp - MAX_VALIDITY - 1n });
    await expectRevert(issue(lsubj, att, signature, expires, "ipfs://l5"), "ExpiryOutOfBounds");
    await expectRevert(issue(lsubj, att, signature, att.timestamp + MAX_VALIDITY, "ipfs://l5b"), "KYA_Expired");
  });

  await test("L6 a forward-dated attestation is refused: the lifetime anchor may not lie in the future", async () => {
    // Signed one day ahead of the chain. Without the guard, expiresAt could reach one day past the
    // scheme's bound counted from now — the attestor, not the scheme, would set the lifetime.
    const { att, signature } = await latt("l6", { timestamp: h.timestamp + 24n * 3600n });
    const e = await expectRevert(issue(lsubj, att, signature, att.timestamp + MAX_VALIDITY, "ipfs://l6"), "AttestationFromFuture");
    assert.ok(String(e.reason).includes(`${att.timestamp}`), "the refusal names the attestation's timestamp");
    await expectRevert(issue(lsubj, att, signature, expires, "ipfs://l6b"), "AttestationFromFuture");
    assert.equal((await kya.call("resolve", [lsubj, schemeId, [adapter.addr]]))[2] !== ethers.ZeroHash, true, "earlier cases' assertions are untouched");
  });

  console.log(`\n${passed} passed\n`);
})();
