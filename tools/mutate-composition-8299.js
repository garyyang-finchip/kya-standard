// Mutation harness for the ERC-8299 (WYRIWE) composition vectors (companion tooling; not part of the ERC assets).
//
// A passing case proves nothing on its own: it has to be the thing that fails when the
// behaviour it names is broken. This applies one single-site mutation at a time to the
// adapter, re-compiles, re-runs test/composition-8299.test.js, and records WHICH cases died.
//
// A mutant is KILLED if at least one case fails, and it is only *well-targeted* if the case
// that dies is the one that claims to cover it. A mutant that kills everything is as
// uninformative as one that kills nothing.
//
// Most mutants break an adapter guard (M12–M17 the lifecycle guards: consume-once, the bounded
// expiry and the future-timestamp anchor). One (M11) breaks the KYA registry's level-declared
// guard, because the composition's correctness genuinely leans on it: C10 asserts the adapter's
// level refusal and that registry refusal are the same rule, so the registry guard is in scope for
// the composition's mutation check too. Each mutant therefore names the FILE it edits (default: the
// adapter).
//
// Run: node tools/mutate-composition-8299.js
const { execFileSync } = require("child_process");
const fs = require("fs");
const path = require("path");

const ROOT = path.resolve(__dirname, "..");
const CONTRACTS = path.join(ROOT, "assets/erc-kya/contracts");
const ADAPTER = path.join(CONTRACTS, "adapters/WyriweAttestation8299Adapter.sol");
const REGISTRY = path.join(CONTRACTS, "KYARegistry.sol");
const ORIGINAL = Object.fromEntries([ADAPTER, REGISTRY].map((f) => [f, fs.readFileSync(f, "utf8")]));

const MUTANTS = [
  {
    id: "M1",
    what: "signature-length check deleted (a malformed-length signature is no longer a clean refusal)",
    expect: "C3",
    from: `        if (signature.length != 65) revert MalformedSignature();`,
    to: `        // MUTANT M1: length check deleted`,
  },
  {
    id: "M2",
    what: "high-s (EIP-2) check deleted (a malleable twin of a valid signature is accepted)",
    expect: "C3",
    from: `        if (uint256(s) > SECP256K1_HALF_N) revert MalformedSignature();`,
    to: `        // MUTANT M2: high-s check deleted`,
  },
  {
    id: "M3",
    what: "attestor check deleted (any well-formed signature issues)",
    expect: "C5",
    from: `        if (signer != attestor) revert BadAttestor(signer, attestor);`,
    to: `        // MUTANT M3: attestor check deleted`,
  },
  {
    id: "M4",
    what: "subject-mismatch check deleted (an attestation about another agent is accepted)",
    expect: "C2",
    from: `        if (att.agentId != subjectAgentId) revert SubjectMismatch(att.agentId, subjectAgentId);`,
    to: `        // MUTANT M4: subject check deleted`,
  },
  {
    id: "M5",
    what: "attestation-registry pin deleted (an attestation naming a foreign registry is accepted)",
    expect: "C6",
    from: `        if (att.registry != identityRegistry) revert UnsupportedSubject();`,
    to: `        // MUTANT M5: attestation registry pin deleted`,
  },
  {
    id: "M6",
    what: "subject chain/registry pin deleted (a subject on another chain or registry is accepted)",
    expect: "C6",
    from: `        if (chainId_ != subjectChainId || identity_ != identityRegistry) revert UnsupportedSubject();`,
    to: `        // MUTANT M6: subject pin deleted`,
  },
  {
    id: "M7",
    what: "the event reports a level other than the one recorded (adapter self-reports what the registry did not store)",
    expect: "C7",
    from: `        emit AssertionIssuedFromAttestation(assertionId, att.inputHash, attestor, att.agentId, issuedLevel);`,
    to: `        emit AssertionIssuedFromAttestation(assertionId, att.inputHash, attestor, att.agentId, 0); // MUTANT M7`,
  },
  {
    id: "M8",
    what: "evidenceHash commits a constant instead of the recovered signer (provenance no longer names who signed)",
    expect: "C4",
    from: `                "wyriwe-attestation",
                signer,`,
    to: `                "wyriwe-attestation",
                address(0), // MUTANT M8`,
  },
  {
    id: "M9",
    what: "level-declared / level-0 constructor check deleted (an adapter can be built for an undeclared level or level 0)",
    expect: "C9",
    from: `        if (issuedLevel_ == 0 || ((levelMask >> issuedLevel_) & 1) == 0) {
            revert LevelNotDeclared(schemeId_, levelMask, issuedLevel_);
        }`,
    to: `        // MUTANT M9: level check deleted`,
  },
  {
    id: "M10",
    what: "ordered-kind check deleted (a categorical scheme can be issued under)",
    expect: "C9",
    from: `        if (kind != ORDERED_LEVEL) revert SchemeNotOrdered(schemeId_, kind);`,
    to: `        // MUTANT M10: ordered-kind check deleted`,
  },
  {
    id: "M11",
    file: REGISTRY,
    what: "registry level-declared guard deleted (an undeclared level is recorded, so the registry no longer agrees with the adapter's refusal)",
    expect: "C10",
    from: `        if ((levelMask >> level) & 1 == 0) revert KYA_LevelNotDeclared(schemeId, level);`,
    to: `        // MUTANT M11: level-declared guard deleted`,
  },
  {
    id: "M12",
    what: "consume-once deleted (the same signed attestation can back a second assertion, e.g. after a revocation)",
    expect: "L1",
    from: `        if (consumed[digest]) revert AttestationAlreadyConsumed(digest);`,
    to: `        // MUTANT M12: consume-once deleted`,
  },
  {
    id: "M13",
    what: "consume-once records nothing (the mark is never written, so no replay is ever refused)",
    expect: "L2",
    from: `        consumed[digest] = true;`,
    to: `        // MUTANT M13: consumed mark not written`,
  },
  {
    id: "M14",
    what: "expiresAt = 0 (never) accepted again",
    expect: "L3",
    from: `        if (expiresAt == 0 || expiresAt > latest) revert ExpiryOutOfBounds(expiresAt, latest);`,
    to: `        if (expiresAt > latest) revert ExpiryOutOfBounds(expiresAt, latest); // MUTANT M14`,
  },
  {
    id: "M15",
    what: "lifetime bound dropped (expiresAt may exceed att.timestamp + maxValidity, and a stale attestation issues)",
    expect: "L4",
    from: `        if (expiresAt == 0 || expiresAt > latest) revert ExpiryOutOfBounds(expiresAt, latest);`,
    to: `        if (expiresAt == 0) revert ExpiryOutOfBounds(expiresAt, latest); // MUTANT M15`,
  },
  {
    id: "M16",
    what: "zero maxValidity accepted at construction (every issue would then fail the bound)",
    expect: "C9",
    from: `        if (maxValidity_ == 0) revert InvalidMaxValidity();`,
    to: `        // MUTANT M16: maxValidity check deleted`,
  },
  {
    id: "M17",
    what: "future-timestamp anchor check deleted (a forward-dated attestation stretches the bound)",
    expect: "L6",
    from: `        if (attTimestamp > block.timestamp) revert AttestationFromFuture(attTimestamp, block.timestamp);`,
    to: `        // MUTANT M17: future-anchor check deleted`,
  },
];

function run() {
  try {
    execFileSync("node", [path.join(ROOT, "tools/compile.js")], { cwd: ROOT, stdio: "pipe" });
  } catch (e) {
    return { compiled: false, failed: [], out: String(e.stdout || e.message).slice(-300) };
  }
  let out = "";
  try {
    out = execFileSync("node", [path.join(ROOT, "test/composition-8299.test.js")], { cwd: ROOT, encoding: "utf8" });
  } catch (e) {
    out = String(e.stdout || "");
  }
  const failed = [...out.matchAll(/✗ (C\d+|L\d+|R)\b/g)].map((m) => m[1]);
  return { compiled: true, failed, out };
}

(async () => {
  console.log("baseline (unmutated)");
  const base = run();
  if (!base.compiled || base.failed.length) {
    console.log("  BASELINE NOT CLEAN — fix before mutating\n", base.out.slice(-400));
    process.exit(1);
  }
  const total = (base.out.match(/(\d+) passed/) || [])[1];
  console.log(`  ✓ ${total} cases pass, none failing\n`);

  const rows = [];
  for (const m of MUTANTS) {
    const target = m.file || ADAPTER;
    const src = ORIGINAL[target];
    if (!src.includes(m.from)) {
      rows.push({ ...m, verdict: "ANCHOR NOT FOUND", died: [] });
      console.log(`  ${m.id}  ANCHOR NOT FOUND — mutant not applied`);
      continue;
    }
    fs.writeFileSync(target, src.replace(m.from, m.to));
    let r;
    try { r = run(); } finally { fs.writeFileSync(target, src); }

    let verdict;
    if (!r.compiled) verdict = "DID NOT COMPILE";
    else if (!r.failed.length) verdict = "SURVIVED";
    else if (r.failed.includes(m.expect)) verdict = r.failed.length === 1 ? "KILLED (targeted)" : `KILLED (+${r.failed.filter((f) => f !== m.expect).join(",")})`;
    else verdict = `KILLED BY THE WRONG CASE (${r.failed.join(",")})`;

    rows.push({ ...m, verdict, died: r.failed });
    console.log(`  ${m.id.padEnd(4)} expect ${m.expect.padEnd(3)} → died: ${(r.failed.join(",") || "none").padEnd(12)} ${verdict}`);
  }

  run(); // leave the tree compiled from the original
  const bad = rows.filter((r) => r.verdict === "SURVIVED" || r.verdict.startsWith("KILLED BY THE WRONG") || r.verdict === "ANCHOR NOT FOUND" || r.verdict === "DID NOT COMPILE");
  console.log(`\n${rows.length - bad.length}/${rows.length} mutants killed by their named case`);
  if (bad.length) {
    console.log("\nnot covered:");
    for (const b of bad) console.log(`  ${b.id} (${b.verdict}) — ${b.what}`);
    process.exitCode = 1;
  }
})();
