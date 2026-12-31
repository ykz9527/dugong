import { existsSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import type { Image, Link, Paragraph, Root, Text } from 'mdast'
import remarkGfm from 'remark-gfm'
import remarkParse from 'remark-parse'
import { unified } from 'unified'
import { describe, expect, it } from 'vitest'

const require = createRequire(import.meta.url)

function parseGfm(markdown: string): Root {
    return unified().use(remarkParse).use(remarkGfm).parse(markdown) as Root
}

function resolvePackageDir(pkgName: string): string {
    let dir = dirname(require.resolve(pkgName))
    while (!existsSync(join(dir, 'package.json'))) {
        const parent = dirname(dir)
        if (parent === dir) {
            throw new Error(`Could not locate package root for ${pkgName}`)
        }
        dir = parent
    }
    return dir
}

describe('micromark linear-time patches', () => {
    it('confirms all three Bun dependency patches are active in installed packages', () => {
        const micromarkDir = resolvePackageDir('micromark')
        const autolinkDir = resolvePackageDir('micromark-extension-gfm-autolink-literal')
        const footnoteDir = resolvePackageDir('micromark-extension-gfm-footnote')

        for (const rel of ['lib/initialize/text.js', 'dev/lib/initialize/text.js']) {
            const source = readFileSync(join(micromarkDir, rel), 'utf8')
            expect(source).toContain('events.length = size')
            expect(source).not.toContain('events.splice(enter + 2')
        }

        for (const rel of ['lib/syntax.js', 'dev/lib/syntax.js']) {
            const autolinkSource = readFileSync(join(autolinkDir, rel), 'utf8')
            expect(autolinkSource).toContain('_gfmAutolinkLiteralOpening')

            const footnoteSource = readFileSync(join(footnoteDir, rel), 'utf8')
            expect(footnoteSource).toContain('_gfmFootnoteSearch')
        }
    })

    it('parses long contiguous data-token paragraphs linearly and preserves inline markup', () => {
        // Backslashes before non-escapable chars and failed '&' entities emit many
        // adjacent `data` events merged by `resolveAllText`.
        const body = 'a&b\\c '.repeat(4000)
        const input = `${body}**bold** and \`code\` ${body}`

        const start = performance.now()
        const tree = parseGfm(input)
        const elapsedMs = performance.now() - start

        expect(elapsedMs).toBeLessThan(2000)
        expect(tree.children).toHaveLength(1)
        const paragraph = tree.children[0] as Paragraph
        expect(paragraph.type).toBe('paragraph')
        expect(paragraph.children.map((child) => child.type)).toEqual([
            'text',
            'strong',
            'text',
            'inlineCode',
            'text',
        ])
        expect((paragraph.children[0] as Text).value).toBe(body)
        expect((paragraph.children[4] as Text).value).toBe(` ${body}`.trimEnd())
    })

    it('parses many opening brackets followed by URLs linearly while preserving link/autolink semantics', () => {
        const urlCount = 2000
        const urls = ' https://example.com/path'.repeat(urlCount)
        const adversarial = `${'['.repeat(200)}${urls}`

        const start = performance.now()
        const adversarialTree = parseGfm(adversarial)
        const elapsedMs = performance.now() - start

        expect(elapsedMs).toBeLessThan(2000)
        const adversarialParagraph = adversarialTree.children[0] as Paragraph
        const adversarialLinks = adversarialParagraph.children.filter(
            (child): child is Link => child.type === 'link'
        )
        expect(adversarialLinks).toHaveLength(urlCount)

        // URLs inside an actual markdown link must never become nested autolinks.
        const closedLinkTree = parseGfm(`[${' https://inner.example'.repeat(50)}](https://outer.example)`)
        const closedLinks = (closedLinkTree.children[0] as Paragraph).children.filter(
            (child): child is Link => child.type === 'link'
        )
        expect(closedLinks).toHaveLength(1)
        expect(closedLinks[0].url).toBe('https://outer.example')
        expect(closedLinks[0].children.every((child) => child.type === 'text')).toBe(true)

        // Balanced link or image before a bare URL must still allow the trailing URL to autolink.
        const balancedTree = parseGfm('[ok](https://a.example) ![img](https://img.example/a.png) https://b.example')
        const balancedLinks = (balancedTree.children[0] as Paragraph).children.filter(
            (child): child is Link => child.type === 'link'
        )
        expect(balancedLinks.map((link) => link.url)).toEqual([
            'https://a.example',
            'https://b.example',
        ])
    })

    it('parses long runs of closing brackets linearly while preserving valid footnote calls and images', () => {
        const leadBrackets = ']'.repeat(1500)
        const tailBrackets = ']'.repeat(500)
        const input = `Start[^a] ${leadBrackets} ![pic](https://example.com/a.png) [lnk](https://example.com) ${tailBrackets} end[^b]\n\n[^a]: first\n[^b]: second\n`

        const start = performance.now()
        const tree = parseGfm(input)
        const elapsedMs = performance.now() - start

        expect(elapsedMs).toBeLessThan(2000)
        const paragraph = tree.children[0] as Paragraph
        const footnoteRefs = paragraph.children
            .filter((child) => child.type === 'footnoteReference')
            .map((child) => ('identifier' in child ? child.identifier : ''))
        expect(footnoteRefs).toEqual(['a', 'b'])

        const images = paragraph.children.filter((child): child is Image => child.type === 'image')
        expect(images.map((image) => image.url)).toEqual(['https://example.com/a.png'])

        const links = paragraph.children.filter((child): child is Link => child.type === 'link')
        expect(links.map((link) => link.url)).toEqual(['https://example.com'])
    })
})
