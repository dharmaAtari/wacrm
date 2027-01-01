# Platform admin: first setup and lost two-factor

For the owner of the service, on the local stack. The platform admin can
create and manage every organization, so treat this login as the most
valuable one you have.

Write every email address in this runbook in lower case.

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

To check it worked: sign out of the app first if you are signed in (your name
at the top right, then **Sign out**), because a signed-in visitor is sent to
the dashboard instead. Then on `http://localhost:5600/forgot-password`, ask
for a reset for a login of yours, and open the mail catcher at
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
from another device on the same network: the page must not load. **If it
loads, stop. Do not create the admin login or go any further** until it no
longer loads.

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
password: a code is needed first. (Not yet confirmed on a running stack.)

1. Sign out first (on `/admin`, the **Sign out** button at the top right;
   in the CRM, your name, then **Sign out**), then ask
   for a link on `http://localhost:5600/forgot-password`.
2. Open the link from the mail catcher at `http://127.0.0.1:45324`, in the
   same browser. Do not save on the page it shows yet.
3. Go to `http://localhost:5600/admin/mfa` and enter a code.
4. Open `http://localhost:5600/reset-password` and set the new password.

## 6. A lost or stolen device, or both codes lost

Do all of these, in this order. Run the SQL in Studio's **SQL Editor**, one
block at a time.

Once the app sends real email, secure the admin's mailbox before you start:
change its password, turn on two-factor for it and sign it out everywhere.
Whoever can read that mailbox can ask for a new password link.

1. Find the admin's id. Replace `ADMIN_EMAIL` with the admin address:

   ```sql
   SELECT user_id, email, disabled_at
   FROM public.platform_admins
   WHERE email = 'ADMIN_EMAIL';
   ```

   It must show **one row**. If it shows none, **stop: nothing has been
   switched off**. Check the spelling, in lower case, and run it again.

   Copy the `user_id`. Put it in place of `ADMIN_ID` in every statement
   below.
2. Switch the admin off, so that nobody can use the admin screens meanwhile:

   ```sql
   UPDATE public.platform_admins
   SET disabled_at = now()
   WHERE user_id = 'ADMIN_ID'
   RETURNING email, disabled_at;
   ```

   It must show **one row** with a time in `disabled_at`.
3. End every signed-in session of the admin login:

   ```sql
   DELETE FROM auth.sessions
   WHERE user_id = 'ADMIN_ID'
   RETURNING id, created_at;
   ```

   Then cancel any password or sign-in link that is still waiting to be used:

   ```sql
   DELETE FROM auth.one_time_tokens
   WHERE user_id = 'ADMIN_ID'
   RETURNING token_type, created_at;
   ```

   Then cancel any sign-in that is still half finished:

   ```sql
   DELETE FROM auth.flow_state
   WHERE user_id = 'ADMIN_ID'
   RETURNING authentication_method, created_at;
   ```

   No rows is fine for any of the three: there was nothing to remove.
4. Remove the lost codes. First list them:

   ```sql
   SELECT id, friendly_name, factor_type, status, created_at
   FROM auth.mfa_factors
   WHERE user_id = 'ADMIN_ID'
   ORDER BY created_at;
   ```

   Then run this once for each lost one, with its `id` in place of
   `FACTOR_ID`. If both are lost, or you are not sure which one is which, or
   there is one you do not recognise, remove them all.

   ```sql
   DELETE FROM auth.mfa_factors
   WHERE id = 'FACTOR_ID' AND user_id = 'ADMIN_ID'
   RETURNING id, friendly_name;
   ```

5. Change the password. A reset link cannot be used here (a code would be
   needed, and the admin is switched off). **Do not type the new password into
   Studio**: Studio saves what you type to files in `supabase/snippets`. Use a
   terminal instead.

   Make a new long password in your password manager. Then in PowerShell:

   ```powershell
   docker exec -it supabase_db_fgito-wacrm psql -U postgres -d postgres
   ```

   At the `postgres=>` prompt, type this line and press Enter:

   ```
   \prompt 'New password: ' pw
   ```

   At `New password:`, paste the new password and press Enter. **It shows on
   the screen**, so make sure nobody is watching and you are not sharing your
   screen. Then paste this, with the admin's id in place of `ADMIN_ID`, and
   press Enter. Leave `$1` and the last line, `\bind :pw \g`, exactly as they
   are, with no quotes around `:pw` and no semicolon before that line. They
   send the password apart from the statement, so a statement that fails does
   not write it to the database log. Keep the two `SET` lines too: the
   database logs any statement that takes more than 10 seconds, and without
   them the log could include the password:

   ```sql
   SET auto_explain.log_parameter_max_length = 0;
   SET auto_explain.log_verbose = off;
   UPDATE auth.users
   SET encrypted_password = extensions.crypt($1, extensions.gen_salt('bf', 10)),
       updated_at = now()
   WHERE id = 'ADMIN_ID' AND length($1) >= 12
   RETURNING email, updated_at
   \bind :pw \g
   ```

   It must show `SET` twice, then **one row** and `UPDATE 1`. If either `SET`
   shows an error instead, the password may be in the database log: once the
   error is fixed,
   do this step again with a new password. `UPDATE 0` means nothing was
   changed: the password is shorter than 12 characters, or the `\prompt` line
   was not run in this window (do both again), or the id is wrong. Type `\q`
   and press Enter, then close the PowerShell window so that the password is no
   longer on screen.
6. End the sessions and links again, in case someone signed in or asked for a
   link before the password changed:

   ```sql
   DELETE FROM auth.sessions
   WHERE user_id = 'ADMIN_ID'
   RETURNING id, created_at;
   ```

   ```sql
   DELETE FROM auth.one_time_tokens
   WHERE user_id = 'ADMIN_ID'
   RETURNING token_type, created_at;
   ```

   ```sql
   DELETE FROM auth.flow_state
   WHERE user_id = 'ADMIN_ID'
   RETURNING authentication_method, created_at;
   ```

   Then **wait one full hour**. A session that was already open can keep
   working for that long.
7. After the hour, run all three deletes once more:

   ```sql
   DELETE FROM auth.sessions
   WHERE user_id = 'ADMIN_ID'
   RETURNING id, created_at;
   ```

   ```sql
   DELETE FROM auth.one_time_tokens
   WHERE user_id = 'ADMIN_ID'
   RETURNING token_type, created_at;
   ```

   ```sql
   DELETE FROM auth.flow_state
   WHERE user_id = 'ADMIN_ID'
   RETURNING authentication_method, created_at;
   ```

   If the first one shows **any row**, someone signed in after the password
   changed. **Stop**: secure the admin's mailbox (see the top of this
   section) and start again from step 3.

   Then list the codes again, because one may have been added since step 4:

   ```sql
   SELECT id, friendly_name, factor_type, status, created_at
   FROM auth.mfa_factors
   WHERE user_id = 'ADMIN_ID'
   ORDER BY created_at;
   ```

   Delete every one that you did not keep, with the `DELETE` in step 4. Go on
   only when the list shows nothing but the codes you kept (no rows if you
   removed them all).
8. Switch the admin back on, and set up two-factor **at once** (the next
   step), not later:

   ```sql
   UPDATE public.platform_admins
   SET disabled_at = NULL
   WHERE user_id = 'ADMIN_ID'
   RETURNING email, disabled_at;
   ```

   It must show **one row** with `disabled_at` empty.
9. Sign in with the new password and open `http://localhost:5600/admin/mfa`.
   If you kept a code, enter it and add a second one. If you removed both,
   set up two as in section 4. Then run the check in section 4, step 5: it
   must show exactly your two.

## 7. Suspend, reactivate, resend

These are buttons, so no SQL is needed. Your admin login needs the `owner`
role. Open `http://localhost:5600/admin/organizations` and click the
organization's name. A button shows only in the statuses where it applies.
Every change is listed under **Activity log**.

**Suspend.** Click **Suspend**, choose a reason and confirm with **Suspend
organization**. Its users can then view their data, but cannot change it or
send messages. Choose **Breaks the rules** if a payment must not lift it.

**Reactivate.** For a suspended or cancelled organization, **Reactivate**
makes it active. For a suspended one, **Restart trial** puts it back on trial
instead: a trial end date still ahead is kept, and a passed one is replaced by
a new trial of the same length. Both act at once, with no confirmation.

Both also erase the **Breaks the rules** mark. On a suspended organization the
mark can only be added by cancelling it with that reason; on a cancelled one
the screen cannot add it. **Suspend** is not offered for a pending organization.

**Resend setup email.** Shown only while the owner has never signed in (not
for a pending organization). It sends a new link to the owner's login email;
the link works once, for 24 hours. The limit is 3 an hour for each
organization, and failed attempts count. An owner who has signed in before
uses **Forgot password?** on the sign-in page.
