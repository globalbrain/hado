/**
 * Credits:
 *
 * - @molt/core - MIT License
 *     Copyright (c) 2023 Chiezo
 *     https://github.com/hasundue/molt/blob/main/LICENSE
 */

import { parseFromJson } from 'jsr:@brc-dd/import-map@^0.25.0'
import { createCache } from 'jsr:@deno/cache-dir@^0.27.0'
import { createGraph } from 'jsr:@deno/graph@^0.111.1'
import type { DependencyJson } from 'jsr:@deno/graph@^0.111.1/types'
import { assertExists } from 'jsr:@std/assert@^1.0.19'
import { parseArgs } from 'jsr:@std/cli@^1.0.32'
import { fromFileUrl, resolve, toFileUrl } from 'jsr:@std/path@^1.1.6'
import * as SemVer from 'jsr:@std/semver@^1.0.8'
import { z } from 'npm:zod@4.6.7'
import { $ } from './_dax.ts'

// #region Vendored constants

const supportedProtocols = ['npm:', 'jsr:', 'http:', 'https:'] as const

const isNpmPackageMeta = z.object({
  'dist-tags': z.record(z.string(), z.string()),
  'versions': z.record(z.string(), z.object({})),
  'time': z.record(z.string(), z.string()).optional(),
})

const isJsrPackageMeta = z.object({
  'latest': z.string().nullable(),
  'versions': z.record(z.string(), z.object({ yanked: z.boolean().optional(), createdAt: z.string().optional() })),
})

const isGhPackageMeta = z.array(z.object({ name: z.string() }))

// #endregion

const args = parseArgs(Deno.args, { collect: ['x'] })
const excludes = (args.x ?? []) as string[]

// update deps in deno.json

const importMapUrl = toFileUrl(resolve('deno.json'))
let importMap = await Deno.readTextFile(importMapUrl)
const denoJson = JSON.parse(importMap) as {
  imports: Record<string, string> | undefined
  tasks: Record<string, string | { command?: string }> | undefined
  minimumDependencyAge?: unknown
}
const maxPublishedAt = getMaxPublishedAt(denoJson.minimumDependencyAge)
const ageExempt = (denoJson.minimumDependencyAge as { exclude?: string[] } | null)?.exclude ?? []

denoJson.imports = Object.fromEntries(
  await Promise.all(
    Object.entries(denoJson.imports ?? {}).map(async ([key, value]) => [key, await updateSpecifier(value)]),
  ),
)

const tasks = denoJson.tasks ?? {}

for (const [name, task] of Object.entries(tasks)) {
  if (typeof task === 'string') tasks[name] = await updateDepsInCommand(task)
  else if (task.command) task.command = await updateDepsInCommand(task.command)
}

await Deno.writeTextFile('deno.json', importMap = JSON.stringify(denoJson, null, 2))
await $`deno fmt deno.json`

// update deps in files

const files = (await $`git ls-files -- '*.ts'`.lines()).filter(Boolean).map((file) => toFileUrl(resolve(file)).href)
const resolvedImportMap = parseFromJson(importMapUrl, importMap, { expandImports: true })
const graph = await createGraph(files, { ...createCache(), resolve: resolvedImportMap.resolve.bind(resolvedImportMap) })

await Promise.all(graph.modules.map((mod) => updateDepsInFile(mod.specifier, mod.dependencies)))

// regenerate lock file

const lock = await Deno.readTextFile('deno.lock').catch(() => null)

try {
  await Deno.remove('deno.lock')
} catch (e) {
  if (!(e instanceof Deno.errors.NotFound)) console.error(e)
}

try {
  await $`deno install --lock=deno.lock -e ${files.map((name) => $.escapeArg(name)).join(' ')}`
  await $`deno install` // install deps in deno.json/package.json
} catch (e) {
  if (lock !== null) await Deno.writeTextFile('deno.lock', lock) // don't leave the project without a lock file
  throw e
}

// #region Update logic

/**
 * Tasks run dependencies by their specifiers too, like `deno run -A jsr:@scope/name@1.2.3`.
 */
async function updateDepsInCommand(command: string) {
  const pattern = /\b(?:npm:|jsr:|https?:\/\/)[^\s'"`;|&()<>]+/g
  const updated = new Map<string, string>()

  await Promise.all([...new Set(command.match(pattern))].map(async (specifier) => {
    updated.set(specifier, await updateSpecifier(specifier))
  }))

  return command.replace(pattern, (specifier) => updated.get(specifier)!)
}

async function updateDepsInFile(url: string, deps?: DependencyJson[]) {
  if (!files.includes(url) || !deps?.length) return
  const path = fromFileUrl(url)

  const file = await Deno.readFile(path)
  let text = new TextDecoder().decode(file)

  await Promise.all(deps.map(async (dep) => {
    const newSpecifier = await updateSpecifier(dep.specifier)
    if (newSpecifier === dep.specifier) return
    text = text.replaceAll(dep.specifier, newSpecifier)
  }))

  await Deno.writeTextFile(path, text)
}

async function updateSpecifier(specifier: string) {
  if (!supportedProtocols.some((protocol) => specifier.startsWith(protocol))) return specifier

  const parsed = parseDependency(specifier)
  if (!parsed.version || excludes.includes(parsed.name)) return specifier

  let rangeSpecifier: string | undefined = undefined
  if (parsed.version && /^[~^]/.test(parsed.version)) {
    rangeSpecifier = parsed.version[0]
    parsed.version = parsed.version.slice(1)
  }

  const resolved = await resolveLatestVersion(parsed)
  if (!resolved) {
    console.log(`Could not resolve latest version for ${specifier}`)
    return specifier
  }

  resolved.version = `${rangeSpecifier || ''}${resolved.version}`
  return stringifyDependency(resolved)
}

/**
 * Deno refuses to install the versions published within the minimum dependency age. (a day by default)
 * https://docs.deno.com/go/minimum-dependency-age
 */
function getMaxPublishedAt(age: unknown): number {
  if (typeof age === 'object' && age !== null) age = (age as { age?: unknown }).age
  if (age == null) return Date.now() - 24 * 60 * 60 * 1000
  if (/^\d+$/.test(`${age}`)) return Date.now() - Number(age) * 60 * 1000 // minutes
  if (!/^P/i.test(`${age}`)) return Date.parse(`${age}`) // absolute cutoff date
  const duration = Temporal.Duration.from(`${age}`)
  return Date.now() - duration.total({ unit: 'milliseconds', relativeTo: Temporal.Now.plainDateTimeISO() })
}

/**
 * Leaves out the versions that are too new to be installed.
 * If that includes the latest one, the newest stable version left takes its place.
 */
function dropTooNew(
  { protocol, name }: Dependency,
  publishedAt: Record<string, string | undefined>,
  versions: string[],
  distTags: Record<string, string>,
): [versions: string[], distTags: Record<string, string>] {
  // packages can be exempted from the minimum dependency age, like `npm:chalk` or `npm:@scope/*`
  const id = protocol + name
  if (ageExempt.some((entry) => entry.endsWith('*') ? id.startsWith(entry.slice(0, -1)) : id === entry)) {
    return [versions, distTags]
  }

  const isOldEnough = (version: string) => !(Date.parse(publishedAt[version] ?? '') > maxPublishedAt)
  versions = versions.filter(isOldEnough)
  if (!distTags.latest || isOldEnough(distTags.latest)) return [versions, distTags]

  const latest = SemVer.parse(distTags.latest)
  const newest = versions
    .map((version) => SemVer.parse(version))
    .filter((version) => !version.prerelease?.length && SemVer.compare(version, latest) < 0)
    .sort(SemVer.compare)
    .at(-1)

  return newest ? [versions, { ...distTags, latest: SemVer.format(newest) }] : [[], distTags]
}

// #endregion

// #region Vendored functions

/**
 * Properties of a dependency parsed from an import specifier.
 */
interface Dependency {
  /**
   * The URL protocol of the dependency.
   * @example
   * ```ts
   * const { protocol } = Dependency.parse(
   *   new URL("https://deno.land/std/fs/mod.ts")
   * );
   * // -> "https:"
   */
  protocol: string
  /**
   * The name of the dependency.
   * @example
   * ```ts
   * const { name } = Dependency.parse(
   *   new URL("https://deno.land/std@0.205.0/fs/mod.ts")
   * );
   * // -> "deno.land/std"
   * ```
   */
  name: string
  /**
   * The version string of the dependency.
   * @example
   * ```ts
   * const { version } = Dependency.parse(
   *   new URL("https://deno.land/std@0.205.0/fs/mod.ts")
   * );
   * // -> "0.205.0"
   * ```
   */
  version?: string
  /**
   * The subpath of the dependency.
   * @example
   * ```ts
   * const { path } = Dependency.parse(
   *   new URL("https://deno.land/std@0.205.0/fs/mod.ts")
   * );
   * // -> "/fs/mod.ts"
   *
   * const { path } = Dependency.parse(
   *   new URL("npm:node-emoji@2.0.0")
   * );
   * // -> ""
   * ```
   */
  path: string
}

/**
 * Properties of a dependency parsed from an updated import specifier.
 * The `version` property is guaranteed to be present.
 */
interface UpdatedDependency extends Dependency {
  version: string
}

/**
 * Parse properties of a dependency from the given URL.
 * @example
 * ```ts
 * const { name, version, path } = Dependency.parse(
 *   new URL("https://deno.land/std@0.200.0/fs/mod.ts")
 * );
 * // -> { name: "deno.land/std", version: "0.200.0", path: "/fs/mod.ts" }
 * ```
 */
function parseDependency(url: string | URL): Dependency {
  url = new URL(url)
  const protocol = url.protocol
  const body = url.hostname + url.pathname

  // First attempt: standard @version format
  const matched = body.match(/^(?<name>.+)@(?<version>[^/]+)(?<path>\/.*)?$/)
  if (matched) {
    assertExists(matched.groups)
    const { name, version } = matched.groups
    const path = matched.groups.path ?? ''
    return { protocol, name: name!, version, path }
  }

  // Second attempt: GitHub-style versioning in path
  const githubMatch = body.match(/^(?<name>(?:[^/]+\/)+[^/]+)\/(?<version>v?\d+\.\d+\.\d+)(?<path>\/.*)?$/)
  if (githubMatch) {
    assertExists(githubMatch.groups)
    const { name, version } = githubMatch.groups
    const path = githubMatch.groups.path ?? ''
    return { protocol, name: name!, version, path }
  }

  return { protocol, name: body, path: '' }
}

/**
 * Convert the given protocol to a URL scheme.
 */
function addSeparator(protocol: string): string {
  switch (protocol) {
    case 'file:':
    case 'http:':
    case 'https:':
      return protocol + '//'
    default:
      return protocol
  }
}

/**
 * Convert the given dependency to a URL string.
 * @example
 * ```ts
 * const uri = toURL({
 *   protocol: "https:",
 *   name: "deno.land/std",
 *   version: "1.0.0",
 *   path: "/fs/mod.ts",
 * });
 * // -> "https://deno.land/std@1.0.0/fs/mod.ts"
 * ```
 */
function stringifyDependency(
  dependency: Dependency,
  include: { protocol?: boolean; version?: boolean; path?: boolean } = {},
): string {
  include = { protocol: true, version: true, path: true, ...include }

  const header = include.protocol ? addSeparator(dependency.protocol) : ''
  const version = include.version
    ? (dependency.version ? (isGithub(dependency) ? '/' : '@') + dependency.version : '')
    : ''
  const path = include.path ? dependency.path : ''

  return `${header}${dependency.name}${version}` + path
}

/**
 * Resolve the latest version of the given dependency.
 *
 * @returns The latest version of the given dependency, or `undefined` if the
 * latest version of dependency is unable to resolve.
 *
 * @throws An error if the dependency is not found in the registry.
 *
 * @example
 * ```ts
 * await resolveLatestVersion(
 *   Dependency.parse(new URL("https://deno.land/std@0.200.0/fs/mod.ts"))
 * );
 * // -> { name: "deno.land/std", version: "0.207.0", path: "/fs/mod.ts" }
 * ```
 */
function resolveLatestVersion(dependency: Dependency): Promise<UpdatedDependency | undefined> {
  const constraint = dependency.version ? SemVer.tryParseRange(dependency.version) : undefined
  if (constraint && constraint.flat().length > 1) return Promise.resolve(undefined)
  return _resolveLatestVersion(dependency)
}

async function _resolveLatestVersion(dependency: Dependency): Promise<UpdatedDependency | undefined> {
  switch (dependency.protocol) {
    case 'npm:': {
      const response = await fetch(`https://registry.npmjs.org/${dependency.name}`)
      if (!response.ok) break
      const pkg = isNpmPackageMeta.parse(await response.json())
      const [versions, distTags] = dropTooNew(dependency, pkg.time ?? {}, Object.keys(pkg.versions), pkg['dist-tags'])
      const latestVersion = getLatestVersion(versions, dependency.version, distTags)
      if (!latestVersion) break
      return { ...dependency, version: latestVersion }
    }

    case 'jsr:': {
      const response = await fetch(`https://jsr.io/${dependency.name}/meta.json`)
      if (!response.ok) break
      const meta = isJsrPackageMeta.parse(await response.json())
      const [versions, distTags] = dropTooNew(
        dependency,
        Object.fromEntries(Object.entries(meta.versions).map(([version, { createdAt }]) => [version, createdAt])),
        Object.entries(meta.versions).filter(([_, { yanked }]) => !yanked).map(([version]) => version),
        meta.latest ? { latest: meta.latest } : {},
      )
      const latestVersion = getLatestVersion(versions, dependency.version, distTags)
      if (!latestVersion) break
      return { ...dependency, version: latestVersion }
    }

    case 'http:':
    case 'https:': {
      if (isGithub(dependency)) {
        const response = await fetch(`https://api.github.com/repos/${dependency.name.slice(26)}/tags`)
        if (!response.ok) break
        const tags = isGhPackageMeta.parse(await response.json())
        const hasVPrefix = !!tags[0]?.name.startsWith('v')
        const latestVersion = getLatestVersion(
          tags.map((tag) => tag.name.slice(hasVPrefix ? 1 : 0)),
          dependency.version?.slice(hasVPrefix ? 1 : 0),
          {},
        )
        if (!latestVersion) break
        return { ...dependency, version: (hasVPrefix ? 'v' : '') + latestVersion }
      }

      const response = await fetch(
        addSeparator(dependency.protocol) + dependency.name,
        { method: 'GET' },
      )
      await response.arrayBuffer()
      if (!response.redirected) break
      const redirected = parseDependency(response.url + dependency.path)
      if (!redirected.version) break
      const latest = redirected as UpdatedDependency
      return { ...latest, path: dependency.path === '/' ? '/' : latest.path }
    }
  }
  return
}

export function getLatestVersion(
  _versions: string[],
  currentVersion: string | undefined,
  distTags: Record<string, string>,
): string | undefined {
  if (_versions.length === 0) return

  const versions = _versions.map((v) => SemVer.parse(v)).sort(SemVer.compare).reverse()
  const latest = distTags.latest ? SemVer.parse(distTags.latest) : versions[0]!

  const current = currentVersion ? SemVer.parse(currentVersion) : latest
  if (SemVer.compare(latest, current) >= 0) return SemVer.format(latest)

  const range = SemVer.parseRange('^' + currentVersion)
  for (const version of versions) {
    if (SemVer.satisfies(version, range) && SemVer.compare(version, current) >= 0) return SemVer.format(version)
  }

  return
}

function isGithub(dependency: Dependency): boolean {
  return dependency.name.startsWith('raw.githubusercontent.com/')
}

// #endregion

/**
 * TODO:
 * - remove vendored code when https://github.com/hasundue/molt/issues/194 and
 *   https://github.com/hasundue/molt/issues/195 are resolved
 * - use dep.code.span / dep.type.span to update lines instead of replaceAll when
 *   https://github.com/denoland/deno_graph/issues/80 is fixed
 */
