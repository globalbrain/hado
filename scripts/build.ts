import 'npm:typescript@^6.0.3'

import { default as rolldownDenoPlugin } from 'jsr:@deno/rolldown-plugin@^0.0.10'
import { parseArgs } from 'jsr:@std/cli@^1.0.32'
import { copy, ensureDir, expandGlob } from 'jsr:@std/fs@^1.0.24'
import { dirname, relative } from 'jsr:@std/path@^1.1.6'
import { dts as rolldownDts } from 'npm:rolldown-plugin-dts@^0.30.4'
import { build as rolldown } from 'npm:rolldown@^1.4.0'

const pick = [
  'name',
  'version',
  'description',
  'keywords',
  'homepage',
  'bugs',
  'license',
  'author',
  'contributors',
  'maintainers',
  'funding',
  'bin',
  'man',
  'repository',
  'scripts',
  'config',
  'engines',
  'os',
  'cpu',
  'publishConfig',
]

const denoJson: {
  imports: Record<string, string>
  exports?: string | Record<string, string>
  build?: { deps: string[]; peerDeps: string[] }
  publish?: { include: string[] }
  [key: string]: unknown
} = JSON.parse(await Deno.readTextFile('deno.json'))

const exports = typeof denoJson.exports === 'string' ? { '.': denoJson.exports } : (denoJson.exports ?? {})

const extractDependencies = (_deps: string[] = [], isOptional: boolean | null = false) => {
  const deps = _deps
    .filter((dep) => isOptional == null || dep.endsWith('?') === isOptional)
    .map((dep) => [dep.replace(/\?$/, ''), denoJson.imports[dep]?.split('@').at(-1) ?? '*'] as const)
  return deps.length ? Object.fromEntries(deps) : undefined
}

const dependencies = extractDependencies(denoJson.build?.deps)
const optionalDependencies = extractDependencies(denoJson.build?.deps, true)
const peerDependencies = extractDependencies(denoJson.build?.peerDeps, null)

const optionalPeerDependencyKeys = Object.keys(extractDependencies(denoJson.build?.peerDeps, true) ?? {})
const peerDependenciesMeta = optionalPeerDependencyKeys.length
  ? Object.fromEntries(optionalPeerDependencyKeys.map((dep) => [dep, { optional: true }]))
  : undefined

const external = [
  ...Object.keys(dependencies ?? {}),
  ...Object.keys(optionalDependencies ?? {}),
  ...Object.keys(peerDependencies ?? {}),
]

const args = parseArgs(Deno.args, {
  string: ['jsr'],
  default: { 'jsr': null },
})

const res = await rolldown({
  input: Object.values(exports),
  output: {
    dir: 'dist',
    cleanDir: true,
    chunkFileNames: 'chunks/[hash].js',
    comments: { annotation: true, jsdoc: false, legal: true },
    minify: { compress: true, mangle: false, codegen: false },
  },
  platform: 'neutral',
  transform: { target: 'es2020' },
  external,
  plugins: [rolldownDts(), rolldownDenoPlugin()],
})

const outputs = Object.fromEntries(
  res.output.flatMap((chunk) =>
    chunk.type === 'chunk' && chunk.isEntry && chunk.facadeModuleId
      ? [['./' + relative(Deno.cwd(), chunk.facadeModuleId), './' + chunk.fileName]]
      : []
  ),
)

// deno takes the types of a module from the declaration it points at, and unlike typescript it doesn't read a `.js`
// import in a declaration as `.d.ts`, so a declaration chunk that the entries share gets an empty module of its own
for (const dts of await Array.fromAsync(expandGlob('dist/**/*.d.ts'))) {
  const js = dts.path.replace(/\.d\.ts$/, '.js')
  const code = await Deno.readTextFile(js).catch(() => 'export {}\n')
  await Deno.writeTextFile(js, `/* @ts-self-types="./${dts.name}" */\n${code}`)
}

const pkg: Record<string, unknown> = {
  ...Object.fromEntries(pick.map((key) => [key, denoJson[key]])),
  type: 'module',
  exports: Object.fromEntries(Object.entries(exports).map(([key, value]) => [key, outputs[value]])),
  dependencies,
  optionalDependencies,
  peerDependencies,
  peerDependenciesMeta,
}

await Deno.writeTextFile('dist/package.json', JSON.stringify(pkg, null, 2))

if (args.jsr != null) {
  const jsr = {
    name: args.jsr || pkg.name,
    version: pkg.version,
    license: pkg.license,
    exports: pkg.exports,
    publish: { exclude: ['!.'] },
  }

  await Deno.writeTextFile('dist/jsr.json', JSON.stringify(jsr, null, 2))
}

await Promise.all(
  [...(denoJson.publish?.include ?? []), 'changelog', 'changelog.*', 'license', 'license.*', 'readme', 'readme.*']
    .map(async (file) => {
      await Promise.all(
        (await Array.fromAsync(expandGlob(file, { caseInsensitive: true, followSymlinks: true })))
          .map(async (entry) => {
            const path = relative(Deno.cwd(), entry.path)
            const dist = `dist/${path}`
            await ensureDir(dirname(dist))
            await copy(entry.path, dist, { overwrite: true })
          }),
      )
    }),
)
