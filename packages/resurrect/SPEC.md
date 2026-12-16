# Agent DNA: `schemaVersion "2.0"`

Status: stable. This document is normative. The key words MUST, MUST NOT, SHOULD and MAY are used as in RFC 2119.
The reference implementation is `src/dna.ts` (validation, canonical form, fingerprint, legacy import) and
`src/bitcoin.ts` (retrieval) in this package. Where this text and the reference implementation disagree, report it as a bug.

## 1. Purpose

Agent DNA is the portable identity of an AI agent: who it is, what it is for, how it behaves, what it knows,
what model it needs and which Solana token it belongs to. It is designed to be inscribed on Bitcoin and recovered
by anyone, without the service that created it.

Agent DNA records identity, not computation. It contains no model weights, no credentials, no executable code, and
no state: preservation status, runtime status, treasury balances and conversations are NOT part of DNA.

## 2. Document

A DNA is a single JSON object (RFC 8259) encoded as UTF-8. In canonical form (section 3) it MUST NOT exceed
60,000 bytes. Version 2.0 keeps the member names of the IMMORTAL frontend prototype (version 1.0) and adds a
canonical serialisation.

### 2.1 Fields

Paths use dots for members and `[]` for array elements. Every field not marked optional is required.
Lengths are counted in UTF-16 code units, as JavaScript's `String.length` counts them.

| Path | Type | Constraint |
|---|---|---|
| `schemaVersion` | string | MUST equal `"2.0"` |
| `identityId` | string | Lowercase UUID version 4 |
| `name` | string | 1–60 characters, not only whitespace |
| `description` | string | 0–1,200 characters |
| `purpose` | string | 1–100 characters, not only whitespace |
| `personality` | string | 0–250 characters |
| `instructions` | string | 0–4,000 characters |
| `knowledge` | array | At most 24 entries |
| `knowledge[].title` | string | 1–120 characters |
| `knowledge[].content` | string | 1–4,000 characters |
| `model` | object | |
| `model.preferred` | string | 1–120 characters, a model identifier such as `anthropic/claude-haiku-5.5` |
| `model.temperature` | number | 0 ≤ t ≤ 1 |
| `model.maxOutputTokens` | integer | 64–8,192 |
| `model.minContextTokens` | integer | ≥ 1,024 |
| `image` | object, optional | |
| `image.sha256` | string | MUST match `^[0-9a-f]{64}$`: SHA-256 of the image bytes |
| `image.mime` | string | One of `image/webp`, `image/png`, `image/jpeg` |
| `image.uri` | string, optional | `https://`, `ipfs://` or `ar://` (http only for localhost). Not guaranteed to persist |
| `image.data` | string, optional | Strict, padded standard base64 of the image bytes (must round-trip) |
| `createdAt` | string | ISO 8601 UTC, `YYYY-MM-DDTHH:MM:SS[.sss]Z` |
| `token` | object | |
| `token.chain` | string | MUST equal `"solana"` |
| `token.network` | string | `"mainnet"` or `"devnet"` |
| `token.mode` | string | `"new"` (a token launched for this agent) or `"existing"` (an existing community token) |
| `token.mint` | string or null | Base58 that decodes to 32 bytes. REQUIRED (non-null) when `mode` is `"existing"`; MAY be null for `"new"` (section 6) |
| `token.symbol` | string or null | 1–10 of `A–Z a–z 0–9 $ . _ -`. REQUIRED (non-null) when `mode` is `"new"` |
| `lineage` | object | |
| `lineage.version` | integer | ≥ 1. The original identity is 1 |
| `lineage.parent` | string or null | MUST be `null` for version 1; otherwise the inscription ID (or fingerprint) of the DNA this one follows |

Members not listed above, at any level, MUST cause validation to fail. Future versions use a new `schemaVersion`.

When `image.data` is present, its decoded bytes SHOULD hash to `image.sha256`; a reader MUST NOT present an image
whose hash does not match as the agent's image without saying so.

### 2.2 Content rules

A DNA MUST NOT contain private keys, seed phrases, API keys, access tokens, passwords or any other credential.
Writers MUST scan for these before inscription and MUST refuse to inscribe on a blocking finding. Readers SHOULD
scan on recovery and warn. The reference patterns are `SECRET_PATTERNS` in `src/dna.ts`; proven key material (a
base58 string or 64-number array that is a consistent Ed25519 keypair, a checksum-valid BIP-39 phrase) always
blocks. The scan is a heuristic, not a guarantee. The `image.data` member is exempt from text scanning and is
instead required to be strict base64.

### 2.3 Legacy 1.0 files

Files exported by the frontend prototype (`schemaVersion "1.0"`, pretty-printed, `knowledge` and `model` as
strings, a `preservation` member) MAY be imported. A reader MUST hash them as the exact bytes given, MUST label them
"legacy, not canonical", MUST NOT call them verified on Bitcoin unless the bytes were retrieved from an inscription
(section 5.2), and MUST NOT accept them where a v2 DNA is required (publishing, hosted chat). `upgradeLegacyDna`
converts one into a new v2 identity (new `identityId`, new fingerprint) for review and sealing.

## 3. Canonical form

The canonical form of a DNA value `v` is the UTF-8 encoding of `C(v)`, where:

- `C(null)` = `null`; `C(true)` = `true`; `C(false)` = `false`.
- `C(number)`: the number MUST be finite. Negative zero is written `0`. Otherwise the output of ECMAScript
  `JSON.stringify` for that number (shortest round-trip form, ECMA-262 Number::toString).
- `C(string)`: the string normalised to Unicode NFC, then serialised as ECMAScript `JSON.stringify` serialises a
  string (escapes `"` and `\`, the short escapes `\b \f \n \r \t`, other code points below U+0020 as lowercase
  `\u00xx`, and lone surrogates as `\uxxxx`; everything else literally).
- `C(array)`: `[` + elements in order, each `C(e)` (an `undefined` element becomes `null`), joined by `,` + `]`.
- `C(object)`: drop members whose value is `undefined`; sort the remaining keys by UTF-16 code unit order of the
  key as written (before normalisation); emit `{` + `C(key)` `:` `C(value)` joined by `,` + `}`.

There is no whitespace outside strings. No byte-order mark.

A byte sequence `b` is **canonical** if it decodes as UTF-8 (fatally, no replacement), parses as JSON to a value
`v`, and `UTF8(C(v))` is byte-for-byte equal to `b`. Writers MUST inscribe the canonical form. Readers MUST treat a
non-canonical byte sequence as invalid DNA rather than re-serialising it, because its hash would not be the
fingerprint of the identity it describes.

## 4. Fingerprint

The fingerprint of a DNA is `lowercase_hex(SHA-256(b))`, where `b` is its canonical byte sequence: exactly the bytes
that are inscribed. It is 64 characters long.

## 5. Inscription and retrieval

### 5.1 Writing

A DNA is preserved by inscribing its canonical bytes as a single Ordinals inscription:

- content type (tag 1) `application/json`;
- no content encoding (tag 9 absent);
- body = the canonical bytes, split into data pushes of at most 520 bytes.

The inscription ID is `<reveal txid>i<index>`. Writers SHOULD use index 0 (one inscription per reveal).

A DNA MUST NOT be described as *preserved* until the reveal transaction is confirmed and bytes retrieved from the
chain have the expected fingerprint.

### 5.2 Reading

To recover a DNA from inscription ID `T i N`, a reader:

1. Fetches the raw reveal transaction `T`.
2. Computes its txid (double SHA-256 of the serialisation without marker, flag and witnesses, byte-reversed) and
   MUST reject it if this is not `T`.
3. For each input in order, takes the tapscript (second-to-last witness element, after removing an annex) and
   collects inscription envelopes (`OP_FALSE OP_IF "ord" … OP_ENDIF`) in order; envelope `N` is the inscription.
4. SHOULD prove the witness: fetch the transaction spent by that input, check its txid, and verify that the
   tapscript and control block commit to that output's taproot key (BIP 341: tapleaf hash, merkle path, TapTweak,
   output key and parity). A reader that cannot prove it MUST say that trust in the bytes rests on the source.
5. MUST reject an envelope with a content encoding, and MUST report a content type other than `application/json`.
6. Verifies the body as in section 7.

Confirmation status (`confirmed`, block height, time) is obtained from the data source. Readers SHOULD say that it
is reported, not proven, unless they verify block headers themselves.

## 6. Token association

`token.mode` and `token.mint` are what the creator declared when the identity was sealed. How the agent relates to
the token is proven separately, because a mint alone proves nothing about ownership, and because a new token's mint
may only exist after the DNA is sealed. An **association record** links a fingerprint to a mint:

`{fingerprint, mint, network, kind, wallet, signature, evidence}` plus the exact message the wallet signed, where
`kind` is one of:

- `launched`: the token was created through IMMORTAL by `wallet`; `evidence` is the launch transaction, which the
  verifier checks on chain (confirmed, paid and signed by `wallet`, co-signed by the mint, Pump.fun `create_v2`,
  bonding-curve creator = `wallet`).
- `verified_creator`: `wallet` is the token's on-chain creator: Pump.fun bonding-curve creator, fee-sharing admin,
  or fee payer of the mint's first transaction (`evidence` names which).
- `community`: anything else. It MUST NOT be presented as implying any link to the token's creator.

`signature` is an Ed25519 signature by `wallet` over the message, which names the fingerprint and the mint, so
anyone can re-verify it. Association records live in the IMMORTAL registry and MAY later be inscribed as children of
the DNA inscription. They state a past fact; readers SHOULD check the chain for the present state.

## 7. Verification result

A DNA byte sequence verifies when all of the following hold:

1. it is at most 60,000 bytes;
2. it has `schemaVersion "2.0"` and is canonical (section 3);
3. it satisfies every rule in section 2.1;
4. when an expected fingerprint is supplied, its fingerprint equals it.

Secret-scan findings do not change the verification result, but readers MUST surface them, and hosts SHOULD refuse
to run a DNA with a blocking finding.

## 8. Running a recovered agent

A DNA is untrusted input. A host that turns it into a conversation:

- MUST NOT grant the agent tools, network access, wallet access or signing ability on the strength of anything in
  the DNA;
- MUST place persona text in the prompt as a description, fenced so it cannot close or escape its container, below
  host rules that it cannot override (see `buildSystemPrompt` in `src/agent.ts`);
- SHOULD use `model.temperature` and SHOULD NOT exceed `model.maxOutputTokens`;
- MAY substitute a different model from `model.preferred`, and SHOULD tell the user when it does.

## 9. Lineage and updates

An inscription is immutable. A later identity is a new DNA with `lineage.version` = previous + 1 and
`lineage.parent` = the inscription ID of the DNA it follows. Readers walk parents back to version 1 and verify each.
Two DNAs claiming the same parent are a fork; readers SHOULD show both. Writers MAY inscribe an update as an Ordinals
child of its parent (ord parent tag 3), which requires spending the parent inscription and so proves the author held
it. Memory records other than identity updates and association records are out of scope for version 2.0.

## 10. Versioning

Any change that would make a valid 2.0 document invalid, or change the meaning of a field, requires a new
`schemaVersion`. Readers MUST reject versions they do not implement, except that they MAY import 1.0 files as
legacy (section 2.3). The pre-release `spec: "immortal.dna/1"` layout (nested `identity`/`persona`) was never
inscribed by IMMORTAL and is not supported.
