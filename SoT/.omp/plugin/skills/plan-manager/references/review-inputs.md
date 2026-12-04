# Code-review inputs

Phase 6 of the `plan-manager` skill builds the inputs of each code-review
round with the blocks that it shows. This file holds the detail of those
blocks: the environment of the isolated review repository, the source
snapshot, and the base-instructions folder.

## The isolated review repository

The second block makes a new bare repository in the private folder `$run` of
the dispatch attempt, with the object format of the checkout, whose
`objects/info/alternates` names the object folder of the checkout
(`git rev-parse --git-path objects`). That repository reads the same objects,
and it has no refs other than its detached `HEAD` at `$head`, no hooks,
`info/attributes`, working tree, or settings beyond those of `git init` and
`core.commitGraph=false`. Its function `in_review_repo` runs a command in a
private empty folder, with absolute paths, and with an empty environment
(`env -i`) that holds only `PATH` and these variables; the git 2.53
documentation (git(1), git-config(1), gitattributes(5)) describes each one,
and git's release notes name the release that added it:

| Variable | Effect | Added in |
|---|---|---|
| `GIT_DIR=<the isolated repository>` | git reads no config, attribute file, graft, replace ref, or working-tree file of the checkout | always |
| `GIT_CONFIG_NOSYSTEM=1` | no system config | 1.5.5 |
| `GIT_CONFIG_GLOBAL=/dev/null` | no user config | 2.32.0 |
| `XDG_CONFIG_HOME=<an empty private folder>` | no `git/config` or `git/attributes` in the user's XDG folder | 1.7.12 |
| `GIT_ATTR_NOSYSTEM=1` | no system attributes file | 1.7.4 |
| `GIT_ATTR_SOURCE=$head` | the `.gitattributes` files come from the reviewed head only | 2.41.0 |
| `GIT_LITERAL_PATHSPECS=1` | each path argument is the literal path, so a committed name such as `:(exclude)x` is no pathspec magic | 1.8.2 |
| `GIT_NO_REPLACE_OBJECTS=1` | no replacement objects | 1.6.6 |
| `GIT_NO_LAZY_FETCH=1` | a missing object is an error, not a fetch | 2.45.0 |

`env -i` also drops `HOME` and every other git variable of the caller, such as
`GIT_CONFIG_PARAMETERS`, `GIT_CONFIG_COUNT`, `GIT_GRAFT_FILE`, and
`GIT_EXTERNAL_DIFF`. So no diff driver, `binary` setting, `attr.tree`,
attribute file, or working-tree `.gitattributes` of the checkout applies. The
committed `.gitattributes` files of the reviewed head are part of the reviewed
head, but no attribute can hide a change: every patch runs with `--text`, so
git shows the lines of both sides of each changed file, also of a file that an
attribute marks `binary` or `-diff`. Every `docks-kit plan` helper that builds
a review artifact (`base-blob`, `source-snapshot`, `quote-path`) also runs
through `in_review_repo`. Bun reads the `.env` files of the folder that it
starts in, so the private empty folder keeps a `.env` file of the checkout
away from the helpers and from the git commands that they run. A partial clone
needs no refusal of its own: the isolated repository has no promisor remote
and lazy fetches are off, so a missing object stops the round with a git
error.

The first block takes the base tip from the output of
`git fetch --porcelain origin refs/heads/<default>` (git 2.41), the line whose
reference is `FETCH_HEAD`. So a fetch refspec of the remote that maps the
default branch to another tracking ref, or a stale `origin/<default>`, does
not change the base tip.

## The source snapshot

The `docks-kit plan source-snapshot` command runs in the isolated repository.
Run on its own, it also refuses a git older than 2.45 and a partial clone, so
it never fetches an object; this promise holds for `source-snapshot` and the
isolated round reads, not for `base-blob` run on its own. It reads the raw git
objects of `$head` with one `git ls-tree` and one `git cat-file --batch` stream
(one more stream for each further 64 MiB of blobs, and a stream of its own for
a larger blob), and writes no git state. No attribute, filter, smudge,
replacement object, or lazy fetch applies, so each file under `$src/tree`
holds the committed blob, byte for byte. A blob that one read of a child
process cannot return (256 MiB, less its header line) stops the command with
a message that names its path and size. The command creates `$src` itself and
refuses an existing path, so a failed call publishes no new `MANIFEST`, leaves
an existing destination as it was, and removes nothing that existed before.

Before it writes, it refuses a tree path with an empty, `.`, or `..` part, or
one that resolves outside the snapshot. On Windows, it also refuses a tree
path that Windows cannot write as the same literal path: a part with a
character from `<>:"\|?*` or a control character, a part that ends in a dot or
a space, or a device name such as `CON`, `NUL`, `COM1`, or `LPT1`, also with an
extension. It creates each folder once. A symbolic link becomes a regular file
that holds only the text of its target, so a read never leaves the snapshot. A
gitlink (a submodule commit) gets no file. Every file is read-only, and none is
executable. After the writes, the written tree must hold exactly the folders
and files of the commit, by their stored names, so a volume that folds case or
normalizes names fails the snapshot. The last write is the folder's
`MANIFEST`: one line per tree entry, `<mode> <kind> <path>`, with the git mode
(`100644`, `100755`, `120000`, or `160000`) and the kind `file`, `link`, or
`gitlink`.

## The base-instructions folder

The `docks-kit plan base-blob` command, run in the isolated repository, reads
each file. A symlink, also a folder link on the path, gives the text of its
target in the merge-base tree, under the path of the link. A path is absent
when it is missing or names a folder, or when a link on it has a target outside
the tree or more than 40 links away. The folder's `MANIFEST` lists each checked
path as `copied <path>` or `absent <path>`, with the path quoted as the source
`MANIFEST` quotes it, so each path is one line: a path with a byte that git
quotes (a byte outside printable ASCII, `"`, or `\`) goes through
`docks-kit plan quote-path`, and any other path is written as it is. When git
or a command fails, the block writes no `MANIFEST`, prints an error, and exits
with a non-zero status; a failed read is not an absent file.
