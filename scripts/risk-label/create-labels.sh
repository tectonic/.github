#!/usr/bin/env bash
# Creates the three risk labels, or corrects their colour and description. Needs the GitHub CLI, signed in.
# Usage: ./create-labels.sh tectonic/the-force [owner/repository ...]
set -euo pipefail

if [ "$#" -eq 0 ]; then
	echo "Usage: $0 owner/repository [owner/repository ...]" >&2
	exit 1
fi

for repository in "$@"; do
	gh label create "risk:low" --repo "$repository" --force --color 0e8a16 --description "A mistake here does little harm"
	gh label create "risk:medium" --repo "$repository" --force --color fbca04 --description "A mistake here does limited harm"
	gh label create "risk:high" --repo "$repository" --force --color b60205 --description "A mistake here does serious harm"
	echo "Done: $repository"
done
