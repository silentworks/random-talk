# Random Talk

Random Talk is an anonymous one-to-one text and voice-note chat implemented with React, Vite, and Supabase.

- No visible sign-up: Supabase anonymous auth creates the user session.
- Postgres `matchmake()` pairs waiting users inside a transaction.
- Supabase postgres changes notify the waiting user when a match is created.
- Supabase Realtime presence powers the online count and disconnect detection.
- Supabase Realtime broadcast relays encrypted text, encrypted voice notes, and typing state without storing messages.

## Message encryption

Each room creates ephemeral browser-side ECDH P-256 key pairs. The peers exchange only their public keys through Realtime presence, derive a shared AES-GCM-256 key with WebCrypto, and send ciphertext plus a random IV in message broadcasts. Voice notes are recorded locally with `MediaRecorder`, limited to 15 seconds, encrypted as binary audio, and base64-encoded only so the ciphertext can travel in a JSON realtime payload. Base64 is transport encoding, not the encryption mechanism. Plaintext messages and unencrypted audio are never sent to Supabase or stored in Postgres. Realtime's optional replay/persist feature is not enabled, so broadcast payloads are delivered to connected browsers and then dropped. As with any anonymous key exchange without identity verification, this protects the relay from passive plaintext access but cannot by itself prove that neither peer is being impersonated by an active man-in-the-middle.

## Supabase setup

1. Create a Supabase project.
2. In **Authentication → Sign In / Providers**, enable **Anonymous sign-ins**.
3. Run `supabase/migrations/20251210203000_create_random_talk.sql` in the SQL editor, or apply it with the Supabase CLI.
4. In **Project Settings → API**, copy the project URL and anon key.
5. Create `.env.local` from `.env.example` and fill in those values.

## Run locally

```sh
npm install
npm run dev
```

Open the app in two browser tabs, windows, or devices to test matching. Sessions are tab-scoped so each tab can receive its own anonymous identity. Messages are intentionally not written to Postgres.
