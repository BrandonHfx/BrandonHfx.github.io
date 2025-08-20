import { createClient } from '@supabase/supabase-js'

const supabaseUrl = 'https://bkkxqycigwahyoxtpolz.supabase.co'
const supabaseAnonKey = 'REMOVED-SECRET'

export const supabase = createClient(supabaseUrl, supabaseAnonKey)