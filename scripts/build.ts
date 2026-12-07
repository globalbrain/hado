import 'npm:typescript@^6.0.3'

import { default as rolldownDenoPlugin } from 'jsr:@deno/rolldown-plugin@^0.0.10'
import { denoPlugins as esbuildDenoPlugin } from 'jsr:@luca/esbuild-deno-loader@^0.11.1'
import { parseArgs } from 'jsr:@std/cli@^1.0.32'
import { copy, emptyDir, ensureDir, expandGlob } from 'jsr:@std/fs@^1.0.24'
import { dirname, relative } from 'jsr:@std/path@^1.1.6'
import type { Plugin as EsbuildPlugin } from 'npm:esbuild@0.28.2'
import { build as esbuild } from 'npm:esbuild@0.28.2'
import { dts as rolldownDts } from 'npm:rolldown-plugin-dts@^0.30.4'
import { build as rolldown } from 'npm:rolldown@^1.4.0'
import { default as esbuildDts } from 'npm:unplugin-isolated-decl@^0.17.1/esbuild'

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

const entryPoints = Object.values(exports)
const external = [
  ...Object.keys(dependencies ?? {}),
  ...Object.keys(optionalDependencies ?? {}),
  ...Object.keys(peerDependencies ?? {}),
]

await emptyDir('dist')

const args = parseArgs(Deno.args, {
  string: ['bundler', 'jsr-name'],
  boolean: ['minify', 'minify-identifiers', 'minify-syntax', 'minify-whitespace'],
  default: {
    'bundler': 'esbuild',
    'jsr-name': null,
    'minify': null,
    'minify-identifiers': null,
    'minify-syntax': null,
    'minify-whitespace': null,
  },
})

if (!['esbuild', 'rolldown'].includes(args.bundler)) {
  console.error(`Invalid bundler: ${args.bundler}. Only 'esbuild' and 'rolldown' are supported.`)
  Deno.exit(1)
}

const outputs = await (args.bundler === 'rolldown' ? useRolldown : useEsbuild)()

async function useRolldown(): Promise<Record<string, string>> {
  const res = await rolldown({
    input: entryPoints,
    output: {
      dir: 'dist',
      format: 'esm',
      minify: {
        codegen: args['minify-whitespace'] ?? args.minify ?? false,
        compress: args['minify-syntax'] ?? args.minify ?? true,
        mangle: args['minify-identifiers'] ?? args.minify ?? false,
      },
    },
    platform: 'neutral',
    transform: { target: 'es2020' },
    external,
    plugins: [rolldownDts(), rolldownDenoPlugin()],
  })

  return Object.fromEntries(
    res.output.flatMap((chunk) =>
      chunk.type === 'chunk' && chunk.isEntry && chunk.facadeModuleId
        ? [['./' + relative(Deno.cwd(), chunk.facadeModuleId), './' + chunk.fileName]]
        : []
    ),
  )
}

async function useEsbuild(): Promise<Record<string, string>> {
  const res = await esbuild({
    // esbuild-deno-loader vendors the types of esbuild <0.25.6, which are not assignable to the newer ones
    plugins: [esbuildDts({ include: entryPoints }), ...esbuildDenoPlugin() as EsbuildPlugin[]],
    entryPoints,
    outdir: 'dist',
    bundle: true,
    format: 'esm',
    platform: 'neutral',
    target: 'es2022',
    external,
    metafile: true,
    minify: args.minify ?? false,
    minifyIdentifiers: args['minify-identifiers'] ?? args.minify ?? false,
    minifySyntax: args['minify-syntax'] ?? args.minify ?? true,
    minifyWhitespace: args['minify-whitespace'] ?? args.minify ?? false,
    write: false,
  })

  await Promise.all(
    res.outputFiles.map(async (file) => {
      await ensureDir(dirname(file.path))
      const text = file.path.endsWith('.js') ? file.text.replace(/[ \t]*\/\*\*[^]*?\*\/\n?/g, '') : file.text
      await Deno.writeTextFile(file.path, text)
    }),
  )

  return Object.fromEntries(
    Object.entries(res.metafile.outputs).flatMap(([key, value]) =>
      value.entryPoint ? [['./' + value.entryPoint, key.replace(/^dist\//, './')]] : []
    ),
  )
}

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

const jsr = {
  name: args['jsr-name'] ?? pkg.name,
  version: pkg.version,
  license: pkg.license,
  exports: pkg.exports,
  publish: { exclude: ['!.'] },
}

await Deno.writeTextFile('dist/package.json', JSON.stringify(pkg, null, 2))
await Deno.writeTextFile('dist/jsr.json', JSON.stringify(jsr, null, 2))

await Promise.all(
  [...(denoJson.publish?.include ?? []), 'license', 'license.*', 'changelog', 'changelog.*', 'readme', 'readme.*']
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
