# Pin Glide Receiver Core

Platform-agnostic Receiver engine and FFI distribution boundary shared across Pin Glide Receiver hosts.

## Receiver Domain

**Account**:
An authenticated user identity that owns **Senders**, **Receivers**, and their **Pairings** on the **Service**.
_Avoid_: User profile, login

**Service**:
The Pin Glide relay and coordination backend (`pin-glide-service`) that brokers **Enrollment**, **Pairing** sessions, **Receiver Recovery**, **Delivery**, and Built-in model credentials.
_Avoid_: Server, cloud, API

**Sender**:
A phone device authorized under an **Account** that encrypts and forwards SMS messages to paired **Receivers**.
_Avoid_: Phone, Android client, peer

**Receiver**:
A desktop or tablet endpoint registered with the **Service** that holds local **Pairing** keys and receives encrypted messages from one or more **Senders**.
_Avoid_: Client, app, listener

**Host**:
The platform-specific application shell (such as `pin-glide-windows` or `pin-glide-mac`) that embeds Receiver Core and supplies UI, OS lifecycle events, local storage paths, and secret protection.
_Avoid_: Frontend, wrapper, shell

**Pairing**:
An active, mutually confirmed cryptographic association between one **Sender** and one **Receiver**, identified by a Pairing ID and local **Sender** name.
_Avoid_: Link, bond, connection

**Provisional Pairing**:
A newly negotiated **Pairing** whose protected key is staged locally before confirmation finishes and promoted atomically once both sides confirm.
_Avoid_: Pending pairing, draft pairing, temp key

**Enrollment**:
The first-time registration flow (`new_receiver`) that binds a new **Receiver** to its first **Sender**, redeems its Receiver credential, and commits registration upon the first authenticated **Delivery** connection.
_Avoid_: Onboarding, signup, setup

**Receiver Recovery**:
The explicit flow (`recover_receiver`) that issues a replacement Receiver credential for an existing **Receiver** through an authorized **Sender** and reconciles surviving **Pairings** without creating a new **Receiver**.
_Avoid_: Re-registration, repair, restore

**Delivery**:
An encrypted v2 message frame relayed by the **Service** to a **Receiver** for authentication, decryption, and **Host** presentation.
_Avoid_: Push, notification, packet

**Receipt**:
An acknowledgment sent by the **Receiver** to the **Service** confirming that a **Delivery** has been accepted into ordered authentication.
_Avoid_: Ack, confirmation

**Original**:
An authenticated, decrypted SMS message carrying its arrival sequence, source timestamp, and local **Sender** name for immediate **Host** display.
_Avoid_: Plaintext SMS, raw message

**Latest OTP**:
The most recent nonempty extracted verification code retained in memory across active **Pairings**, ordered by source time and arrival sequence.
_Avoid_: Last code, cached OTP

**Unlock Candidate**:
The single most recent qualifying **Original** retained in memory during a locked OS session so at most one popup appears when the **Host** unlocks.
_Avoid_: Queued popup, missed SMS

**AI Extraction**:
Optional asynchronous verification-code extraction run after local screening against either the Built-in **Service**-issued credential or a user-configured Custom model endpoint.
_Avoid_: OCR, parsing, LLM lookup

## Contract and Distribution

**Service Contract**:
The pinned OpenAPI and AsyncAPI specifications from a specific `pin-glide-service` release tag used to generate and verify the Core HTTP and WebSocket crates.
_Avoid_: API spec, schema

**Core Source Bundle**:
The deterministic, SHA-256 verified first-party Rust archive (`receiver-core-source-vX.Y.Z.tar.gz`) published on each release for Rust **Hosts**.
_Avoid_: Source tarball, vendor bundle

**Core FFI Artifact**:
A production-only prebuilt binary package (such as the Apple Silicon `ReceiverCoreFFI` `XCFramework`) built from `receiver-core-ffi` with default features only.
_Avoid_: Native library, SDK binary

**Swift Bindings Archive**:
The generated Swift source archive (`receiver-core-swift-vX.Y.Z.tar.gz`) published in strict lockstep with the Apple Silicon **Core FFI Artifact**.
_Avoid_: Swift wrapper, generated glue

**Release Manifest**:
The machine-readable `release-manifest.json` published with every release recording tag, commit, toolchain, UniFFI version, **Service Contract** pin, and per-asset SHA-256 digests.
_Avoid_: Checksum file, release metadata

**Release Proposal**:
The automated `auto-release -> main` pull request that proposes the next SemVer release version and changelog and triggers target-platform CI verification before manual merge.
_Avoid_: Release branch, version PR

**Rust-Only Allowlist**:
The minimal, version-controlled list in `crates/receiver-core-ffi/api-parity.json` naming Rust-**Host**-only public primitives explicitly exempted from FFI export.
_Avoid_: Ignore list, FFI exceptions
