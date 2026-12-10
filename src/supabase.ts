import { createClient } from '@supabase/supabase-js'

const supabaseUrl = import.meta.env.VITE_SUPABASE_URL as string | undefined
const supabaseAnonKey = import.meta.env.VITE_SUPABASE_ANON_KEY as string | undefined

export const supabaseConfigured = Boolean(
  supabaseUrl &&
    supabaseAnonKey &&
    !supabaseUrl.includes('your-project') &&
    !supabaseAnonKey.includes('your-anon'),
)

export const supabase = supabaseConfigured
  ? createClient(supabaseUrl!, supabaseAnonKey!, {
      auth: {
        persistSession: true,
        autoRefreshToken: true,
        // Keep identity tab-scoped so opening a second tab can create a second
        // anonymous chatter instead of reusing the same Supabase user.
        storage: window.sessionStorage,
      },
      realtime: {
        params: {
          eventsPerSecond: 20,
        },
      },
    })
  : null

export async function ensureAnonymousUser() {
  if (!supabase) {
    throw new Error('Supabase is not configured. Add VITE_SUPABASE_URL and VITE_SUPABASE_ANON_KEY to .env.local.')
  }

  const {
    data: { user },
  } = await supabase.auth.getUser()

  if (user) return user.id

  const { data, error } = await supabase.auth.signInAnonymously()
  if (error) {
    throw new Error(
      error.message.includes('anonymous')
        ? 'Anonymous sign-in is not enabled in your Supabase project.'
        : error.message,
    )
  }
  if (!data.user) throw new Error('Could not create an anonymous session.')
  return data.user.id
}
