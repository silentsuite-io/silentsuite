# CasaOS and ZimaOS

SilentSuite is not in the CasaOS app store yet. Install it as a custom app:

1. Copy the [SilentSuite compose file](https://raw.githubusercontent.com/silentsuite-io/silentsuite/main/self-host/casaos/SilentSuite/docker-compose.yml).
2. On CasaOS, click **+** in the dashboard, then **Install a customized app** › **Import**. On ZimaOS, open **App Center**, then **Install a Customized App** › **Import**.
3. Paste the file, click **Submit**, then **Install**.

SilentSuite listens on port `39128`. Put it behind your own HTTPS reverse proxy or tunnel before you sign up: sign-up only works over HTTPS, and CasaOS and ZimaOS do not add it.

## Create your account

1. Open your own HTTPS address and choose **Sign up**. app.silentsuite.io can't connect to this installation.
2. Enter the installation password from `/DATA/AppData/silentsuite/installation-password/password.txt` (Files app).
3. Choose your own account password. It encrypts your data and cannot be recovered.

## Update

CasaOS offers no update for an app you install this way. Back up before you change anything.

Proxy settings, backup and restore: see the [CasaOS package notes](https://github.com/silentsuite-io/silentsuite/blob/main/self-host/casaos/README.md).
