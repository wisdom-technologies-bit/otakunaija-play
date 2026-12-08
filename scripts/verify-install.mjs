#!/usr/bin/env node
/**
 * Refuse to build on a node_modules tree that cannot run the build.
 *
 * Enzonic restores a "local build cache" before installing. When that cache
 * holds a partial or stale node_modules, pnpm reads node_modules/.modules.yaml,
 * decides the lockfile is already satisfied, prints "Lockfile is up to date,
 * resolution step is skipped", and does nothing. The build then dies with
 * "sh: 1: next: not found" because node_modules/.bin/next (a symlink) or the
 * next package itself never came back.
 *
 * This guard runs first in `pnpm run build`. It checks the handful of entries
 * the build and the server actually load, and if any are missing it throws the
 * tree away and reinstalls once, so a bad cache costs a reinstall instead of a
 * failed deploy.
 *
 *   node scripts/verify-install.mjs           check, repair if needed
 *   node scripts/verify-install.mjs --check   check only, exit 1 when broken
 */

import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { existsSync, lstatSync, readFileSync, rmSync, statSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

/** Packages the build and the running server load directly. */
export const REQUIRED_PACKAGES = [
  'next',
  'react',
  'react-dom',
  'typescript',
  'tailwindcss',
  '@tailwindcss/postcss',
]

/**
 * The specifier Next 16's own compiled CJS requires. It only exists in
 * @swc/helpers 0.5+, and it was the module that killed the server at boot.
 */
export const REQUIRED_SPECIFIERS = ['@swc/helpers/_/_interop_require_default']

function describeError(error) {
  return error instanceof Error ? error.message.split('\n')[0] : String(error)
}

function resolves(target) {
  try {
    statSync(target)
    return true
  } catch {
    return false
  }
}

/**
 * Returns a list of human readable problems, empty when the tree looks usable.
 */
export function findInstallProblems(root = process.cwd()) {
  const problems = []
  const modules = path.join(root, 'node_modules')

  if (!existsSync(modules)) {
    problems.push('node_modules is missing')
    return problems
  }

  for (const name of REQUIRED_PACKAGES) {
    const manifest = path.join(modules, name, 'package.json')
    if (!resolves(manifest)) {
      problems.push(`${name} is not installed (${path.relative(root, manifest)} missing)`)
    }
  }

  const nextManifest = path.join(modules, 'next', 'package.json')
  if (resolves(nextManifest)) {
    let bin = 'dist/bin/next'
    try {
      const parsed = JSON.parse(readFileSync(nextManifest, 'utf8'))
      const declared = typeof parsed.bin === 'string' ? parsed.bin : parsed.bin?.next
      if (typeof declared === 'string' && declared.length > 0) bin = declared
    } catch {
      // Fall through to the default bin path.
    }
    const binPath = path.join(modules, 'next', bin)
    if (!resolves(binPath)) {
      problems.push(`next is installed without its CLI (${path.relative(root, binPath)} missing)`)
    }
  }

  const binLink = path.join(modules, '.bin', 'next')
  if (!existsSync(binLink)) {
    let dangling = false
    try {
      lstatSync(binLink)
      dangling = true
    } catch {
      dangling = false
    }
    problems.push(dangling ? 'node_modules/.bin/next is a dangling symlink' : 'node_modules/.bin/next is missing')
  }

  for (const specifier of REQUIRED_SPECIFIERS) {
    try {
      createRequire(path.join(modules, 'next', 'package.json')).resolve(specifier)
    } catch (error) {
      problems.push(`${specifier} does not resolve from next (${describeError(error)})`)
    }
  }

  return problems
}

function runInstall(root) {
  const args = ['install', '--frozen-lockfile', '--config.confirmModulesPurge=false']
  const attempts = [
    ['corepack', ['pnpm', ...args]],
    ['pnpm', args],
  ]

  let lastError
  for (const [command, commandArgs] of attempts) {
    try {
      execFileSync(command, commandArgs, { cwd: root, stdio: 'inherit' })
      return
    } catch (error) {
      lastError = error
    }
  }
  throw lastError ?? new Error('no package manager available to reinstall dependencies')
}

function main(argv) {
  const checkOnly = argv.includes('--check')
  const root = process.env.VERIFY_INSTALL_ROOT ? path.resolve(process.env.VERIFY_INSTALL_ROOT) : process.cwd()

  const problems = findInstallProblems(root)
  if (problems.length === 0) return 0

  for (const problem of problems) {
    console.error(`[verify-install] ${problem}`)
  }

  if (checkOnly) {
    console.error('[verify-install] node_modules cannot run the build (--check, nothing changed)')
    return 1
  }

  console.error('[verify-install] reinstalling from the lockfile, the restored cache was not usable')

  try {
    rmSync(path.join(root, 'node_modules'), { recursive: true, force: true })
    runInstall(root)
  } catch (error) {
    console.error(`[verify-install] reinstall failed: ${describeError(error)}`)
    return 1
  }

  const remaining = findInstallProblems(root)
  if (remaining.length > 0) {
    for (const problem of remaining) {
      console.error(`[verify-install] still broken after reinstall: ${problem}`)
    }
    return 1
  }

  console.error('[verify-install] reinstall complete, node_modules is usable again')
  return 0
}

const invokedDirectly =
  process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)

if (invokedDirectly) {
  process.exitCode = main(process.argv.slice(2))
}
