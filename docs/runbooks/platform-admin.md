# Platform admin: first setup and lost two-factor

For the owner of the service, on the local stack. The platform admin can
create and manage every organization, so treat this login as the most
valuable one you have.

Step 4 needs the admin screens (`/admin`). Do steps 2 to 4 only when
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
  ones. Started that way, the password email is likely broken, because the template
  file does not reach the mail service. The same applies to any later start.
- `start` prints secret keys. Do not copy them into a file, chat or
  screenshot.

To check it worked: on `http://localhost:5600/forgot-password`, ask for a
reset for a login of yours, then open the mail catcher at
`http://127.0.0.1:45324`. The email's subject is "Set or reset your
password", and its link starts with
`http://localhost:5600/auth/callback?token_hash=`.

## 2. Create a login used for nothing else

### First, close the local database to other machines

The local stack listens on your whole network, and its database page (Studio)
asks for no password. Before the admin login exists, block those ports. Open
PowerShell **as administrator** (right-click, **Run as administrator**) and
run:

```powershell
New-NetFirewallRule -DisplayName "Fgito block local database" -Direction Inbound -Protocol TCP -LocalPort 45321-45324 -Action Block
```

The rule stays after a restart of the computer. You still reach everything
from this computer. To check it, open `http://YOUR_COMPUTER_ADDRESS:45323`
from another device on the same network: the page must not load.

### Then create the login

Use an email address that is not your everyday one and does not own or
belong to any business in the CRM.

1. Open Studio at `http://127.0.0.1:45323`.
2. Open **SQL Editor**, replace `ADMIN_EMAIL` with the address (keep the
   quotes) and run:

   ```sql
   SELECT id, email, created_at FROM auth.users WHERE lower(email) = lower('ADMIN_EMAIL');
   ```

   It must show **no rows**. If the address already exists, **stop and use
   another**. Someone else may know its password or have set up its
   two-factor code.
3. Go to **Authentication**, then **Users**, then **Add user**, then
   **Create new user**.
4. Enter the email and a long password from your password manager (without a
   `'` character), and tick **Auto Confirm User**.

## 3. Make that login the platform admin

First look at the login you just made. In **SQL Editor**, replace
`ADMIN_EMAIL` (write it in lower case) and run:

```sql
SELECT u.id,
       u.created_at,
       now() - u.created_at AS age,
       u.last_sign_in_at,
       (SELECT count(*) FROM auth.mfa_factors f WHERE f.user_id = u.id) AS factor_count
FROM auth.users u
WHERE u.email = 'ADMIN_EMAIL';
```

Go on only if it shows **one row** where all of these are true:

- `age` is a few minutes: you created it just now;
- `last_sign_in_at` is empty (`NULL`): nobody has signed in with it;
- `factor_count` is `0`: nobody has set up a two-factor code on it.

If any of them is not true, stop. Do not make this login the admin; start
step 2 again with another address.

Then copy the `id` from that row, put it in place of `LOGIN_ID`, and run:

```sql
INSERT INTO public.platform_admins (user_id, email, role)
SELECT id, email, 'owner' FROM auth.users WHERE id = 'LOGIN_ID'
RETURNING user_id, email, role;
```

It must show **one row** with your admin address. No screen or script in the
app can do this. That is on purpose.

## 4. Turn on two-factor straight away

Until a two-factor code is set up, anyone who learns the password could set
up their own. So do this now:

1. Sign in at `http://localhost:5600/login` with the admin login.
2. Open `http://localhost:5600/admin/mfa`.
3. Scan the QR code with your authenticator app and enter the 6-digit code.
4. Add a second one on a **different device** (a second phone, or a password
   manager). It is your spare if the first is lost.
5. Check that the only codes on the login are your two. In **SQL Editor**:

   ```sql
   SELECT f.id, f.friendly_name, f.factor_type, f.status, f.created_at
   FROM auth.mfa_factors f
   JOIN auth.users u ON u.id = f.user_id
   WHERE u.email = 'ADMIN_EMAIL'
   ORDER BY f.created_at;
   ```

   It must show **exactly two rows**, both `verified`, both created by you
   just now. If there is any other row, or the page in step 2 asked for a
   code before you had set one up, follow section 6 from its first step.

The admin screens ask for a code again after 12 hours.

## 5. Changing the admin password

Once two-factor is on, a password reset link alone cannot change the
password: a code is needed first. (To be confirmed when the `/admin/mfa`
screen exists.)

1. Ask for a link on `http://localhost:5600/forgot-password`.
2. Open the link from the mail catcher at `http://127.0.0.1:45324`, in the
   same browser. Do not save on the page it shows yet.
3. Go to `http://localhost:5600/admin/mfa` and enter a code.
4. Open `http://localhost:5600/reset-password` and set the new password.

## 6. A lost or stolen device, or both codes lost

Do all of these, in this order. Use Studio's **SQL Editor** and replace
`ADMIN_EMAIL` with the admin address in every statement.

1. Switch the admin off, so that nobody can use the admin screens meanwhile:

   ```sql
   UPDATE public.platform_admins
   SET disabled_at = now()
   WHERE user_id = (SELECT id FROM auth.users WHERE email = 'ADMIN_EMAIL')
   RETURNING email, disabled_at;
   ```

   It must show **one row** with a time in `disabled_at`.
2. End every signed-in session of the admin login:

   ```sql
   DELETE FROM auth.sessions
   WHERE user_id = (SELECT id FROM auth.users WHERE email = 'ADMIN_EMAIL')
   RETURNING id, created_at;
   ```

3. Remove the lost codes. First list them:

   ```sql
   SELECT f.id, f.friendly_name, f.factor_type, f.status, f.created_at
   FROM auth.mfa_factors f
   JOIN auth.users u ON u.id = f.user_id
   WHERE u.email = 'ADMIN_EMAIL'
   ORDER BY f.created_at;
   ```

   Then run this once for each lost one, with its `id` in place of
   `FACTOR_ID`. If both are lost, or you are not sure which one is which, or
   there is one you do not recognise, remove them all.

   ```sql
   DELETE FROM auth.mfa_factors
   WHERE id = 'FACTOR_ID'
     AND user_id = (SELECT id FROM auth.users WHERE email = 'ADMIN_EMAIL')
   RETURNING id, friendly_name;
   ```

4. Change the password. A reset link cannot be used here (a code would be
   needed, and the admin is switched off), so set it in SQL. Make a new long
   password in your password manager, without a `'` character, put it in
   place of `NEW_PASSWORD`, and run:

   ```sql
   UPDATE auth.users
   SET encrypted_password = extensions.crypt('NEW_PASSWORD', extensions.gen_salt('bf', 10)),
       updated_at = now()
   WHERE email = 'ADMIN_EMAIL'
   RETURNING email, updated_at;
   ```

   It must show **one row**. Then delete the statement, with the password in
   it, from the SQL editor, and do not save it.
5. End the sessions again, in case someone signed in before the password
   changed:

   ```sql
   DELETE FROM auth.sessions
   WHERE user_id = (SELECT id FROM auth.users WHERE email = 'ADMIN_EMAIL')
   RETURNING id, created_at;
   ```

   Then **wait one full hour**. A session that was already open can keep
   working for that long.
6. Switch the admin back on, and set up two-factor **at once** (the next
   step), not later:

   ```sql
   UPDATE public.platform_admins
   SET disabled_at = NULL
   WHERE user_id = (SELECT id FROM auth.users WHERE email = 'ADMIN_EMAIL')
   RETURNING email, disabled_at;
   ```

   It must show **one row** with `disabled_at` empty.
7. Sign in with the new password and open `http://localhost:5600/admin/mfa`.
   If you kept a code, enter it and add a second one. If you removed both,
   set up two as in section 4. Then run the check in section 4, step 5: it
   must show exactly your two.
