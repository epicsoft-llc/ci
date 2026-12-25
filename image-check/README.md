# image-check

Looks into images that are already published and warns when something in them is behind. Two jobs, both only turn the
pipeline yellow:

| Job | Warns when |
|---|---|
| `DEP:image` | a package of Alpine, Debian or Ubuntu in the image, or a globally installed npm package, has a newer version — the image needs a rebuild. Also when the repository pins something old: direct npm dependencies (`package-lock.json`), direct Go modules (`go.mod`), base images with a full version (`FROM golang:1.27.5-alpine`; newer ones of the same major version count) |
| `SEC:image` | a package carries a known vulnerability with a score of 7.0 or more **and** a fixed version exists |

The images are not started: [Syft](https://github.com/anchore/syft) reads them from the registry (`linux/amd64`). The
vulnerabilities come from our own [NVD mirror](https://nvd.epicsoft.one), nothing is sent anywhere.

## Usage

```yaml
include:
  - project: epicsoft-networks/ci
    ref: main
    file: templates/image-check.yml
    inputs:
      images: "$CI_REGISTRY_IMAGE:latest $CI_REGISTRY_IMAGE:stable"

stages:
  - build
  - release
  - check
```

`images` defaults to `$CI_REGISTRY_IMAGE:latest`, `stage` to `check` — it has to come after the stage that publishes. The
jobs run on the default branch, the weekly schedule included.

Locally, with Node.js 20 or newer, `curl` and `syft`:

```bash
node image-check/image-check.mjs updates epicsoft/ci:latest
node image-check/image-check.mjs vulnerabilities epicsoft/ci:latest
```

Exit codes: `0` nothing open, `3` something open, `1` the check itself failed — that one turns the pipeline red.

| Variable | Default | |
|---|---|---|
| `IMAGE_CHECK_MIN_SCORE` | `7` | CVSS score from which `SEC:image` warns |
| `IMAGE_CHECK_FEED` | `https://nvd.epicsoft.one` | another mirror with the same files |

## Ignoring a finding

`.image-check.json` in the repository, by CVE or by the name of the package. Reason and end are mandatory — afterwards
the finding is back:

```json
{
  "ignore": [
    { "id": "CVE-2026-0001", "reason": "only in the server part, the image ships the client", "until": "2027-03-01" }
  ]
}
```

## What it cannot see

- **Debian and Ubuntu** fix old versions without changing the upstream number, so `SEC:image` leaves their packages out.
  Their security updates show up in `DEP:image`.
- **Alpine** sometimes does the same (`-r4` instead of a new version). Such a finding is wrong: ignore it with the
  package revision as the reason.
- A CVE without a fixed version, or one the NVD has not analysed yet, is not reported: there is nothing to install.
