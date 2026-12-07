# Security

## Supported versions

Only the latest release gets fixes. See [CHANGELOG.md](CHANGELOG.md).

## Reporting a vulnerability

Please do not open a public issue. Report it privately through GitHub: on
[GravLabs/openrig-honcho](https://github.com/GravLabs/openrig-honcho), open the **Security** tab
and choose **Report a vulnerability**. Include the version, what you did, what happened, and
what you expected. Do not include real secrets or real memory content; a made-up value of the
same shape is enough.

## What the plugin protects, and what it does not

The plugin sends conversation text from your seats to a Honcho server that you run. Know what
leaves the machine before you install it.

**Stored on your Honcho server:** every prompt a seat receives, under its real sender; each
reply a seat writes; decisions recorded with `remember`; and what Honcho derives from them
(conclusions and peer cards). Tool calls and their results, slash commands and the harness's own
system text are never stored. OpenRig automation messages are stored only when
`HONCHO_RECORD_AUTOMATION=true`.

**Masked before anything leaves the seat**, by shape:

- API keys with a known prefix;
- JWTs, bearer and basic auth;
- PEM keys;
- `KEY=value` assignments and JSON token fields;
- long hex and opaque tokens, including inside URLs;
- device sign-in codes.

A mission id that looks like a secret is refused rather than stored.

**Known gaps.** Masking works on shapes, not meaning:

- names, figures, plans and other business content are stored as written;
- short encoded secrets are not caught;
- neither are two secrets of different kinds glued together with no separator.

Keep that in mind for rigs that discuss sensitive data.

**Boundaries the code keeps:**

- The plugin writes to exactly two workspaces: the rig's and, if you set one, the owner profile.
  The profile is built only from prompts the owner typed.
- The hosted Honcho cloud (`*.honcho.dev`) is refused.
- Local state is private to your user: folder 0700, files 0600.
- Logs record outcomes, timings and counts, never content, keys or setting values.
- `HONCHO_API_KEY` is sent only as a bearer token to `HONCHO_URL` and is never logged.
- Memory blocks are marked as background, not instructions. Lines that look like a message
  header are quoted, so a stored memory cannot pose as a new message.
- An approval counts only if it was recorded on a turn the owner typed, and it ends with its
  queue row.
- The installers only add to settings files and keep dated backups (mode 600). They refuse to
  write when a file is invalid, is a symlink, or has a conflicting value.

Every release gate scans the repository and the release for secret shapes.

**Deleting data:** delete the rig's workspace on your Honcho server. Uninstalling the plugin
stops new writes but leaves stored data in place.

The details are in [DESIGN.md section 9](docs/DESIGN.md#9-security-and-privacy-boundaries) and
[ADR-0003](docs/adr/0003-attribution-and-redaction.md).
