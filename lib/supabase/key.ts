/**
 * Browser-safe Supabase key. Prefers the new publishable key
 * (`sb_publishable_...`) and falls back to the legacy anon key, which Supabase
 * retires in early 2027. Both are read as literal `process.env.NEXT_PUBLIC_*`
 * accesses so Next.js inlines them at build time.
 */
export const supabaseKey = (process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY ||
  process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY)!;
