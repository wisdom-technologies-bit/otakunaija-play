import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { afterEach, describe, expect, it } from 'vitest'

/**
 * The guard exists because Enzonic restores a build cache before installing.
 * When that cache holds a partial node_modules, pnpm decides the lockfile is
 * already satisfied and skips installing, and the build then fails with
 * "sh: 1: next: not found". These cases pin the three states that mattered:
 * no tree at all, a tree without the next CLI, and a healthy tree.
 */

const GUARD = fileURLToPath(new URL('../scripts/verify-install.mjs', import.meta.url))

const PACKAGES = ['next', 'react', 'react-dom', 'typescript', 'tailwindcss', '@tailwindcss/postcss']

const created: string[] = []

function makeRoot(): string {
  const root = mkdtempSync(path.join(tmpdir(), 'verify-install-'))
  created.push(root)
  return root
}

function write(root: string, relative: string, contents = ''): string {
  const target = path.join(root, relative)
  mkdirSync(path.dirname(target), { recursive: true })
  writeFileSync(target, contents)
  return target
}

/** A tree that satisfies every check the guard makes. */
function installFakeTree(root: string): void {
  for (const name of PACKAGES) {
    write(root, path.join('node_modules', name, 'package.json'), JSON.stringify({ name, version: '0.0.0' }))
  }

  write(
    root,
    path.join('node_modules', 'next', 'package.json'),
    JSON.stringify({ name: 'next', version: '0.0.0', bin: { next: './dist/bin/next' } }),
  )
  write(root, path.join('node_modules', 'next', 'dist', 'bin', 'next'), '#!/usr/bin/env node\n')

  mkdirSync(path.join(root, 'node_modules', '.bin'), { recursive: true })
  write(root, path.join('node_modules', '.bin', 'next'), '#!/usr/bin/env node\n')

  write(
    root,
    path.join('node_modules', '@swc', 'helpers', 'package.json'),
    JSON.stringify({
      name: '@swc/helpers',
      version: '0.5.23',
      exports: { './_/_interop_require_default': './esm/_interop_require_default.js' },
    }),
  )
  write(root, path.join('node_modules', '@swc', 'helpers', 'esm', '_interop_require_default.js'), 'export default 1\n')
}

function runCheck(root: string): { status: number; output: string } {
  try {
    const stdout = execFileSync('node', [GUARD, '--check'], {
      cwd: root,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, VERIFY_INSTALL_ROOT: root },
    })
    return { status: 0, output: stdout }
  } catch (error) {
    const failed = error as { status?: number; stdout?: string; stderr?: string }
    return { status: failed.status ?? 1, output: `${failed.stdout ?? ''}${failed.stderr ?? ''}` }
  }
}

afterEach(() => {
  while (created.length > 0) {
    const root = created.pop()
    if (root) rmSync(root, { recursive: true, force: true })
  }
})

describe('verify-install guard', () => {
  it('rejects a tree with no node_modules', () => {
    const result = runCheck(makeRoot())

    expect(result.status).toBe(1)
    expect(result.output).toContain('node_modules is missing')
  })

  it('rejects a restored tree whose next package never came back', () => {
    const root = makeRoot()
    installFakeTree(root)
    rmSync(path.join(root, 'node_modules', 'next'), { recursive: true, force: true })
    rmSync(path.join(root, 'node_modules', '.bin', 'next'), { force: true })

    const result = runCheck(root)

    expect(result.status).toBe(1)
    expect(result.output).toContain('next is not installed')
    expect(result.output).toContain('node_modules/.bin/next is missing')
  })

  it('rejects a dangling .bin/next symlink, which is what a cache that drops symlink targets leaves', () => {
    const root = makeRoot()
    installFakeTree(root)
    rmSync(path.join(root, 'node_modules', '.bin', 'next'), { force: true })
    symlinkSync(path.join('..', 'next', 'dist', 'bin', 'gone'), path.join(root, 'node_modules', '.bin', 'next'))

    const result = runCheck(root)

    expect(result.status).toBe(1)
    expect(result.output).toContain('node_modules/.bin/next is a dangling symlink')
  })

  it('rejects a tree where the swc helper Next requires does not resolve', () => {
    const root = makeRoot()
    installFakeTree(root)
    rmSync(path.join(root, 'node_modules', '@swc'), { recursive: true, force: true })

    const result = runCheck(root)

    expect(result.status).toBe(1)
    expect(result.output).toContain('@swc/helpers/_/_interop_require_default does not resolve')
  })

  it('accepts a complete tree', () => {
    const root = makeRoot()
    installFakeTree(root)

    const result = runCheck(root)

    expect(result.status).toBe(0)
    expect(result.output).toBe('')
  })
})
