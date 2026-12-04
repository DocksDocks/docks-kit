# Code-review inputs

Phase 6 of the `plan-manager` skill builds the inputs of each code-review
round with the blocks that it shows. This file holds the detail of those
blocks: the environment of the isolated review repository, the source
snapshot, the base-instructions folder, and the copies for the dispatch.

## Contents

- [The isolated review repository](#the-isolated-review-repository)
- [The source snapshot](#the-source-snapshot)
- [The base-instructions folder](#the-base-instructions-folder)
- [The copies for the dispatch](#the-copies-for-the-dispatch)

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
| `GIT_ATTR_SOURCE=<the empty tree>` | git reads no `.gitattributes` file, not even one that the reviewed head commits | 2.41.0 |
| `GIT_LITERAL_PATHSPECS=1` | each path argument is the literal path, so a committed name such as `:(exclude)x` is no pathspec magic | 1.8.2 |
| `GIT_NO_REPLACE_OBJECTS=1` | no replacement objects | 1.6.6 |
| `GIT_NO_LAZY_FETCH=1` | a missing object is an error, not a fetch | 2.45.0 |

`env -i` also drops `HOME` and every other git variable of the caller, such as
`GIT_CONFIG_PARAMETERS`, `GIT_CONFIG_COUNT`, `GIT_GRAFT_FILE`, and
`GIT_EXTERNAL_DIFF`. So no diff driver, `binary` setting, `attr.tree`,
attribute file, or working-tree `.gitattributes` of the checkout applies, and
`GIT_ATTR_SOURCE` names the empty tree of the object format
(`git hash-object -t tree /dev/null` in the isolated repository:
`4b825dc642cb6eb9a060e54bf8d69288fbee4904` for SHA-1,
`6ef19b41225c5369f1c104d45d8d85efa9b057b53b14b4b9b939dd74decc5321` for
SHA-256), so no committed `.gitattributes` of the candidate applies either.
The second block checks that git reads that ID as a tree. Git's own content
check then decides whether a file is text or binary: the lines of a text
change always show, also of a file that the candidate marks `binary` or
`-diff`, and `--binary` writes a binary change as a base85 `GIT binary patch`,
which is text and exact. `review_size` reads `--numstat` with the same
environment and options, so the mode rules count the changes that the
reviewers read; each binary file, `-` in `--numstat`, counts as 50 lines.
Every `docks-kit plan` helper that builds a review artifact (`base-blob`,
`source-snapshot`, `quote-path`, `name-aliases`) also runs through
`in_review_repo`. Bun reads the `.env` files of the folder that it starts in,
so the private empty folder keeps a `.env` file of the checkout away from the
helpers and from the git commands that they run. A partial clone needs no
refusal of its own: the isolated repository has no promisor remote and lazy
fetches are off, so a missing object stops the round with a git error.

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
one that resolves outside the snapshot, and two paths to write, files or
folders, that are one name after Unicode NFC normalization and case folding,
on every host, because a host that folds case or normalizes names would write
them to one destination. A path that is not UTF-8 is compared byte for byte.
On Windows the command refuses to run at all: phase 6 needs a POSIX host, so
run it in WSL. It creates each folder once. A symbolic link becomes a regular file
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
`docks-kit plan quote-path`, and any other path is written as it is. Before the
first copy, `docks-kit plan name-aliases` reads the paths to copy and refuses
two of them, or two of their folders, that are one name after NFC
normalization and case folding, as the snapshot does. When git or a command
fails, the block copies nothing more, writes no `MANIFEST`, prints an error,
and exits with a non-zero status; a failed read is not an absent file.

## The copies for the dispatch

Right before the dispatch, the last block copies the plan export
(`docks-kit plan export <n>`) and each record of the previous round that
exists (`code-review-<n>-round-<k-1>.md`, its `-rejected.md`, and its
`-repairs.md`) from the review scratch directory into `$run`. The dispatch
names only paths inside `$run`, so a second session that exports the plan or
writes a record again cannot change what the reviewer reads.
