import { assertNoTestLogins } from './users'

// Runs once before any test file. Reading the settings also refuses a
// Supabase or app that is not on this machine.
export default async function setup() {
  await assertNoTestLogins()
}
