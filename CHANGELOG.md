# Changelog

## Unreleased

### Changed

- `krudo rule lint` reads a revision's facts through one
  `git cat-file --batch` process instead of one `git show` per file,
  behind the same read contract (issue #30). Measured on the example
  cart tree (73 source files) and on plainer-code (387 Go files):
  the baseline read went from 839 ms to 163 ms of a 1007 ms lint on
  the cart tree, and from 4346 ms to 83 ms of a 1595 ms lint on
  plainer-code. `DEBUG=krudo:lint` prints one stderr line per lint with
  the file count, the baseline-read ms and the total ms.
- `krudo change open pr:<n>` and the two `--post` reviews (`gh pr
review --approve` and `--request-changes`) ran against a real pull
  request on validkeys/krudo, throwaway #149 (issue #37). The
  `gh pr view` JSON shape and the unfetched-head guidance matched
  word for word. What was fixed: a pull request whose base commit this
  repository does not hold is now a message naming the base and the
  fetch, instead of a silent empty diff that read as "nothing
  differs". GitHub refused both reviews on the self-authored throwaway
  PR; krudo surfaces the refusal first-class (`posted: false`, the
  verbatim error, exit 1), and the multi-line `--body` proof is parked
  until a pull request not authored by the caller exists.
