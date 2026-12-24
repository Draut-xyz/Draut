<div align="center">

<img src="assets/logo.png" alt="Draut logo" width="96" height="96" />

# Draut

**Read the request before you sign it.**

Draut reads a wallet request on Robinhood Chain and explains, in plain language, what it would do before you sign.
It runs in your browser, is free, and needs no account.

[![Live site](https://img.shields.io/badge/live-draut.vercel.app-1E1E1C?style=flat-square)](https://draut.vercel.app)
[![Chain](https://img.shields.io/badge/Robinhood%20Chain-4663-A88860?style=flat-square)](https://robinhoodchain.blockscout.com)
[![License: MIT](https://img.shields.io/badge/license-MIT-403830?style=flat-square)](LICENSE)
[![No build step](https://img.shields.io/badge/stack-HTML%20%C2%B7%20CSS%20%C2%B7%20ES%20modules-908070?style=flat-square)](#tech-stack)

[Live site](https://draut.vercel.app) · [Features](#features) · [Run locally](#run-locally) · [Privacy](#privacy) · [Contracts](#smart-contracts)

</div>

---

## Why Draut

Wallets often show a hex blob or a one-line label, for example `approve(0x9f00…dead, 0xffff…ffff)`. Draut tells you what that request lets someone do. In this case, contract `0x9f00…dead` could move every unit of the token from your wallet, with no spending limit and no expiry.

| What a wallet shows | What Draut shows |
| --- | --- |
| `approve(0x9f00…dead, 0xffff…ffff)` | **Unlimited approval.** The spender can move all of this token, with no limit and no expiry. |
| `Sign typed message: PermitSingle` | **Off-chain permission.** This grants an open-ended Permit2 allowance without sending a transaction first. |
| `setApprovalForAll(0x3a12…c8f0, true)` | **Collection access.** The operator can transfer every item you hold in that collection. |
| `Send 1.0 ETH · to 0x71C7…976F` | **Plain transfer.** Exactly 1 ETH on Robinhood Chain (4663). No contract code and no token permission. |

Every check ends in one of three outcomes: **Block**, **Warn** or **Allow**. Allow is not a promise of safety. It means Draut did not find a known threat or a high-risk permission pattern in the request.

## Features

### Check a request
Paste any of the following:

- **A transaction:** destination contract, function selector, decoded parameters, ETH value, and any approval or transfer inside the calldata.
- **A signature request:** EIP-712 typed data and Permit2 allowances, including domain chain ID, spender, amount and expiry.
- **A link:** hostname against the mirrored phishing list, punycode and mixed-script lookalikes, and deceptive subdomains.
- **An address:** threat-list matches, whether it has contract code on Robinhood Chain, and lookalike prefixes and suffixes.

Before anything else, a secret guard clears input that looks like a seed phrase or a private key. It is never parsed, stored or sent.

### Token approvals
Connect a wallet to scan the ERC-20 approvals it has granted on Robinhood Chain and revoke them one at a time. Every revoke goes through a confirmation panel that shows the full transaction first.

### Threat list
Draut uses two lists:

- **Mirrored phishing sites:** MetaMask's public [eth-phishing-detect](https://github.com/MetaMask/eth-phishing-detect) list, mirrored so that a lookup tells nobody else.
- **Confirmed on Draut:** entries reported by a person and confirmed by a person. The list's fingerprint root is published on chain in `DrautRegistry`, so anyone can download the JSON, rebuild the fingerprint and compare.

### Account (optional)
- Sign in with a `personal_sign` message. It costs no gas and grants no permission, and the signature stays in memory for the session only.
- Keep a prepaid ETH balance in the `DrautPayments` contract. You can withdraw it yourself at any time.
- Create **spending keys**: EIP-712 signatures with a limit you set, stored only in this browser.

### Wallet support
The connect dialog lists these wallets in a fixed order, with their official logos:

| | Wallet | | Wallet |
| --- | --- | --- | --- |
| 1 | MetaMask | 5 | Rabby |
| 2 | Coinbase Wallet | 6 | Phantom |
| 3 | Trust Wallet | 7 | Brave Wallet |
| 4 | OKX Wallet | + | WalletConnect (scan with a phone) |

Other installed wallets that support [EIP-6963](https://eips.ethereum.org/EIPS/eip-6963), such as Backpack, are listed below these.

- Connecting is always your choice. Draut never opens a wallet on page load and never falls back to `window.ethereum`.
- The wallet you picked stays connected across pages, read with `eth_accounts` and no prompt.
- **Disconnect** resets every page and every open tab at once, with no reload. It also asks the wallet to revoke the site's permission.

## How a check works

```mermaid
flowchart LR
    A[Paste a request] --> B{Secret guard}
    B -- looks like a seed phrase or key --> X[Cleared, never sent]
    B -- ok --> C[Decode in the browser<br/>calldata · EIP-712 · URL]
    C --> D[Public chain reads<br/>address or token only]
    C --> E[Threat lists<br/>matched locally]
    D --> F[Verdict<br/>Block · Warn · Allow]
    E --> F
```

## Privacy

| | |
| --- | --- |
| **Runs in your browser** | Parsing, calldata decoding, typed-data inspection, lookalike link analysis and threat-list matching. |
| **Leaves your browser** | Only a bare hostname, an address being checked, or a token contract address, used to read public chain state. Pasted calldata, full URLs (paths and query strings) and signature JSON are never sent. |
| **Stays on this device** | Your last ten checks, saved reports and spending keys, in `localStorage`. The account sign-in signature stays in memory only. |
| **A submitted report** | Contains only the kind, the value and your note. Nothing about who sent it. |

## Security principles

- Never asks for a seed phrase or a private key.
- Never requests a token approval.
- Every `eth_sendTransaction` goes through a confirmation panel that shows the full recipient, the exact value and the network.
- Signing typed data first shows who can spend, how much at most, and until when.
- All token and ETH amounts use `BigInt`, with no floating-point rounding.
- Raw RPC errors are never shown. Every failure is a plain sentence.

### What Draut cannot do
- It cannot tell whether a project will keep its promises.
- It cannot see intent, only what the code does with your call.
- It cannot protect you after you sign. It cannot cancel a transaction, recover funds or revoke an allowance on your behalf.

## Smart contracts

Both contracts are on Robinhood Chain (chain ID `4663`).

| Contract | Address | Purpose |
| --- | --- | --- |
| `DrautRegistry` | [`0xfC5f2E62aAa404146e78BaaB4490f4431711417a`](https://robinhoodchain.blockscout.com/address/0xfC5f2E62aAa404146e78BaaB4490f4431711417a) | Stores the fingerprint root and version of Draut's confirmed threat list. |
| `DrautPayments` | [`0x3ec771D484174b3341d5e49078a839Fd4C4eAd39`](https://robinhoodchain.blockscout.com/address/0x3ec771D484174b3341d5e49078a839Fd4C4eAd39) | Holds optional prepaid ETH balances and tracks per-address nonces for spending keys. Each wallet withdraws its own balance directly. |

> [!WARNING]
> These contracts are not audited.

| Network | Value |
| --- | --- |
| Chain ID | `4663` (`0x1237`) |
| RPC | `https://rpc.mainnet.chain.robinhood.com` |
| Explorer | [robinhoodchain.blockscout.com](https://robinhoodchain.blockscout.com) |

## Tech stack

- **Plain HTML, CSS and native ES modules.** The site needs no runtime framework and no wallet library.
- **Wallets:** EIP-1193 providers discovered through EIP-6963, with legacy injection as a fallback. WalletConnect uses Reown AppKit, which is loaded only when you choose "Scan with a phone".
- **Chain reads:** direct JSON-RPC with a 12-second timeout and one retry.
- **Threat reports:** a Neon Postgres REST API with anonymous tokens.
- **Hosting:** Vercel.

## Project structure

```text
.
├── index.html            Landing page and quick check
├── check.html            Full request checker
├── approvals.html        Token approval scanner and revoke
├── threats.html          Threat list, on-chain fingerprint, reports
├── account.html          Sign-in, prepaid balance, spending keys
├── docs.html             How Draut works and its limits
├── css/
│   ├── base.css          Design tokens, layout, header, footer
│   └── pages.css         Page-specific styles
├── js/
│   ├── wallet.js         Wallet discovery, connect and disconnect, chain guard, confirm panels, RPC
│   ├── wallet-logos.js   Official wallet logos (embedded)
│   ├── check.js          Request classification and checks
│   ├── decode.js         Calldata, EIP-712 and URL decoding
│   ├── verdict.js        Findings and Block / Warn / Allow verdicts
│   ├── chain.js          Contract and token reads
│   ├── approvals.js      Approval scanning and revoking
│   ├── threats.js        Threat-list lookups
│   ├── threats-page.js   Threat list page and reports
│   ├── db.js             Phishing list, Draut list and report storage
│   ├── pay.js            Account sign-in, balance and spending keys
│   ├── landing.js        Landing page interactions
│   ├── scroll.js         Scroll effects
│   └── ui.js             DOM helpers, toasts, logo mark
├── data/threats.json     Draut's confirmed threat list
└── assets/               Logo and images
```

## Run locally

Draut is a static site, so any static file server works.

```bash
git clone https://github.com/Draut-xyz/Draut.git
cd Draut

# Option 1: Python (no install)
python3 -m http.server 3000

# Option 2: Node (Vite dev server)
npm install
npm run dev
```

Open <http://localhost:3000>. To test wallet flows, use a browser with a wallet extension, or "Scan with a phone" for WalletConnect.

## Deployment

The live site at [draut.vercel.app](https://draut.vercel.app) is deployed on Vercel from the `main` branch. The static site needs no secrets or environment variables.

## Contributing

Issues and pull requests are welcome. Please keep these rules intact:

1. Nothing may call `eth_sendTransaction` without going through `confirmSend()`.
2. Pasted calldata, full URLs and signature JSON must never leave the browser.
3. Wallet connections stay user-initiated: no auto-connect and no `window.ethereum` default.
4. Use `BigInt` for every amount.

Please do not report a security issue in a public issue. Contact the maintainers privately on [X (@Draut_xyz)](https://x.com/Draut_xyz).

## License

[MIT](LICENSE) © 2026 Draut-xyz

<sub>Draut is not affiliated with Robinhood. Logos of third-party wallets are trademarks of their owners and are used only to identify those wallets.</sub>
