# Admin Dashboard

The SilentSuite server includes a built-in admin panel powered by Django.

## Accessing the Admin Panel

The admin panel is disabled by default: the installer writes `ETEBASE_DISABLE_DJANGO_ADMIN=true` to `.env`, and the server does not register the `/admin/` route while that is set. To enable it, set `ETEBASE_DISABLE_DJANGO_ADMIN=false` in `.env` and recreate the server container:

```bash
docker compose up -d --force-recreate server
```

Only enable it when you need it, and protect `/admin/` with your reverse proxy or an access gateway before exposing it on your public sync domain.

Then go to `https://your-domain/admin/` and log in with the `SUPER_USER` and `SUPER_PASS` credentials from your `.env` file. These credentials open the Django admin panel only; they are not a SilentSuite account for the app. The first account to sign up through the app is an ordinary user account; signing up does not make it a server administrator. The admin login is a separate user, created by the server container at startup from `SUPER_USER` and `SUPER_PASS`.

If you [host the web app too](./quick-start.md#host-the-web-app-too), your reverse proxy must also send `/admin/` and `/static/` to port 3735. Otherwise the web app answers `/admin/` itself.

If you're testing locally without a reverse proxy: `http://localhost:3735/admin/`

## What You Can Do

You can see who has an account and delete accounts.

::: warning Don't add app accounts here
A user you create in this panel can't sign in to SilentSuite, and that name is then taken. People create their own account in the app.
:::

## Add Another Person

If you [closed signups](./quick-start.md#_5-close-signups), open them again for a moment:

1. Set `ETEBASE_DISABLE_SIGNUP=false` in `.env` and run `docker compose up -d --force-recreate server`.
2. The person signs up in the app with your server address.
3. Run `./close-signups.sh`.

## Delete a User

User deletion is a Django admin action:

1. Enable the admin panel as described above.
2. Go to `https://your-domain/admin/` and log in with your `SUPER_USER` and `SUPER_PASS` credentials.
3. Open **Users**, select the account, and delete it. App accounts are the users people created by signing up in the app; leave the `SUPER_USER` row alone.
4. Set `ETEBASE_DISABLE_DJANGO_ADMIN=true` in `.env` again and recreate the server container to hide the panel.

Deleting an app account removes the user and the collections they own from
the database. With the default storage layout, releases after v0.6.2-beta then
remove the encrypted files for those collections. v0.6.2-beta and older keep
the files. They can also remain after an interrupted or failed cleanup.
If you set a custom `CHUNK_PATH_FUNC`, you manage file cleanup yourself.

See [Uninstalling](./uninstalling.md) if you are taking the server down.

## Feature Access

A self-hosted server has no subscription tiers. Some optional features need extra server setup.

## Creating Additional Admin Users

```bash
docker exec -it silentsuite-server python manage.py createsuperuser
```

Follow the prompts to set a username, email, and password.

## Resetting the Admin Password

If you've lost your admin password:

```bash
docker exec -it silentsuite-server python manage.py changepassword admin
```

Replace `admin` with your `SUPER_USER` name if you changed it.
