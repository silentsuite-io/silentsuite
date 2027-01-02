# Synology, QNAP, OpenMediaVault and Portainer

On these hosts, install SilentSuite as a Compose project from the CasaOS compose file.

1. Over SSH, create a folder for SilentSuite with its six data folders. If SSH is off, turn it on in your NAS settings first. Use the folder's full path in place of `/path/to/silentsuite` here and below, for example `/volume1/docker/silentsuite` on Synology or `/share/Container/silentsuite` on QNAP:

   ```bash
   sudo mkdir -p /path/to/silentsuite && cd /path/to/silentsuite
   sudo mkdir server-secrets server server-config postgres-secret installation-password postgres
   ```

2. Copy the [SilentSuite compose file](https://raw.githubusercontent.com/silentsuite-io/silentsuite/main/self-host/casaos/SilentSuite/docker-compose.yml) into a text editor.
3. Replace every `/DATA/AppData/$AppID` (11 places) with `/path/to/silentsuite`.
4. Create the project with the edited file and start it:

| Platform | Where |
|---|---|
| Synology | **Container Manager** › **Project** › **Create**. Set **Path** to your folder, choose to create a `docker-compose.yml`, paste the file and start the project. |
| QNAP | **Container Station** › **Applications** › **Create**. Name it `silentsuite`, paste the file, click **Create**. |
| OpenMediaVault 7 | `openmediavault-compose` plugin: **Services** › **Compose** › **Files** › **Add** › **Add**. Paste the file under **File**, **Save**, select it and click **Up**. |
| Portainer | **Stacks** › **Add stack** › **Web editor**. Paste the file, click **Deploy the stack**. |

The `x-casaos` blocks are for CasaOS only. Compose ignores them; leave them in.

SilentSuite listens on port `39128`. Put it behind your own HTTPS reverse proxy or tunnel before you sign up: sign-up only works over HTTPS.

## Create your account

1. Open your own HTTPS address and choose **Sign up**. app.silentsuite.io can't connect to this installation.
2. Enter the installation password. Read it over SSH: `sudo cat /path/to/silentsuite/installation-password/password.txt`.
3. Choose your own account password. It encrypts your data and cannot be recovered.

## Update

Your NAS offers no update for this project. Back up first. Then replace the SilentSuite `image:` lines in the project with those from the current [compose file](https://raw.githubusercontent.com/silentsuite-io/silentsuite/main/self-host/casaos/SilentSuite/docker-compose.yml) and start the project again.

Proxy settings, backup and restore (use your folder in place of `/DATA/AppData/silentsuite`): see the [CasaOS package notes](https://github.com/silentsuite-io/silentsuite/blob/main/self-host/casaos/README.md).
