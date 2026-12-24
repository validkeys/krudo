/**
 * The `krudo add` commands: generate one complete claim file per invocation.
 * Never mutate existing TypeScript files (triage decision D1).
 */
import { readdirSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { parseArgs } from 'node:util'
import { basename, dirname, join } from 'node:path'
import { slug } from '@krudo/core'
import { index, type DomainExport, type FeatureExport, type Index } from './claims.js'
import { type Command, CliError, UsageError, out, runEffect } from './command.js'
import { parseCode } from './codes.js'
import { relativeTo, resolveWorkspace, type Workspace } from './workspace.js'

/** The stable JSON result every `add` command prints under `--json`. Agents parse these five keys. */
export interface AddResult {
  /** `created` when the file was written, `skipped` when it already existed, `dry-run` when nothing was written. */
  readonly action: 'created' | 'skipped' | 'dry-run'
  /** What kind of claim file was generated. */
  readonly kind: 'domain' | 'feature' | 'requirement'
  /** The human name as given on the command line. */
  readonly name: string
  /** The generated file, relative to the krudo root. */
  readonly file: string
  /** The TypeScript export name in the generated file. */
  readonly export: string
}

/** Splits a name into words on any run of non-alphanumeric characters. */
const words = (name: string): ReadonlyArray<string> => name.split(/[^a-zA-Z0-9]+/).filter((word) => word.length > 0)

/**
 * The PascalCase export name for a domain or feature.
 *
 * @example
 * toPascalCase('Shopping cart') // 'ShoppingCart'
 */
export const toPascalCase = (name: string): string =>
  words(name)
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
    .join('')

/**
 * The camelCase export name for a requirement.
 *
 * @example
 * toCamelCase('I can pay with a credit card') // 'iCanPayWithACreditCard'
 */
export const toCamelCase = (name: string): string =>
  words(name)
    .map((word, index) => (index === 0 ? word.toLowerCase() : word.charAt(0).toUpperCase() + word.slice(1)))
    .join('')

/** The alphabet parseCode accepts for a namespace: uppercase, then letters, digits or underscores. */
const NAMESPACE_PATTERN = /^[A-Z][A-Z0-9_]*$/

/**
 * The namespace shared by the claim files in a krudo folder, or undefined when
 * it cannot be determined. Reads the folder's `.ts` filenames, strips the
 * `.feature.ts` or `.ts` suffix, and runs parseCode() over the remainder; a
 * non-claim file such as `env.ts` contributes nothing. One unique namespace is
 * returned; zero or several give undefined.
 */
export const inferNamespace = (krudoDir: string): string | undefined => {
  let entries: ReadonlyArray<string>
  try {
    entries = readdirSync(krudoDir)
  } catch {
    return undefined
  }
  const namespaces: Array<string> = []
  for (const entry of entries) {
    if (!entry.endsWith('.ts')) continue
    const code = entry.endsWith('.feature.ts') ? entry.slice(0, -'.feature.ts'.length) : entry.slice(0, -'.ts'.length)
    const parsed = parseCode(code)
    if (parsed !== undefined && !namespaces.includes(parsed.namespace)) namespaces.push(parsed.namespace)
  }
  return namespaces.length === 1 ? namespaces[0] : undefined
}

/**
 * The namespace for a generated file: an explicit `--namespace` wins (D2);
 * otherwise it is inferred from the krudo folder's filenames. A malformed
 * explicit namespace, or one that cannot be inferred, is a usage error.
 */
export const resolveNamespace = (explicit: string | undefined, krudoDir: string): string => {
  if (explicit !== undefined) {
    if (!NAMESPACE_PATTERN.test(explicit)) {
      throw new UsageError({
        message: `invalid namespace '${explicit}' — expected UPPERCASE letters, digits or underscores starting with a letter, e.g. --namespace CART`
      })
    }
    return explicit
  }
  const inferred = inferNamespace(krudoDir)
  if (inferred === undefined) {
    throw new UsageError({
      message: 'could not infer the namespace from the krudo folder — pass --namespace <NS> (e.g. --namespace CART)'
    })
  }
  return inferred
}

/** Collapses a barrel line to its comparison form: trimmed, internal whitespace runs to one space. */
const normalizeLine = (line: string): string => line.trim().replace(/\s+/g, ' ')

/**
 * The barrel re-export line for one generated file. `fileBasename` is the file
 * name without the `.ts` extension — the `.js` extension is added here.
 */
export const barrelLine = (exportName: string, fileBasename: string): string =>
  `export { ${exportName} } from './${fileBasename}.js'`

/**
 * Appends one export line to the krudo barrel (triage decision D3). A missing
 * barrel is created with exactly the one line. An existing barrel is never
 * rewritten or reordered: each line is compared in normalized form and the
 * wanted line is appended only when absent.
 *
 * Limitation: the match is exact-string after whitespace normalization, not an
 * AST parse. An unusually formatted barrel — a multi-line re-export, or an
 * aliased one — may not match and will get a duplicated-looking extra line;
 * removing it by hand is acceptable.
 */
export const appendToBarrel = (barrelPath: string, line: string): 'appended' | 'present' | 'created' => {
  const wanted = normalizeLine(line)
  if (!existsSync(barrelPath)) {
    mkdirSync(dirname(barrelPath), { recursive: true })
    writeFileSync(barrelPath, line + '\n', 'utf8')
    return 'created'
  }
  const content = readFileSync(barrelPath, 'utf8')
  const present = content.split('\n').some((existing) => normalizeLine(existing) === wanted)
  if (present) return 'present'
  // Keep the existing bytes intact; only ensure one newline before the new line.
  const separator = content === '' || content.endsWith('\n') ? '' : '\n'
  writeFileSync(barrelPath, content + separator + line + '\n', 'utf8')
  return 'appended'
}

// ---------------------------------------------------------------------------
// Command plumbing shared by the three add commands
// ---------------------------------------------------------------------------

/** The options every add command parses beyond the shared --root/--json. */
interface AddArgs {
  readonly positionals: ReadonlyArray<string>
  readonly root: string | undefined
  readonly json: boolean
  readonly namespace: string | undefined
  readonly context: string | undefined
  readonly dryRun: boolean
  /** `--system`, only on `add domain`. */
  readonly system: string | undefined
  /** `--domain`, only on `add feature`. */
  readonly domain: string | undefined
  /** `--domain-file`, only on `add feature`. */
  readonly domainFile: string | undefined
  /** `--feature`, only on `add requirement`. */
  readonly feature: string | undefined
  /** `--feature-file`, only on `add requirement`. */
  readonly featureFile: string | undefined
  /** `--outcome`, only on `add requirement`. */
  readonly outcome: string | undefined
}

/** Parses an add command's arguments; malformed flags are usage errors. */
const parseAdd = (
  args: ReadonlyArray<string>,
  options: NonNullable<Parameters<typeof parseArgs>[0]>['options']
): AddArgs => {
  let values: Record<string, string | boolean | undefined>
  let positionals: ReadonlyArray<string>
  try {
    const parsed = parseArgs({ args: [...args], allowPositionals: true, options })
    values = parsed.values as Record<string, string | boolean | undefined>
    positionals = parsed.positionals
  } catch (error) {
    throw new UsageError({ message: error instanceof Error ? error.message : String(error) })
  }
  return {
    positionals,
    root: values['root'] as string | undefined,
    json: values['json'] === true,
    namespace: values['namespace'] as string | undefined,
    context: values['context'] as string | undefined,
    dryRun: values['dry-run'] === true,
    system: values['system'] as string | undefined,
    domain: values['domain'] as string | undefined,
    domainFile: values['domain-file'] as string | undefined,
    feature: values['feature'] as string | undefined,
    featureFile: values['feature-file'] as string | undefined,
    outcome: values['outcome'] as string | undefined
  }
}

/** Escapes text for a single-quoted TypeScript string literal. */
const tsString = (text: string): string => text.replace(/\\/g, '\\\\').replace(/'/g, "\\'").replace(/\r?\n/g, '\\n')

/** One file the command is about to generate, and the barrel line that goes with it. */
interface Plan {
  readonly kind: AddResult['kind']
  readonly name: string
  readonly exportName: string
  /** Absolute path of the file to write. */
  readonly abs: string
  /** The same path, relative to the package. */
  readonly rel: string
  readonly content: string
  readonly barrel: string
}

/** Resolves the one package of the krudo root, its krudo folder, and the workspace. */
const workspaceOf = async (
  root: string | undefined,
  cwd: string
): Promise<{
  readonly workspace: Workspace
  readonly pkgPath: string
  readonly krudoDir: string
}> => {
  const workspace = await runEffect(resolveWorkspace({ start: cwd, root, target: undefined }))
  const pkg = workspace.packages[0]
  if (pkg === undefined) throw new CliError({ message: 'no package found' })
  return { workspace, pkgPath: pkg.path, krudoDir: join(pkg.path, 'krudo') }
}

/**
 * The shared tail of every add command: skip when the file exists (never
 * rewriting it, D1), print the plan on --dry-run, or write the file, append
 * the barrel line, and report. Resolves to the process exit code.
 */
const emit = async (args: AddArgs, plan: Plan, krudoDir: string, pkgPath: string): Promise<number> => {
  const result = (action: AddResult['action']): AddResult => ({
    action,
    kind: plan.kind,
    name: plan.name,
    file: plan.rel,
    export: plan.exportName
  })

  if (existsSync(plan.abs)) {
    if (args.json) {
      out(JSON.stringify(result('skipped')))
    } else {
      out(`${'skipped'.padEnd(8)} ${plan.rel} (already exists)`)
    }
    return 0
  }

  if (args.dryRun) {
    if (args.json) {
      out(JSON.stringify(result('dry-run')))
    } else {
      out(plan.rel)
      out('')
      out(plan.content.trimEnd())
    }
    return 0
  }

  mkdirSync(krudoDir, { recursive: true })
  writeFileSync(plan.abs, plan.content, 'utf8')
  const barrel = appendToBarrel(join(krudoDir, 'index.ts'), plan.barrel)

  if (args.json) {
    out(JSON.stringify(result('created')))
  } else {
    out(`${'created'.padEnd(8)} ${plan.rel}`)
    if (barrel !== 'present') out(`${barrel.padEnd(8)} ${relativeTo(pkgPath, join(krudoDir, 'index.ts'))}`)
  }
  return 0
}

/** Alphabetizes the @krudo/core import specifiers and builds the import line. */
const coreImport = (names: ReadonlyArray<string>): string =>
  `import { ${[...names].sort().join(', ')} } from '@krudo/core'`

// ---------------------------------------------------------------------------
// krudo add domain
// ---------------------------------------------------------------------------

const domainOptions = {
  root: { type: 'string' },
  json: { type: 'boolean' },
  help: { type: 'boolean', short: 'h' },
  system: { type: 'string' },
  namespace: { type: 'string' },
  context: { type: 'string' },
  'dry-run': { type: 'boolean' }
} as const

/** The complete `<NS>-F.<slug>.feature.ts` content for a domain, per the verified core signatures. */
const domainContent = (name: string, systemName: string | undefined, contextText: string | undefined): string => {
  const exportName = toPascalCase(name)
  const lines: Array<string> = [
    coreImport(
      systemName === undefined
        ? contextText === undefined
          ? ['domain']
          : ['context', 'domain']
        : ['domain', 'system', ...(contextText === undefined ? [] : ['context'])]
    ),
    ''
  ]
  if (systemName !== undefined) {
    lines.push(
      `/** ${systemName}. */`,
      `export const ${toPascalCase(systemName)} = system('${tsString(systemName)}')`,
      ''
    )
  }
  const parent = systemName === undefined ? '' : `, ${toPascalCase(systemName)}`
  const pipe = contextText === undefined ? '' : `.pipe(context('${tsString(contextText)}'))`
  lines.push(`/** ${name}. */`, `export const ${exportName} = domain('${tsString(name)}'${parent})${pipe}`)
  return lines.join('\n') + '\n'
}

/** The `krudo add domain` command — generates one complete domain feature file. */
export const addDomain: Command = {
  name: 'domain',
  summary: 'Generate a complete domain file in the krudo folder',
  help: `krudo add domain: generate one complete domain file

Writes krudo/<NS>-F.<slug>.feature.ts declaring the domain, ready to import
and never touching an existing file. Re-running with the same name is safe:
an existing file is skipped, not edited.

The namespace is taken from --namespace, or inferred when every claim file in
the krudo folder shares exactly one. Zero or several candidates: pass
--namespace.

Usage:
  krudo add domain "<name>" [--system "<system>"] [--context "<text>"]
                  [--namespace <NS>] [--dry-run] [--json] [--root <dir>]

Options:
  --system <name>      Declare the parent system in the same file and anchor the domain to it
  --context <text>     One sentence of business background, piped on as context(...)
  --namespace <NS>     The claim-code namespace, e.g. CART. Default: inferred from the krudo folder
  --dry-run            Print what would be written; touch nothing
  --json               Print { action, kind, name, file, export } instead of text
  --root <dir>         The krudo root: a path relative to the current directory.
                      Default: found upward from the current directory

Exit codes: 0 created, skipped, or dry-run; 2 for a usage error (bad namespace, wrong arguments).

Example:
  $ krudo add domain "Payments" --system "Ecommerce Platform" --namespace CART
  created   krudo/CART-F.payments.feature.ts
  appended  krudo/index.ts`,

  main: async (args, cwd) => {
    const parsed = parseAdd(args, domainOptions)
    if (parsed.positionals.length !== 1) {
      throw new UsageError({ message: 'add domain takes exactly one domain name' })
    }
    const name = parsed.positionals[0]!
    const { pkgPath, krudoDir } = await workspaceOf(parsed.root, cwd)
    const ns = resolveNamespace(parsed.namespace, krudoDir)
    const basename = `${ns}-F.${slug(name)}.feature.ts`
    const plan: Plan = {
      kind: 'domain',
      name,
      exportName: toPascalCase(name),
      abs: join(krudoDir, basename),
      rel: relativeTo(pkgPath, join(krudoDir, basename)),
      content: domainContent(name, parsed.system, parsed.context),
      barrel: barrelLine(toPascalCase(name), `${ns}-F.${slug(name)}.feature`)
    }
    return emit(parsed, plan, krudoDir, pkgPath)
  }
}

// ---------------------------------------------------------------------------
// krudo add feature
// ---------------------------------------------------------------------------

const featureOptions = {
  root: { type: 'string' },
  json: { type: 'boolean' },
  help: { type: 'boolean', short: 'h' },
  domain: { type: 'string' },
  'domain-file': { type: 'string' },
  namespace: { type: 'string' },
  context: { type: 'string' },
  'dry-run': { type: 'boolean' }
} as const

/** The parent domain link a generated feature file imports: its export name and file basename. */
interface Link {
  readonly exportName: string
  /** The file name without the .ts extension, e.g. `CART-F.payments.feature`. */
  readonly basename: string
}

/** The file name without the .ts extension, for a relative .js import or a parseCode call. */
const codeBasename = (file: string): string => basename(file).replace(/\.ts$/, '')

/**
 * Resolves the parent domain for a feature: --domain-file wins over the
 * index() lookup (a documented simplification: the export name is then the
 * PascalCase of the --domain value, so prefer the lookup path when unsure).
 * A missing or ambiguous domain is a lookup failure — nothing is written.
 */
const resolveDomainLink = async (
  domain: string | undefined,
  domainFile: string | undefined,
  workspace: Workspace
): Promise<Link | undefined> => {
  if (domain === undefined && domainFile === undefined) return undefined
  if (domain === undefined) {
    throw new UsageError({ message: '--domain-file needs --domain to name the parent' })
  }
  if (domainFile !== undefined) {
    return { exportName: toPascalCase(domain), basename: codeBasename(domainFile) }
  }
  const indexed = await runEffect(index(workspace))
  const matches: ReadonlyArray<DomainExport> = indexed.domains.filter((candidate) => candidate.name === domain)
  if (matches.length === 0) {
    throw new CliError({ message: `domain '${domain}' not found - run: krudo add domain "${domain}"` })
  }
  if (matches.length > 1) {
    throw new CliError({
      message: `domain '${domain}' is declared in ${matches.map((m) => m.file).join(', ')} - name one with --domain-file <path>`
    })
  }
  const found = matches[0]!
  return { exportName: found.export, basename: codeBasename(found.file) }
}

/** The complete `<NS>-F.<slug>.feature.ts` content for a feature, per the verified core signatures. */
const featureContent = (name: string, link: Link | undefined, contextText: string | undefined): string => {
  const core = contextText === undefined ? ['feature'] : ['context', 'feature']
  const lines: Array<string> = [coreImport(core)]
  if (link !== undefined) lines.push(`import { ${link.exportName} } from './${link.basename}.js'`)
  lines.push('')
  const parent = link === undefined ? '' : `, ${link.exportName}`
  const pipe = contextText === undefined ? '' : `.pipe(context('${tsString(contextText)}'))`
  lines.push(`/** ${name}. */`, `export const ${toPascalCase(name)} = feature('${tsString(name)}'${parent})${pipe}`)
  return lines.join('\n') + '\n'
}

/** The namespace a found domain file dictates, or undefined when its name carries none. */
const linkNamespace = (link: Link | undefined): string | undefined =>
  link === undefined ? undefined : parseCode(link.basename)?.namespace

// ---------------------------------------------------------------------------
// Feature lookup for krudo add requirement
// ---------------------------------------------------------------------------

/** Every indexed feature whose plain-text name matches exactly. */
export const findFeatureByName = (indexed: Index, name: string): ReadonlyArray<FeatureExport> =>
  indexed.features.filter((feature) => feature.name === name)

/** What a resolved feature gives the generated requirement file. */
interface FeatureTarget {
  /** The feature file, as found or as given. */
  readonly file: string
  /** The export name the requirement file imports. */
  readonly exportName: string
  /** The namespace read from the feature file's name. */
  readonly namespace: string
}

/**
 * Resolves the feature a requirement attaches to. An explicit --feature-file
 * wins over the lookup: the namespace comes from parseCode of its basename,
 * and the export name from the indexed declaration in that file when there
 * is one, else the PascalCase of the name (a documented simplification —
 * prefer the lookup path when unsure). Without a file, the index is matched
 * by exact name: one match is used; none or several are lookup failures that
 * leave the disk untouched.
 */
export const requireFeatureFile = (indexed: Index, name: string, explicitFile: string | undefined): FeatureTarget => {
  if (explicitFile !== undefined) {
    const base = codeBasename(explicitFile)
    const parsed = parseCode(base)
    if (parsed === undefined) {
      throw new CliError({ message: `cannot read a namespace from ${explicitFile} - pass --namespace <NS>` })
    }
    const inFile = findFeatureByName(indexed, name).find((feature) => codeBasename(feature.file) === base)
    return { file: explicitFile, exportName: inFile?.export ?? toPascalCase(name), namespace: parsed.namespace }
  }
  const matches = findFeatureByName(indexed, name)
  if (matches.length === 0) {
    throw new CliError({ message: `feature '${name}' not found - run: krudo add feature "${name}"` })
  }
  if (matches.length > 1) {
    throw new CliError({
      message: `feature '${name}' is declared in ${matches.map((m) => m.file).join(', ')} - name one with --feature-file <path>`
    })
  }
  const found = matches[0]!
  const parsed = parseCode(codeBasename(found.file))
  if (parsed === undefined) {
    throw new CliError({ message: `cannot read a namespace from ${found.file} - pass --namespace <NS>` })
  }
  return { file: found.file, exportName: found.export, namespace: parsed.namespace }
}

/** The `krudo add feature` command — generates one complete feature file. */
export const addFeature: Command = {
  name: 'feature',
  summary: 'Generate a complete feature file in the krudo folder',
  help: `krudo add feature: generate one complete feature file

Writes krudo/<NS>-F.<slug>.feature.ts declaring the feature, optionally
anchored to a domain found by name through the claim index. Re-running with
the same name is safe: an existing file is skipped, not edited.

The namespace follows the domain's file when one is linked; --namespace can
name it explicitly and must agree with it. Without a domain, the namespace is
inferred from the krudo folder.

Usage:
  krudo add feature "<name>" [--domain "<domain>"] [--domain-file <path>]
                [--context "<text>"] [--namespace <NS>] [--dry-run] [--json] [--root <dir>]

Options:
  --domain <name>        Anchor the feature to a domain found by name in the claim index
  --domain-file <path>   Link that exact file instead of the lookup; needs --domain
  --context <text>       One sentence of business background, piped on as context(...)
  --namespace <NS>       The claim-code namespace, e.g. CART. Default: the domain file's, else inferred
  --dry-run              Print what would be written; touch nothing
  --json                 Print { action, kind, name, file, export } instead of text
  --root <dir>           The krudo root: a path relative to the current directory.
                        Default: found upward from the current directory

Exit codes: 0 created, skipped, or dry-run; 1 when the domain is missing or ambiguous;
2 for a usage error.

Example:
  $ krudo add feature "Checkout" --domain "Payments" --namespace CART
  created   krudo/CART-F.checkout.feature.ts
  appended  krudo/index.ts`,

  main: async (args, cwd) => {
    const parsed = parseAdd(args, featureOptions)
    if (parsed.positionals.length !== 1) {
      throw new UsageError({ message: 'add feature takes exactly one feature name' })
    }
    const name = parsed.positionals[0]!
    const { workspace, pkgPath, krudoDir } = await workspaceOf(parsed.root, cwd)
    const link = await resolveDomainLink(parsed.domain, parsed.domainFile, workspace)

    // The linked domain file dictates the namespace; an explicit one must agree.
    const fromDomain = linkNamespace(link)
    if (fromDomain !== undefined && parsed.namespace !== undefined && parsed.namespace !== fromDomain) {
      throw new UsageError({
        message: `--namespace ${parsed.namespace} does not match ${fromDomain}, the namespace of the domain file ${link?.basename}`
      })
    }
    const ns = fromDomain ?? resolveNamespace(parsed.namespace, krudoDir)

    const basename = `${ns}-F.${slug(name)}.feature.ts`
    const plan: Plan = {
      kind: 'feature',
      name,
      exportName: toPascalCase(name),
      abs: join(krudoDir, basename),
      rel: relativeTo(pkgPath, join(krudoDir, basename)),
      content: featureContent(name, link, parsed.context),
      barrel: barrelLine(toPascalCase(name), `${ns}-F.${slug(name)}.feature`)
    }
    return emit(parsed, plan, krudoDir, pkgPath)
  }
}

/** The `krudo add requirement` command — generates one complete requirement file. */
export const addRequirement: Command = {
  name: 'requirement',
  summary: 'Generate a complete requirement file in the krudo folder',
  help: `krudo add requirement: generate one complete requirement file

Writes krudo/<NS>-R.<slug>.ts declaring the requirement under its feature,
with the outcome piped on as meta({ outcome }). The generated file has no
executor yet — add one by hand, or run krudo brief generate, before the
claim can run. Re-running with the same sentence is safe: an existing file
is skipped, not edited.

The feature is found by exact name through the claim index; --feature-file
names the file when several features share the name. The namespace follows
the feature's file, and --namespace must agree with it.

Usage:
  krudo add requirement "<sentence>" --feature "<feature>" [--feature-file <path>]
                       [--outcome fulfilled|constrained] [--context "<text>"]
                       [--namespace <NS>] [--dry-run] [--json] [--root <dir>]

Options:
  --feature <name>       The parent feature, found by exact name in the claim index (required)
  --feature-file <path>  Link that exact file when the name is ambiguous
  --outcome <value>      fulfilled (default) or constrained, piped on as meta({ outcome })
  --context <text>       One sentence of business background, piped on as context(...)
  --namespace <NS>       Must match the feature file's namespace when given
  --dry-run              Print what would be written; touch nothing
  --json                 Print { action, kind, name, file, export } instead of text
  --root <dir>           The krudo root: a path relative to the current directory.
                        Default: found upward from the current directory

Exit codes: 0 created, skipped, or dry-run; 1 when the feature is missing or ambiguous;
2 for a usage error.

Example:
  $ krudo add requirement "I can pay with a credit card" --feature "Checkout"
  created   krudo/CART-R.i-can-pay-with-a-credit-card.ts
  appended  krudo/index.ts`,

  main: async (args, cwd) => {
    const parsed = parseAdd(args, requirementOptions)
    if (parsed.positionals.length !== 1) {
      throw new UsageError({ message: 'add requirement takes exactly one requirement sentence' })
    }
    if (parsed.feature === undefined) {
      throw new UsageError({ message: 'add requirement needs --feature <name> to name the parent feature' })
    }
    const outcome = parsed.outcome ?? 'fulfilled'
    if (outcome !== 'fulfilled' && outcome !== 'constrained') {
      throw new UsageError({ message: `invalid --outcome '${outcome}' - use fulfilled or constrained` })
    }

    const name = parsed.positionals[0]!
    const { workspace, pkgPath, krudoDir } = await workspaceOf(parsed.root, cwd)
    const indexed = await runEffect(index(workspace))
    const feature = requireFeatureFile(indexed, parsed.feature, parsed.featureFile)

    if (parsed.namespace !== undefined && parsed.namespace !== feature.namespace) {
      throw new UsageError({
        message: `--namespace ${parsed.namespace} does not match ${feature.namespace}, the namespace of the feature file ${codeBasename(feature.file)}`
      })
    }

    const ns = feature.namespace
    const basename = `${ns}-R.${slug(name)}.ts`
    const plan: Plan = {
      kind: 'requirement',
      name,
      exportName: toCamelCase(name),
      abs: join(krudoDir, basename),
      rel: relativeTo(pkgPath, join(krudoDir, basename)),
      content: requirementContent(name, feature, parsed.context, outcome),
      barrel: barrelLine(toCamelCase(name), `${ns}-R.${slug(name)}`)
    }
    return emit(parsed, plan, krudoDir, pkgPath)
  }
}

// ---------------------------------------------------------------------------
// krudo add requirement
// ---------------------------------------------------------------------------

const requirementOptions = {
  root: { type: 'string' },
  json: { type: 'boolean' },
  help: { type: 'boolean', short: 'h' },
  feature: { type: 'string' },
  'feature-file': { type: 'string' },
  namespace: { type: 'string' },
  context: { type: 'string' },
  outcome: { type: 'string' },
  'dry-run': { type: 'boolean' }
} as const

/**
 * The complete `<NS>-R.<slug>.ts` content for a requirement, per the verified
 * core signatures. The generated file has no executor yet — one is added by
 * hand or through `brief generate` before the claim can run.
 */
const requirementContent = (
  name: string,
  feature: FeatureTarget,
  contextText: string | undefined,
  outcome: 'fulfilled' | 'constrained'
): string => {
  const core = contextText === undefined ? ['meta', 'requirement'] : ['context', 'meta', 'requirement']
  const pipe = contextText === undefined ? '' : `, context('${tsString(contextText)}')`
  const lines: Array<string> = [
    coreImport(core),
    `import { ${feature.exportName} } from './${codeBasename(feature.file)}.js'`,
    '',
    `/** ${name}. */`,
    `export const ${toCamelCase(name)} = requirement(`,
    `  '${tsString(name)}',`,
    `  ${feature.exportName}`,
    `).pipe(meta({ outcome: '${outcome}' })${pipe})`
  ]
  return lines.join('\n') + '\n'
}
