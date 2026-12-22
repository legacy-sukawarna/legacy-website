import { Database } from "@/lib/database.types";
import { createBrowserClient } from "@supabase/ssr";
import { supabaseKey } from "@/lib/supabase/key";

export const createClient = () =>
  createBrowserClient<Database>(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    supabaseKey
  );
