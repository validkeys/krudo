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
