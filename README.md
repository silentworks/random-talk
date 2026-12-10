# TwoStrangers clone

An anonymous one-to-one text chat inspired by twostrangers.pages.dev, implemented with React, Vite, and Supabase.

- No visible sign-up: Supabase anonymous auth creates the user session.
- Postgres `matchmake()` pairs waiting users inside a transaction.
- Supabase postgres changes notify the waiting user when a match is created.
- Supabase Realtime presence powers the online count and disconnect detection.
- Supabase Realtime broadcast relays messages and typing state without storing messages.

## Supabase setup

1. Create a Supabase project.
2. In **Authentication → Sign In / Providers**, enable **Anonymous sign-ins**.
3. Run `supabase/migrations/20251210203000_create_twostrangers.sql` in the SQL editor, or apply it with the Supabase CLI.
4. In **Project Settings → API**, copy the project URL and anon key.
5. Create `.env.local` from `.env.example` and fill in those values.

## Run locally

```sh
npm install
npm run dev
```

Open the app in two browser tabs, windows, or devices to test matching. Sessions are tab-scoped so each tab can receive its own anonymous identity. Messages are intentionally not written to Postgres.
