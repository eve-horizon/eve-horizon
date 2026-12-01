# Vendored signing keys

`postgresql-apt-ACCC4CF8.asc`: the PostgreSQL apt repository's signing key
(https://www.postgresql.org/media/keys/ACCC4CF8.asc), fingerprint
`B97B 0AFC AA1A 47F0 44F2 44A0 7FCC 7D46 ACCC 4CF8` (wiki.postgresql.org/wiki/Apt).
The api and orchestrator images install `postgresql-client-16` from that
repository and check this fingerprint before trusting the key. Kept here so
an image build needs no network fetch for it: on 1 Dec 2026 the download
failed with a dropped stream three times on GitHub's runners.

To rotate: download the new key, check its fingerprint against the
PostgreSQL wiki, replace the file and the fingerprint in both Dockerfiles.
