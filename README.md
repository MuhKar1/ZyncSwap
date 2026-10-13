# Zync

A **peer-to-peer token escrow program** for the Solana blockchain. It lets two
people trade two different kinds of tokens directly and safely — with no
middleman, no order book, and no liquidity pool.

> **One-sentence summary:** Alice locks up tokens as an "offer"; Bob pays the
> asking price; the locked tokens are handed to Bob. Nobody can take the other
> side's tokens without holding up their own end of the deal.

---

## Table of contents

1. [What is Zync?](#1-what-is-zync)
2. [The problem it solves](#2-the-problem-it-solves)
3. [How a trade works](#3-how-a-trade-works)
4. [Key concepts (quick glossary)](#4-key-concepts-quick-glossary)
5. [Accounts and data](#5-accounts-and-data)
6. [Errors](#6-errors)
7. [Events](#7-events)
8. [Token-2022 support](#8-token-2022-support)
9. [Security & design decisions](#9-security--design-decisions)
10. [The test suite](#10-the-test-suite)
11. [Project structure](#11-project-structure)
12. [Requirements & how to run](#12-requirements--how-to-run)
13. [Limitations & future work](#13-limitations--future-work)
14. [Full glossary](#14-full-glossary)

---

## 1. What is Zync?

Zync is a small **program** (smart contract) written in Rust using the
[Anchor](https://www.anchor-lang.com/) framework. It runs on Solana and provides
a simple **escrow** service for token swaps.

Think of it as a **safety-deposit box with a pre-agreed trade**:

- **Alice** (the *maker*) wants `200` of **Token B**, and is willing to pay
  `100` of **Token A**.
- She puts her `100 Token A` into a locked box (the **escrow vault**) that only
  the program controls.
- **Bob** (the *taker*) sees the offer and pays Alice `200 Token B`.
- The moment Bob's payment lands, the box unlocks and Bob receives Alice's
  `100 Token A`.

The key property is **trustlessness**: Alice's tokens stay locked until Bob pays
in full, and Bob's payment completes the swap automatically. Neither side can
walk away with the other side's tokens. Either Alice cancels (gets her tokens
back), or Bob accepts (both sides exchange). There is no third party holding
anyone's funds.

---

## 2. The problem it solves

Usually, swapping two tokens on-chain requires one of:

- a **centralized exchange** — you must trust a company with custody;
- an **automated market maker / liquidity pool** — someone must supply liquidity
  and users pay fees;
- an **order book / matching engine** — complex infrastructure.

Zync instead offers **direct, one-to-one escrow trades**: a maker posts a
specific offer, and a specific taker fills it exactly. The swap is **atomic**
(either everything happens, or nothing happens), enforced by the program rather
than by trust between the parties.

Typical uses:

- Over-the-counter (OTC) trades between two known parties.
- Swapping a specific amount of one token for a specific amount of another.
- Settling a debt or obligation denominated in one token, paid in another.

---

## 3. How a trade works

The program has exactly **three instructions** (operations a user can call):

| Instruction | Who calls it | What it does |
| --- | --- | --- |
| `create_trade` | the **maker** | Opens an offer and locks the offered tokens in escrow. |
| `accept_trade` | the **taker** | Pays the requested tokens; releases the escrow to the taker. |
| `cancel_trade` | the **maker** | Returns the offered tokens to the maker and closes the offer. |

A trade is **"open"** as long as a `Trade` record exists on-chain. It is
**"finished"** once it is accepted or cancelled — both of those instructions
close the trade *and* its vault. So a finished trade leaves no lingering account
behind; the only trace is an **event** written to the transaction logs.

```
                  ┌──────────────────────────────┐
                  │         create_trade         │  maker locks offered tokens
                  └──────────────┬───────────────┘
                                 │
                ┌────────────────┴─────────────────┐
                ▼                                  ▼
     ┌────────────────────┐              ┌────────────────────┐
     │    accept_trade    │              │   cancel_trade     │
     │ taker pays → gets  │              │ maker gets refund  │
     └────────────────────┘              └────────────────────┘
         (tokens swap)                      (offer withdrawn)
```

### 3.1 Step by step

#### Create (the maker)

1. The maker chooses: which token to **offer**, how much; which token to
   **request**, how much; and a **trade ID** (a number the maker picks to tell
   their offers apart).
2. Rules: the amounts must be **greater than zero**, and the offered token must
   be **different** from the requested token.
3. The offered tokens move from the maker's wallet into a program-controlled
   **vault** (the escrow).
4. A `Trade` record is written to the chain storing the agreed terms (who,
   which tokens, how much).

#### Accept (the taker)

1. Must be someone **other than the maker**.
2. The taker pays the **exact requested amount** to the maker in the requested
   token.
3. The program releases the vault's **full balance** (the offered tokens) to the
   taker.
4. The now-empty vault and the trade record are **closed**; the small amount of
   rent that funded them is returned to the maker.

#### Cancel (the maker)

1. Only the **original maker** can cancel.
2. The vault's full balance is returned to the maker.
3. The vault and the trade record are closed.

### 3.2 A worked example

- Alice offers **100 TOKEN-A** and requests **200 TOKEN-B**.
- `create_trade` → 100 TOKEN-A move from Alice → vault.
- Bob calls `accept_trade` → 200 TOKEN-B move Bob → Alice; 100 TOKEN-A move
  vault → Bob. Done.

If instead nobody accepts and Alice changes her mind, `cancel_trade` moves the
100 TOKEN-A back to Alice.

> Note: if a well-meaning (or accidental) third party sends extra tokens directly
> into the vault, the program deliberately releases the **entire** vault balance.
> This "dust sweeping" prevents a stray deposit from making the vault impossible
> to close. See the [dust test](#10-the-test-suite).

---

## 4. Key concepts (quick glossary)

| Term | Plain meaning |
| --- | --- |
| **Token** (SPL Token) | A fungible asset on Solana — like a coin or currency. |
| **Mint** | The "factory" or "recipe" for a token. It defines decimals, who can mint more, etc. |
| **Token account** | A "pocket" that holds a balance of *one specific* token, owned by a wallet. |
| **Escrow / vault** | A token account controlled by the program, used to safely hold the maker's tokens. |
| **PDA** | "Program-Derived Address" — an address the program can prove it controls (it can "sign" for it). |
| **Signer** | A wallet that authorizes (signs) a transaction. |
| **Maker / Taker** | The two parties: the maker posts the offer, the taker fills it. |
| **Instruction** | A single operation a user asks the program to perform. |

A fuller [glossary](#14-full-glossary) is at the bottom.

---

## 5. Accounts and data

### The Trade record

The `Trade` account is the on-chain "receipt" for an open offer. It stores:

| Field | Meaning |
| --- | --- |
| `maker` | The wallet that posted the offer. |
| `trade_id` | A number chosen by the maker to distinguish their offers. |
| `offered_mint` | The token being offered (the one that goes into escrow). |
| `requested_mint` | The token being requested (the one the taker must pay). |
| `requested_amount` | How much of the requested token the taker must pay. |
| `bump` | A small technical value used to derive the account's address. |

### Program-Derived Addresses (PDAs)

- **Trade PDA** — derived from `["trade", maker, trade_id]`. Unique per maker +
  trade ID, so a maker can keep several offers open at once.
- **Vault PDA** — derived from `["vault", trade]`. One escrow account per trade.

### Accounts per instruction

**`create_trade`** (called by the maker)
`maker` (signer) · `trade` (new) · `offered_mint` · `requested_mint` ·
`maker_offered_tokens` (maker's wallet pocket for the offered token) ·
`vault` (new escrow) · `token_program` · `system_program`.

**`accept_trade`** (called by the taker)
`taker` (signer) · `maker` · `trade` · `vault` · `offered_mint` ·
`requested_mint` · `taker_requested_tokens` · `maker_requested_tokens` ·
`taker_offered_tokens` · `token_program`.

**`cancel_trade`** (called by the maker)
`maker` (signer) · `trade` · `vault` · `offered_mint` · `maker_offered_tokens` ·
`token_program`.

---

## 6. Errors

The program defines six **custom errors** (codes 6000–6005). They tell callers
and tools exactly what rule was broken.

| Code | Name | Meaning (plain language) |
| --- | --- | --- |
| 6000 | `ZeroAmount` | You tried to offer or request zero tokens. |
| 6001 | `SameMint` | The offered and requested tokens are the same — not a swap. |
| 6002 | `MakerCannotAccept` | The maker tried to accept their own offer. |
| 6003 | `InvalidTokenOwner` | A token account doesn't belong to the expected wallet. |
| 6004 | `InvalidMint` | A wrong token mint was supplied. |
| 6005 | `InvalidMaker` | Only the maker can cancel a trade. |

> **Note on `MakerCannotAccept`:** in practice this error is not reachable,
> because the Anchor framework's built-in **duplicate-account** check
> (`ConstraintDuplicateMutableAccount`) already stops a maker from accepting
> their own offer before the program's logic runs. The check is kept as
> defensive documentation of the intended rule.

---

## 7. Events

The program emits three **events** (structured log messages) so that off-chain
indexers, explorers, and user interfaces can track activity — even after the
trade and vault accounts have been closed and deleted:

- `TradeCreated` — a new offer was opened (who, which tokens, how much).
- `TradeCompleted` — an offer was accepted (who, which tokens, how much was
  released).
- `TradeCancelled` — an offer was cancelled (who, how much was refunded).

---

## 8. Token-2022 support

The program is written against Solana's **`token_interface`**, which means it
accepts tokens from **both** the classic SPL Token program *and* the newer
**Token-2022** program — whichever program owns the mints involved.

**Why this matters:** Token-2022 is an extended token standard that adds optional
features such as transfer fees, mint/burn authority controls, metadata, and
more. Supporting it means the same escrow code works with a much wider range of
tokens.

**One important rule:** both tokens in a single trade must live on the **same**
token program. You cannot directly swap a classic token for a Token-2022 token
in one trade (the program pins every mint and token account to a single
`token_program` and rejects mixed pairs up front).

**Caveats / not currently handled:**

- **Transfer-fee tokens** — the vault receives "amount minus fee", so exact
  amount expectations can drift, and a withheld fee can block closing the
  account. Not supported.
- **Transfer-hook tokens** — these require extra accounts to be passed to the
  transfer, which the program does not forward. Not supported.
- **Non-transferable / frozen tokens** — transfers would simply fail.

For most ordinary Token-2022 mints (no fee/hook extensions), the program works
out of the box.

---

## 9. Security & design decisions

The following choices are deliberate and worth knowing:

- **`transfer_checked` everywhere.** Every transfer validates the mint *and*
  the token's decimals. This is safer than a plain transfer and is required for
  Token-2022 support.
- **Vault sweeps its full balance.** When accepting or cancelling, the program
  moves the vault's *entire* balance (not just the agreed amount). This "dust
  sweeping" means a stray deposit can never make the vault impossible to close.
- **Program pinning.** Every mint and token account is tied to a single
  `token_program`, so a mismatched program fails cleanly at creation time
  instead of failing later with a confusing error.
- **Maker identity baked into the account.** The maker's key is stored in the
  `Trade` and used in its PDA seeds, so two makers can't collide on the same
  offer address, and a trade can't be "hijacked" to point at a different maker.
- **No admin keys.** The program holds no privileged authority; the only "power"
  is the escrow logic itself, enforced by the PDA.
- **Self-accept is blocked.** A maker cannot accept their own offer — in
  practice this is enforced by Anchor's duplicate-account validation (see the
  [errors](#6-errors) note).

---

## 10. The test suite

The project ships **9 automated tests** in `tests/zync.ts`. They run against
a local Solana test validator (a temporary private blockchain spun up just for
testing) and verify both the happy path and the guardrails.

For the tests, every token uses **6 decimal places**. The maker offers
**100 tokens** and requests **200 tokens**. (`100` tokens = `100,000,000` raw
units, since 6 decimals.)

### Happy path — the swap works

| # | Test | What it proves (plain language) |
| --- | --- | --- |
| 1 | Creates a trade successfully | The maker can open an offer; the record is stored correctly and the offered tokens actually move into the vault. |
| 2 | Accepts a trade successfully and closes vault/trade accounts | The taker pays the exact requested amount, receives the offered amount, and both the vault and trade accounts are deleted afterwards. |
| 3 | Cancels a trade successfully and refunds maker | The maker can withdraw an offer and get their tokens back; accounts are deleted. |
| 4 | Handles dust / unsolicited deposits and sweeps full balance on completion | Extra ("dust") tokens sent into the vault by accident don't get stuck — the taker receives everything when the trade completes. |

### Adversarial — the guardrails hold

| # | Test | What it proves (plain language) |
| --- | --- | --- |
| 5 | Fails when offered amount is zero | You can't create a meaningless zero-amount offer (`ZeroAmount`). |
| 6 | Fails when offered and requested mints are identical | You can't "swap" a token for itself (`SameMint`). |
| 7 | Fails when maker tries to accept their own trade | A maker can't fill their own offer — blocked by Anchor's duplicate-account check (`ConstraintDuplicateMutableAccount`). |
| 8 | Fails when non-maker tries to cancel a trade | Only the maker can cancel (`InvalidMaker`). |
| 9 | Fails when taker provides fake/substituted token mints during accept | The taker can't pay with a different token than the one requested (`InvalidMint`). |

The adversarial tests each attempt something invalid and assert that the
program rejects it with the expected error — proving the rules aren't just
documented, they're enforced.

---

## 11. Project structure

```
zync/
├── Anchor.toml               # Anchor configuration (cluster, program ID, scripts)
├── Cargo.toml                # Rust workspace manifest (dependency versions)
├── Cargo.lock                # Locked Rust dependency versions
├── package.json              # JS/TS tooling and dependencies
├── tsconfig.json             # TypeScript compiler configuration
├── migrations/
│   └── deploy.ts             # Deploy script hook (unused placeholder)
├── programs/
│   └── zync/
│       ├── Cargo.toml        # The on-chain program's dependencies/features
│       └── src/
│           └── lib.rs        # The entire program: instructions, accounts, errors, events
├── tests/
│   └── zync.ts               # The 9-test suite
└── target/
    ├── deploy/zync.so        # The compiled on-chain program (build output)
    ├── idl/zync.json         # The program's interface description (build output)
    └── types/zync.ts         # TypeScript types generated from the IDL (build output)
```

The heart of the project is a single Rust file, `programs/zync/src/lib.rs`,
which contains everything: the three instructions, the account definitions, the
error codes, and the events.

---

## 12. Requirements & how to run

### Prerequisites

- **Rust** toolchain (for building the on-chain program).
- **Solana CLI** (for `solana-keygen`, `solana config`, etc.).
- **Anchor CLI** (v0.31.x is expected — see the note below).
- **Node.js** and **Yarn** (for the TypeScript tests).
- The Solana test validator (`solana-test-validator`) — bundled with the Solana
  CLI tools — used automatically by `anchor test`.

### Common commands

```bash
# Build the on-chain program (produces target/deploy/zync.so and the IDL)
anchor build

# Run the test suite against a fresh local validator
anchor test

# Print the program's public key (ID)
anchor keys list

# Deploy the program to the configured cluster
anchor deploy
```

The program's ID is:

```
A6wmarjjZdZhAJgQXusJvmYPPXWSs3nf9drq2Qa4nR9p
```

> **Version note:** the project pins `anchor-lang 1.2.1` in Rust while the
> installed CLI is `0.31.1`. `anchor build`/`anchor test` print a non-fatal
> warning about this mismatch. It does not affect correctness. To silence it,
> add `[toolchain] anchor_version = "1.2.1"` to `Anchor.toml`.

---

## 13. Limitations & future work

- **Single token program per trade.** Classic ↔ Token-2022 swaps aren't
  supported in one trade (both mints must share one token program).
- **No fee / hook tokens.** Transfer-fee and transfer-hook Token-2022 extensions
  are not handled (see [Token-2022 support](#8-token-2022-support)).
- **No partial fills or expiry.** An offer is all-or-nothing and has no built-in
  time limit; it stays open until accepted or cancelled.
- **No price discovery.** Amounts are set explicitly by the maker; the program
  doesn't compute or enforce a market price.
- **`MakerCannotAccept` is currently unreachable.** It's kept as documentation
  (self-accept is blocked by the framework's duplicate-account check instead).

Possible future work: support mixed token programs (two `token_program`
accounts), handle transfer-fee tokens (compute and harvest fees), add offer
expiry, add partial fills, and expand the test matrix to cover Token-2022 mints
directly.

---

## 14. Full glossary

| Term | Definition |
| --- | --- |
| **Anchor** | A popular framework for writing Solana programs in Rust. |
| **Atomic** | A transaction that either fully succeeds or fully fails — no partial state. |
| **BPF** | The bytecode format Solana programs compile to. |
| **Cancellation** | The maker withdrawing their offer and recovering their escrowed tokens. |
| **CPI (Cross-Program Invocation)** | One on-chain program calling another (here: Zync calling the token program). |
| **Decimals** | How many sub-units a token divides into (e.g. 6 decimals → 1 token = 1,000,000 units). |
| **Escrow** | Holding assets with a neutral party until both sides of a deal are met. |
| **Event** | A structured log entry a program emits for off-chain tools to read. |
| **IDL** | "Interface Description Language" — a machine-readable description of a program's instructions and accounts. |
| **Instruction** | A single operation a user asks a program to perform. |
| **Maker** | The party that posts an offer (locks tokens first). |
| **Mint** | The "factory" record that defines a token (decimals, authority, etc.). |
| **PDA (Program-Derived Address)** | An address a program can control/prove it owns, derived from seeds. |
| **Rent** | The small SOL cost of keeping an account alive on Solana (refunded when closed). |
| **Signer** | A wallet that authorizes a transaction with its signature. |
| **SPL Token** | Solana's classic token standard. |
| **Taker** | The party that fills an offer. |
| **Token-2022** | An extended token standard with optional features (fees, hooks, metadata…). |
| **Token account** | A "pocket" holding a balance of one token, owned by a wallet. |
| **Trustless** | Not requiring the parties to trust each other (or a middleman). |
| **Vault** | The program-controlled escrow account that holds the maker's offered tokens. |




