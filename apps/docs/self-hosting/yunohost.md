# YunoHost

SilentSuite is not in the YunoHost app catalogue yet. Install the package from the SilentSuite repository (YunoHost 12.1.17 or later, amd64).

Give SilentSuite a domain or subdomain of its own, and get a trusted certificate for it:

```bash
sudo yunohost domain add cal.example.org
sudo yunohost domain cert install cal.example.org
```

Then install:

```bash
git clone --depth 1 https://github.com/silentsuite-io/silentsuite
sudo yunohost app install ./silentsuite/self-host/yunohost/silentsuite_ynh --args "domain=cal.example.org&init_main_permission=all_users"
```

Replace `cal.example.org` with your domain everywhere. It must be reachable on the standard HTTPS port 443. YunoHost warns that the app is not in its catalogue and asks you to confirm.

## Create your account

1. Sign in to the YunoHost portal as an administrator, then open `https://cal.example.org/signup` in the same browser.
2. Enter the installation password: `sudo yunohost app setting silentsuite owner_password`.
3. Choose your own account password. It encrypts your data and cannot be recovered.

## Update

Back up, get the current package and upgrade:

```bash
sudo yunohost backup create --apps silentsuite
git -C silentsuite pull
sudo yunohost app upgrade silentsuite -F ./silentsuite/self-host/yunohost/silentsuite_ynh
```

More: see the [YunoHost package notes](https://github.com/silentsuite-io/silentsuite/blob/main/self-host/yunohost/silentsuite_ynh/doc/ADMIN.md).
