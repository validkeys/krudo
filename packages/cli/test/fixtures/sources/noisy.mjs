// A source that cannot start and says why on stderr, in more lines than krudo keeps.
process.stderr.write(
  'Error: the real reason is on this first line\n  at somewhere (file.ts:1:1)\n  at elsewhere (file.ts:2:2)\n  at deeper (file.ts:3:3)\n  at deepest (file.ts:4:4)\nNode.js v26.13.0\n'
)
process.exit(1)
