# Encryption

The whole privacy story rests on one fact: **the room secret never leaves the
browser.** Everything else is derived from it on the device, using the Web
Crypto API (`crypto.subtle`). The server only ever holds hashes and ciphertext.

Client crypto lives in `app/src/lib/crypto.ts`. The PHP side never touches a
plaintext message or a raw secret — it only hashes tokens and signs JWTs.

## What gets derived from the secret

The secret is 32 random bytes (base64url in the URL). The `room_hash` (the
server's routing key) is a one-way SHA-256 of the secret. The two **content
keys** — the message key and the knock key — are derived with **PBKDF2-HMAC-SHA256
(600 000 iterations)**, where the *password* is the room's pairing code / channel
key and the *salt* is `SHA-256(label ‖ 0x00 ‖ secret)`. A distinct domain label
(`hisohiso.kdf.v1.k_msg` vs `…k_knock`) keeps the two keys independent:

```mermaid
flowchart TD
    SECRET[room secret<br/>32 random bytes, in the URL #]
    CODE[pairing code / channel key<br/>transferred out-of-band, NOT in the URL]
    SECRET -->|SHA-256 'hisohiso.room_hash'| HASH[room_hash<br/>the server's routing key]
    SECRET -->|salt| KDF[PBKDF2-HMAC-SHA256<br/>600k iterations]
    CODE -->|password| KDF
    KDF -->|label …k_msg| KMSG[message key<br/>AES-256-GCM]
    KDF -->|label …k_knock| KKNOCK[knock key<br/>AES-256-GCM]
```

- **room_hash** is the only one the server sees. It's a one-way hash, so it
  can't be turned back into the secret or any of the keys.
- **message key** encrypts chat. Everyone with the secret *and* the pairing
  code derives the same key, so everyone admitted to the room reads everyone.
- **knock key** encrypts the little "hi, let me in" payload a newcomer sends.

**Why PBKDF2 and a separate pairing code (finding #93).** The old scheme was a
single fast SHA-256 of the secret, so anyone who had the **link alone** could
derive the content keys instantly — and, given one captured ciphertext, mount a
trivial offline attack. Now the keys also depend on a pairing code that travels
**out-of-band** (read off the terminal / typed on the phone, never in the URL),
and PBKDF2's 600k iterations make guessing it expensive. Daemon-minted rooms use
a generated high-entropy code; the 600k stretch is a one-time cost at join, not
per message. Payloads carry a version (`v:1`); a key derived under the old
scheme can't read a new payload, so a stale room fails loudly rather than
returning garbage.

For a peer chat room the pairing code is an **optional** channel key — leave it
blank and the room follows the plain "the link is the room" model (anyone with
the link who is *approved in* can read); set one and the link alone is no longer
enough. Peer rooms have no agent, so the stakes are message confidentiality, not
remote code execution.

## Encrypting a message

AES-256-GCM, fresh 12-byte nonce per message. The clever bit is the
*associated data* (AAD): it isn't encrypted, but the tag covers it, so it can't
be tampered with. hisohiso binds each ciphertext to its context:

```
AAD = room_hash + msg_type + msg_id
```

So a ciphertext from one room can't be replayed into another, and a message
can't be passed off as a different type. The server stores and forwards the
whole `{nonce, ciphertext}` blob as an opaque string. It can't read it.

Note that the AAD covers `room_hash`, `msg_type`, and `msg_id` — but **not** the
`from` attribution. The `from` field on each event that carries it
(`from = sha256(participant_token)`) is computed and stamped by the server from
the token in the request; it is not signed by the sender and is not bound into
the ciphertext. The server cannot read or forge message *content* (that needs
the message key `k_msg`, which it never has), but it can attach an arbitrary
`from` to a garbled/junk ciphertext, or relay a genuine ciphertext under a
different `from`. In other words: who-said-it is server-asserted; what-was-said
is end-to-end encrypted.

## The join handshake (the interesting part)

The problem: a newcomer needs a **participant token** (their proof they're
allowed to POST messages), but the token must be handed over *through the
server* without the server — or anyone watching the room's event stream — being
able to steal it.

The solution is an ephemeral key exchange layered on top, plus a one-time
"claim tag" so a sniffer can't race the real joiner. The exchange is hybrid: a
classic one (ECDH P-256) and a post-quantum one (ML-KEM-768) run side by side,
and both results feed the wrap key. Walk through it:

```mermaid
sequenceDiagram
    autonumber
    participant N as Newcomer
    participant S as Server
    participant A as Approver (a member)

    N->>N: generate ephemeral ECDH P-256 keypair<br/>and ephemeral ML-KEM-768 keypair
    N->>S: POST /knock { encrypted "hi", knock_pubkey, knock_kem_pubkey }
    Note right of N: keeps both private keys in memory
    S-->>A: knock event (carries both public keys)

    A->>A: generate own ephemeral keypair,<br/>ECDH with knock_pubkey → secret 1
    A->>A: ML-KEM encapsulate to knock_kem_pubkey<br/>→ secret 2 + kem_ct
    A->>A: HKDF(secret 1 || secret 2) → wrap key + claim tag
    A->>S: POST /approve { sha256(claim_tag) }
    S->>S: mint token (pending), store the claim-tag hash
    A->>A: AES-GCM encrypt { token, subscriber_jwt } with wrap key
    A->>S: POST /token { approver_pubkey, kem_ct, nonce, ciphertext }
    S-->>N: token event (only the lobby sees it)

    N->>N: ECDH(my privkey, approver_pubkey) → secret 1
    N->>N: ML-KEM decapsulate kem_ct → secret 2
    N->>N: HKDF → same wrap key + claim tag, decrypt the bundle
    N->>S: POST /presence with X-Chat-Claim-Tag: claim_tag
    S->>S: sha256(tag) matches stored hash? activate token. else burn it.
    Note over N: now a full participant
```

Why each defense is there:

- **Ephemeral hybrid wrap** — the token bundle is encrypted to a key only the
  newcomer and approver can derive. The server relays an opaque blob. A passive
  subscriber to the room's events learns nothing. Because the key needs both
  the ECDH secret and the ML-KEM secret, someone who records the handshake has
  to break both P-256 and ML-KEM to open it later.
- **The token isn't in the `approve` event.** That event is just a tombstone for
  the UI ("a join was approved"). The real secret travels as the wrapped
  `token` blob on a separate, lobby-only channel.
- **The claim tag** closes a race against a *passive* sniffer. Suppose someone
  sniffs the plaintext token off the wire (they shouldn't be able to — it's
  wrapped — but suppose). The token is minted *pending* and bound to
  `sha256(claim_tag)`. To activate it you must present the matching `claim_tag`,
  which is derived from the ECDH shared secret a passive observer never sees.
  First wrong claim **burns the token**; the legitimate joiner re-knocks and the
  passive attacker is locked out.

  **What it does *not* stop: an active server-side MITM.** The ephemeral pubkeys
  (`knock_pubkey`, `approver_pubkey`) are relayed unauthenticated — we cannot
  authenticate them without leaking room metadata to the zero-knowledge relay. A
  malicious relay can substitute its own `knock_pubkey`, complete the ECDH with
  the approver, and derive the wrap key *and* the claim tag itself, defeating the
  burn defense. The blast radius is bounded: the attacker gains **participation
  only** (the ability to POST), **never decryption** — the message key `k_msg` is
  derived from the room secret in the link and never crosses this handshake, so a
  MITM relay still sees only ciphertext. Detecting an injected participant is the
  job of approver review and the room roster, not the claim tag.

## What an eavesdropper actually sees

Put yourself in the position of someone who has tapped the network or even
owns the server:

| They have | Can they read messages? | Why not |
| --- | --- | --- |
| The room hash | No | It's a one-way hash; no key derives from it |
| Every ciphertext in the room | No | AES-256-GCM, key never sent to server |
| Control of the room's `from` attribution | They can spoof *who* sent, not *what* was sent | `from` is server-stamped and unsigned; content stays sealed under `k_msg` |
| The whole Mercure event stream | No | Same — only wrapped/encrypted blobs flow |
| A leaked subscriber JWT | They can *subscribe*, not *decrypt* | JWT gates delivery, not content; and it expires |
| An active relay (server MITM) | No — can only inject a *participant* | Can substitute the knock pubkey to capture a token, but k_msg never crosses the handshake; gains POST rights, not plaintext |
| The plaintext URL (the secret) | **Yes** | This is the one thing that matters — guard the link |

### What they *can* still observe (content stays confidential; metadata does not)

Reading messages is the wrong bar. Plenty of *metadata* leaks even though every
body stays encrypted. Be honest about who sees what:

| Observer | Can still see | How |
| --- | --- | --- |
| Anyone with a subscriber JWT | Per-sender timing and cadence inside one room | Every event carries a stable `from` (a `sha256` of the sender's participant token — a pseudonym, **not** the token itself) and a millisecond `ts`. Bodies are ciphertext, but "sender X sent at these times" is in the clear. |
| Anyone with a subscriber JWT | Room liveness and rough size | knock / approve / settings / destroy events flow as metadata, so the room's create → active → disband cadence is visible; and because each event is tagged with a per-sender `from` pseudonym, counting the distinct ones gives a rough headcount (no event ships an actual participant count). |
| The operator (owns the box) | IP ↔ token ↔ room correlation | A live request exposes the raw client IP, the participant token in the `X-Chat-Token` header, and the room hash in the URL — all three at once, in real time. At rest the DB keeps only hashes, but the operator watches requests, not just the DB. |

This is deliberate, not a gap to be plugged: the relay is **untrusted by design** and
routes by `room_hash`, so it necessarily sees that traffic exists, when, and from
where. The `from` hash is a per-sender pseudonym, so a subscriber can tell two
messages came from the same person without learning *who* that person is; the
operator, seeing the raw IP and token alongside it, can. What none of them get is
**content** — the messages themselves stay AES-256-GCM sealed.

See [server.md](server.md#what-the-server-can-and-cant-see) for the same picture
from the server's side.

## Post-quantum position

In December 2026 the NSA and the large AI labs urged everyone to move off RSA
and elliptic-curve cryptography sooner than planned. The worry is "record now,
decrypt later": someone stores today's traffic and breaks it once the maths
allows. Here is what hisohiso does about it.

- **Message content never depended on elliptic curves.** The message key and
  knock key come from PBKDF2-HMAC-SHA256 over the pairing code and the room
  secret, and messages are sealed with AES-256-GCM. Those are symmetric
  primitives, which the guidance leaves in place (AES-256 is the recommended
  strength). No message key ever crosses a key exchange.
- **The join handshake is hybrid: ECDH P-256 plus ML-KEM-768.** This was the
  one place that relied on an elliptic curve alone. The knocker now also
  publishes an ML-KEM-768 public key (`knock_kem_pubkey`); the approver
  encapsulates to it and returns the ciphertext (`kem_ct`). The wrap key and
  the claim tag come from HKDF-SHA256 over the ECDH secret followed by the
  ML-KEM secret, salted with SHA-256 of the ML-KEM public key and ciphertext.
  A recorded handshake opens only if both P-256 and ML-KEM-768 are broken.
  ML-KEM is the NIST standard (FIPS 203); the classic half stays so that a flaw
  found in the newer scheme does not make things worse than before.
- **Transport.** TLS to the server is outside this file's scope, but it is what
  hides metadata (room hash, token header, timing) from a network observer.
  The production endpoints negotiate the hybrid post-quantum key exchange
  (X25519MLKEM768) with clients that offer it.

Two limits, stated plainly:

- **Older clients fall back to ECDH only.** A knocker that sends no
  `knock_kem_pubkey`, or an approver that returns no `kem_ct`, gets the
  original ECDH-only handshake so mixed versions keep pairing. The hybrid
  handshake needs both ends updated: the web app updates itself, the CLI and
  daemon need `hisohiso update`. What a fallback handshake exposes to a future
  P-256 break is the participant token and subscriber JWT — participation at
  most, never decryption, the same bound as the active-relay case above.
- **A malicious relay can force the fallback** by stripping the ML-KEM fields.
  That is the same active relay that can already swap the knock public key, so
  it gains nothing new; a passive recorder cannot do it.

The handshake code is in `app/src/lib/crypto.ts` and `cli/src/lib/crypto.ts`
(they must match byte for byte), and `cli/src/lib/crypto-handshake.test.ts`
runs the two against each other.

The takeaway for users is blunt: **the link is the room.** Anyone you give it to
can read everything. Anyone you don't, can't. If a link leaks, disband and make
a new room.

Next: [server.md](server.md) — exactly what the server stores and exposes.
