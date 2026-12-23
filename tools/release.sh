#!/usr/bin/env bash
# tools/release.sh COMMAND TAG [ARGS]: the steps of a release that release.yml runs.
#
#   check TAG               TAG is vX.Y.Z or vX.Y.Z-rcN, annotated, on GITHUB_SHA,
#                           on main, matches package.json version, and not yet released.
#   executor TAG            Deploy clean source + ui/dist to Executor Cloud and publish
#                           the signed immutable package version (plus registry listing
#                           for stable tags). Writes the publish-version JSON to
#                           $PUBLISHED_JSON.
#   publish TAG JSON_FILE   Create the GitHub release for TAG (prerelease for -rc*),
#                           combining the tag's message, Executor package details, and
#                           this run's workflow jobs.
#
# Needs GH_REPO and GH_TOKEN for check/publish; check also GITHUB_SHA; publish also
# GITHUB_RUN_ID and GITHUB_SERVER_URL; executor needs EXECUTOR_ACCESS_TOKEN,
# EXECUTOR_HOST, EXECUTOR_ORG, EXECUTOR_APP, and PUBLISHED_JSON.
set -euo pipefail

usage() {
	echo "usage: tools/release.sh check|executor|publish TAG [ARGS]" >&2
	exit 2
}

[[ $# -ge 2 ]] || usage
cmd=$1 tag=$2
shift 2
version=${tag#v}

die() {
	echo "$tag: $*" >&2
	exit 1
}

is_rc() { [[ $tag == *-rc* ]]; }

# The annotated tag object, for its target commit and message.
tag_object() {
	local ref
	ref=$(gh api "repos/$GH_REPO/git/ref/tags/$tag" --jq '.object.type + " " + .object.sha')
	[[ $ref == "tag "* ]] || die "is not an annotated tag (create with: git tag -a $tag)"
	gh api "repos/$GH_REPO/git/tags/${ref#tag }"
}

case $cmd in
check)
	[[ $tag =~ ^v(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(-rc(0|[1-9][0-9]*))?$ ]] ||
		die "is not a release name (vX.Y.Z or vX.Y.Z-rcN)"
	commit=$(tag_object | jq -r 'select(.object.type == "commit") | .object.sha')
	[[ $commit == "$GITHUB_SHA" ]] || die "points at ${commit:-something not a commit}, not $GITHUB_SHA"
	status=$(gh api "repos/$GH_REPO/compare/main...$commit" --jq .status)
	[[ $status == behind || $status == identical ]] || die "$commit is not on main (main...$commit: $status)"
	pkg_version=$(jq -r .version package.json)
	[[ $pkg_version == "$version" ]] || die "package.json version is $pkg_version, not $version"
	if gh release view "$tag" --json url --jq .url 2>/dev/null; then
		die "already has a GitHub release"
	fi
	echo "$tag: annotated, on $commit, on main, matches package.json ($pkg_version), not yet released"
	;;

executor)
	for var in EXECUTOR_ACCESS_TOKEN EXECUTOR_HOST EXECUTOR_ORG EXECUTOR_APP PUBLISHED_JSON; do
		[[ -n ${!var:-} ]] || die "$var is not set in the release environment"
	done
	[[ -d ui/dist ]] || die "ui/dist is missing; run npm run build first"

	src=$(mktemp -d)
	trap 'rm -rf "$src"' EXIT
	git archive HEAD | tar -x -C "$src"
	cp -R ui/dist "$src/ui/dist"

	deploy_out=$(mktemp)
	trap 'rm -rf "$src" "$deploy_out"' EXIT

	npx --yes executor@beta apps deploy \
		--host "$EXECUTOR_HOST" \
		--organization "$EXECUTOR_ORG" \
		--app "$EXECUTOR_APP" \
		--files "$src" \
		--message "$tag" | tee "$deploy_out"

	source_commit=$(jq -r '.version.sourceCommit // empty' "$deploy_out")
	[[ -n $source_commit ]] || die "deploy output did not contain version.sourceCommit"

	npx --yes executor@beta apps publish-version \
		--host "$EXECUTOR_HOST" \
		--organization "$EXECUTOR_ORG" \
		--app "$EXECUTOR_APP" \
		--commit "$source_commit" \
		--visibility public | tee "$PUBLISHED_JSON"

	if ! is_rc; then
		npx --yes executor@beta apps publish \
			--host "$EXECUTOR_HOST" \
			--organization "$EXECUTOR_ORG" \
			--app "$EXECUTOR_APP" \
			--commit "$source_commit"
	fi
	;;

publish)
	[[ $# -eq 1 ]] || usage
	published_json=$1
	[[ -f $published_json ]] || die "missing $published_json"

	run=$GITHUB_SERVER_URL/$GH_REPO/actions/runs/$GITHUB_RUN_ID
	notes=$(mktemp)
	trap 'rm -f "$notes"' EXIT

	pkg_name=$(jq -r .name "$published_json")
	pkg_ver=$(jq -r .version "$published_json")
	pkg_did=$(jq -r .did "$published_json")
	pkg_cid=$(jq -r .cid "$published_json")
	pkg_integrity=$(jq -r .integrity "$published_json")

	{
		tag_object | jq -r .message
		cat <<EOF

## Executor package

\`\`\`sh
executor apps install $pkg_name
\`\`\`

- **Package:** \`$pkg_name@$pkg_ver\`
- **Publisher DID:** \`$pkg_did\`
- **Record CID:** \`$pkg_cid\`
- **Integrity:** \`$pkg_integrity\`

## Checks

$run

| Job | Time | Result |
| --- | --- | --- |
EOF
		# shellcheck disable=SC2016 # a jq program, not shell
		gh api "repos/$GH_REPO/actions/runs/$GITHUB_RUN_ID/jobs?per_page=100" --jq '
			.jobs | map(select(.name != "Publish")) | sort_by(.name)[]
			| ((.completed_at | fromdateiso8601) - (.started_at | fromdateiso8601)) as $s
			| "| [\(.name)](\(.html_url)) | \($s / 60 | floor) min \($s % 60) s | \(.conclusion) |"'
	} >"$notes"

	pre=()
	if is_rc; then pre=(--prerelease); fi
	gh release create "$tag" --verify-tag --title "$tag" --notes-file "$notes" "${pre[@]}"
	;;

*)
	usage
	;;
esac
