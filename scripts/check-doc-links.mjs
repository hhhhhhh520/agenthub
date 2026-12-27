#!/usr/bin/env node
/**
 * Minimal markdown link checker for this repo.
 *
 * Scope:
 * - scans root *.md and markdown files under docs/ (and tests/README.md when present)
 * - checks relative file/directory links only
 * - ignores http(s)/mailto/tel/# links and anchors
 * - ignores links inside fenced code blocks and inline code
 *
 * Usage: node scripts/check-doc-links.mjs
 * Exit: 0 = all links resolve, 1 = broken links or missing scan root
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const skipDirs = new Set(['node_modules', '.next', '.git', 'coverage', 'experiments', 'projects', 'workspaces', 'test-results'])

function walkMarkdown(dir, out) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (skipDirs.has(entry.name)) continue
      walkMarkdown(path.join(dir, entry.name), out)
      continue
    }
    if (entry.isFile() && entry.name.endsWith('.md')) out.push(path.join(dir, entry.name))
  }
}

function stripCode(markdown) {
  const lines = markdown.split(/\r?\n/)
  let fence = false
  const kept = []
  for (const line of lines) {
    if (/^\s*```/.test(line)) {
      fence = !fence
      kept.push('')
      continue
    }
    if (fence) {
      kept.push('')
      continue
    }
    // Remove inline code spans so `[x](y)` examples are not checked.
    kept.push(line.replace(/`[^`]*`/g, ''))
  }
  return kept.join('\n')
}

function extractTargets(markdown) {
  const text = stripCode(markdown)
  const targets = []
  const linkRe = /!?\[[^\]]*\]\(([^)]+)\)/g
  let match
  while ((match = linkRe.exec(text)) !== null) targets.push(match[1].trim())
  return targets
}

function normalizeTarget(raw) {
  let target = raw
  if (target.startsWith('<') && target.endsWith('>')) target = target.slice(1, -1)
  target = target.split(/\s+/)[0]
  if (!target) return null
  if (/^(https?:|mailto:|tel:|data:)/i.test(target)) return null
  if (target.startsWith('#')) return null
  target = target.split('#')[0].split('?')[0]
  if (!target) return null
  try {
    target = decodeURI(target)
  } catch {
    // Keep raw target; existence check will report it if truly broken.
  }
  return target
}

const files = []
walkMarkdown(root, files)
const testsReadme = path.join(root, 'tests', 'README.md')
if (fs.existsSync(testsReadme)) files.push(testsReadme)

let broken = 0
let checked = 0
for (const file of files) {
  const rel = path.relative(root, file).replace(/\\/g, '/')
  const content = fs.readFileSync(file, 'utf8')
  for (const raw of extractTargets(content)) {
    const target = normalizeTarget(raw)
    if (!target) continue
    checked++
    const abs = path.resolve(path.dirname(file), target)
    if (!fs.existsSync(abs)) {
      console.log(`BROKEN ${rel} -> ${raw}`)
      broken++
    }
  }
}

console.log(`scanned ${files.length} markdown files, checked ${checked} relative links`)
console.log(broken === 0 ? 'links: ok' : `links: ${broken} broken`)
process.exit(broken === 0 ? 0 : 1)
