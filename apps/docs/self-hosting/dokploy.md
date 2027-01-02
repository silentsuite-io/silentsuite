# Dokploy

SilentSuite is in the Dokploy template catalogue.

1. In a project, choose **Create Service** › **Template**.
2. Search for **SilentSuite** and click **Create**. Older Dokploy versions ask you to confirm.
3. In the new service, open **Domains**. Set your domain, turn on **HTTPS** with **Let's Encrypt** and save.
4. Click **Deploy**.

Turn on HTTPS before you sign up: sign-up only works over HTTPS.

## Create your account

1. Open your own domain and choose **Sign up**. app.silentsuite.io can't connect to this installation.
2. Enter the installation password: `SILENTSUITE_INSTALLATION_PASSWORD` in the service's **Environment** tab.
3. Choose your own account password. It encrypts your data and cannot be recovered.

## Update

Dokploy doesn't update an installed template. Back up first, then follow [Updating](https://github.com/silentsuite-io/silentsuite/blob/main/self-host/dokploy/README.md#updating) in the package notes.

Backup and restore: see the [Dokploy package notes](https://github.com/silentsuite-io/silentsuite/blob/main/self-host/dokploy/README.md).
