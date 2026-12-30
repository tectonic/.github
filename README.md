# Creative Force - Community Health Files

This repository contains the default [community health files](https://help.github.com/en/github/building-a-strong-community/creating-a-default-community-health-file) for the [`Creative Force`](https://github.com/tectonic) organization.

## Risk label

[`risk-label.yml`](.github/workflows/risk-label.yml) labels a pull request `risk:low`, `risk:medium` or `risk:high`. An LLM explains the change, and a decision model picks the label from that explanation and the criteria of the calling repository. The explanation appears in the summary of the workflow run.

To use it in a repository:

1. Create the three labels with [`create-labels.sh`](scripts/risk-label/create-labels.sh): `./create-labels.sh tectonic/<repository>`. You need write access to the repository.
2. Add a criteria file at `.github/risk-criteria.md` with the headings `## How to judge`, `## risk:low`, `## risk:medium` and `## risk:high`.
3. Add the secret `OPENROUTER_API_KEY`.
4. Add a workflow that calls it:

```yaml
on:
  pull_request:
    types: [opened, reopened, synchronize, edited]

concurrency:
  group: ${{ github.workflow }}-${{ github.event.pull_request.number }}
  cancel-in-progress: true

jobs:
  risk-label:
    permissions:
      contents: read
      pull-requests: write
    uses: tectonic/.github/.github/workflows/risk-label.yml@master
    with:
      pull-request: ${{ github.event.pull_request.number }}
    secrets:
      OPENROUTER_API_KEY: ${{ secrets.OPENROUTER_API_KEY }}
```
