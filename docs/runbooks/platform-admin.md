# Platform admin: first setup and lost two-factor

For the owner of the service, on the local stack. The platform admin can
create and manage every organization, so treat this login as the most
valuable one you have.

Steps 3 and 4 need the admin screens (`/admin`). Do steps 2 to 4 only when
`http://localhost:5600/admin/mfa` exists, and do them in one sitting.

## 1. Restart the local stack once

Needed so that two-factor login, the 24-hour link life and the new password
email take effect. Your data is kept. You need Docker Desktop running and
Node.js. In PowerShell:

```powershell
cd "C:\Personal Project\wacrm"
npx --yes supabase@2.113.0 stop
npx --yes supabase@2.113.0 start -x "vector,logflare"
```

- Never add `--no-backup` to `stop`, and never run `db reset`. Both erase
  your data.
- Use these commands, not the `docker compose -f docker-compose.supabase.yml`
  ones. Started that way, the password email is broken, because the template
  file does not reach the mail service. The same applies to any later start.
- `start` prints secret keys. Do not copy them into a file, chat or
  screenshot.

To check it worked: on `http://localhost:5600/forgot-password`, ask for a
reset for a login of yours, then open the mail catcher at
`http://127.0.0.1:45324`. The email's subject is "Set or reset your
password", and its link starts with
`http://localhost:5600/auth/callback?token_hash=`.

## 2. Create a login used for nothing else

Use an email address that is not your everyday one and does not own or
belong to any business in the CRM.

1. Open Studio at `http://127.0.0.1:45323`.
2. Go to **Authentication**, then **Users**, then **Add user**, then
   **Create new user**.
3. Enter the email and a long password from your password manager, and tick
   **Auto Confirm User**.

## 3. Make that login the platform admin

In Studio, open **SQL Editor**. Replace `ADMIN_EMAIL` with the address from
step 2 (keep the quotes) and run:

```sql
INSERT INTO public.platform_admins (user_id, email, role)
SELECT id, email, 'owner' FROM auth.users WHERE email = 'ADMIN_EMAIL';
```

It must report **1 row**. If it reports 0, the address does not match the
login; check the spelling (use lower case) and run it again.

No screen or script in the app can do this. That is on purpose.

## 4. Turn on two-factor straight away

Until a two-factor code is set up, anyone who learns the password could set
up their own. So do this now:

1. Sign in at `http://localhost:5600/login` with the admin login.
2. Open `http://localhost:5600/admin/mfa`.
3. Scan the QR code with your authenticator app and enter the 6-digit code.
4. Add a second one on a **different device** (a second phone, or a password
   manager). It is your spare if the first is lost.

The admin screens ask for a code again after 12 hours.

## 5. A lost two-factor device

If you still have the other one, sign in with it. Then remove the lost one in
Studio's **SQL Editor**. First list them:

```sql
SELECT f.id, f.friendly_name, f.status, f.created_at
FROM auth.mfa_factors f
JOIN auth.users u ON u.id = f.user_id
WHERE u.email = 'ADMIN_EMAIL'
ORDER BY f.created_at;
```

Then remove the lost one, using its `id` from the list:

```sql
DELETE FROM auth.mfa_factors
WHERE id = 'FACTOR_ID'
  AND user_id = (SELECT id FROM auth.users WHERE email = 'ADMIN_EMAIL');
```

Then end every signed-in session of the admin login, so that the lost device
cannot keep one:

```sql
DELETE FROM auth.sessions
WHERE user_id = (SELECT id FROM auth.users WHERE email = 'ADMIN_EMAIL');
```

A session that is already open can keep working for up to an hour. If the
device may have been stolen, change the admin password too.

If you have lost **both**, run the second statement once for each `id`, then
do step 4 again at once.
