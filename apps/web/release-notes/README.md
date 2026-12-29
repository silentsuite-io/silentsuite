# Web release notes

Update `current.json` in the same change that bumps `DISPLAY_VERSION` in
`app/lib/constants.ts`. Use the version from the release tag without its leading
`v`. The web app bundles this file and links to the full release on GitHub.

The hosted web app cannot be deployed between this change and the published
release: the deployment checks that the release is out with its Android, Bridge
and self-host files.

For each of `en`, `it`, `de` and `ru`, write three to five short `changes` bullets in
plain language about what people can do in the web app. Leave Android, Bridge,
self-hosting and build changes in the full release notes. Under `experimental`,
give each opt-in feature a short `text` and an `href` to its control on
`/settings/experimental`. Use an empty array when there are no new experiments.
