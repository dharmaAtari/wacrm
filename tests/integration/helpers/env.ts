// Settings for the integration tests. Nothing is defaulted and nothing is
// skipped: a missing value fails the run.

const LOCAL_HOSTS = new Set(['127.0.0.1', 'localhost'])

export interface IntegrationEnv {
  supabaseUrl: string
  anonKey: string
  serviceKey: string
  appUrl: string
}

export function readEnv(
  source: Record<string, string | undefined> = process.env
): IntegrationEnv {
  const required = (name: string) => {
    const value = source[name]
    if (!value) throw new Error(`Integration tests need ${name} to be set.`)
    return value
  }

  // The tests create and delete logins with the service-role key, and send
  // session cookies to the app, so both must be on this machine.
  const local = (name: string) => {
    const value = required(name)
    if (!LOCAL_HOSTS.has(new URL(value).hostname)) {
      throw new Error(`${name} must be on this machine (127.0.0.1 or localhost).`)
    }
    return value
  }

  return {
    supabaseUrl: local('NEXT_PUBLIC_SUPABASE_URL'),
    anonKey: required('NEXT_PUBLIC_SUPABASE_ANON_KEY'),
    serviceKey: required('SUPABASE_SERVICE_ROLE_KEY'),
    appUrl: local('INTEGRATION_APP_URL'),
  }
}
