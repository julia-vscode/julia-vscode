import esbuild from 'esbuild'
import { fileURLToPath } from 'node:url'

const production = process.argv.includes('--production')
const watch = process.argv.includes('--watch')

/**
 * @type {import('esbuild').Plugin}
 */
const esbuildProblemMatcherPlugin = {
    name: 'esbuild-problem-matcher',

    setup(build) {
        build.onStart(() => {
            console.log('[watch] build started')
        })
        build.onEnd((result) => {
            result.errors.forEach(({ text, location }) => {
                console.error(`✘ [ERROR] ${text}`)
                if (location == null) return
                console.error(`    ${location.file}:${location.line}:${location.column}:`)
            })
            console.log('[watch] build finished')
        })
    },
}

const webOptions = {
    bundle: true,
    minify: production,
    sourcemap: true,
    sourcesContent: false,
    platform: 'browser',
    target: 'es2022',
    logLevel: 'warning',
    plugins: [esbuildProblemMatcherPlugin],
}

async function main() {
    const web = await esbuild.context({
        ...webOptions,
        entryPoints: ['src/web/extension.ts'],
        format: 'cjs',
        outfile: './dist/web/extension.js',
        external: ['vscode'],
        define: { 'import.meta.url': '"https://juliaw.invalid/src/index.mjs"' },
        loader: { '.jl': 'text' },
    })
    const juliawWorker = await esbuild.context({
        ...webOptions,
        entryPoints: [fileURLToPath(import.meta.resolve('@julialang/juliaw/worker'))],
        format: 'iife',
        outfile: './dist/web/juliaw-worker.js',
    })
    const ctx = await esbuild.context({
        entryPoints: ['src/extension.ts'],
        bundle: true,
        format: 'cjs',
        minify: production,
        sourcemap: true,
        sourcesContent: false,
        platform: 'node',
        outdir: './dist',
        external: [
            'vscode',
            'applicationinsights-native-metrics',
            '@opentelemetry/instrumentation',
            '@azure/opentelemetry-instrumentation-azure-sdk',
        ],
        logLevel: 'warning',
        plugins: [esbuildProblemMatcherPlugin],
    })
    for (const c of [ctx, web, juliawWorker]) {
        if (watch) {
            await c.watch()
        } else {
            await c.rebuild()
            await c.dispose()
        }
    }
}

main().catch((e) => {
    console.error(e)
    process.exit(1)
})
