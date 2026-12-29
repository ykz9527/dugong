import { describe, expect, it } from 'vitest'
import {
    decodeFilePathCandidateHref,
    decodeFilePathHref,
    parseFileUriToPath,
    remarkFilePathLinks,
} from '@/lib/remark-file-path-links'

type TestNode = {
    type: string
    value?: string
    url?: string
    children?: TestNode[]
}

function transform(text: string): TestNode[] {
    const tree: TestNode = {
        type: 'root',
        children: [{ type: 'paragraph', children: [{ type: 'text', value: text }] }]
    }
    remarkFilePathLinks()(tree)
    return tree.children?.[0]?.children ?? []
}

// Run the plugin against a hand-built mdast paragraph (for inlineCode / link
// nodes that can't be produced from a plain text string).
function transformNodes(children: TestNode[]): TestNode[] {
    const tree: TestNode = {
        type: 'root',
        children: [{ type: 'paragraph', children }]
    }
    remarkFilePathLinks()(tree)
    return tree.children?.[0]?.children ?? []
}

function linkedPath(node: TestNode): string | null {
    return typeof node.url === 'string' ? decodeFilePathHref(node.url) : null
}

describe('remarkFilePathLinks', () => {
    it('links relative code paths and strips line suffixes from the target path', () => {
        const nodes = transform('Open web/src/router.tsx:42 please')
        const link = nodes.find((node) => node.type === 'link')

        expect(link?.children?.[0]?.value).toBe('web/src/router.tsx:42')
        expect(linkedPath(link!)).toBe('web/src/router.tsx')
    })

    it('links image and markdown filenames for preview', () => {
        const nodes = transform('See screenshot.png and README.md')
        const links = nodes.filter((node) => node.type === 'link')

        expect(links.map(linkedPath)).toEqual(['screenshot.png', 'README.md'])
    })

    it('autolinks Windows absolute paths as hapi-file-candidate (backslash-safe through hast)', () => {
        const nodes = transform('Open C:\\Users\\dev\\project\\handoff.md and D:/work/app/src/main.ts:12')
        const links = nodes.filter((node) => node.type === 'link')

        expect(links.map((n) => n.url)).toEqual([
            'hapi-file-candidate:' + encodeURIComponent('C:\\Users\\dev\\project\\handoff.md'),
            'hapi-file-candidate:' + encodeURIComponent('D:/work/app/src/main.ts'),
        ])
        for (const link of links) {
            expect(decodeFilePathHref(link.url as string)).toBeNull()
        }
    })

    it('does not link other absolute or parent paths', () => {
        const nodes = transform('Skip /Users/dev/project/a.png, ~/a.png and ../a.png')

        expect(nodes.some((node) => node.type === 'link')).toBe(false)
    })

    it('does not rewrite ordinary urls', () => {
        const nodes = transform('Visit https://example.com/web/src/router.tsx')

        expect(nodes.some((node) => node.type === 'link')).toBe(false)
    })

    it('links newly allowlisted diagram/doc/config extensions', () => {
        const nodes = transform('See docs/diagram.mmd, arch.puml, notes.rst, data.csv and app.ini')
        const links = nodes.filter((node) => node.type === 'link')

        expect(links.map(linkedPath)).toEqual([
            'docs/diagram.mmd',
            'arch.puml',
            'notes.rst',
            'data.csv',
            'app.ini'
        ])
    })

    it('does not link TLD-lookalike extensions in domains', () => {
        const nodes = transform('Reach example.org or foo.com for details')

        expect(nodes.some((node) => node.type === 'link')).toBe(false)
    })
})

// ── inlineCode autolinking (prong 2) ─────────────────────────────────────────

describe('remarkFilePathLinks — inlineCode', () => {
    it('links an inlineCode node whose whole value is a relative path', () => {
        const nodes = transformNodes([{ type: 'inlineCode', value: 'web/src/router.tsx' }])
        const link = nodes.find((node) => node.type === 'link')

        expect(linkedPath(link!)).toBe('web/src/router.tsx')
        // Preserves monospace by wrapping an inlineCode child.
        expect(link?.children?.[0]?.type).toBe('inlineCode')
        expect(link?.children?.[0]?.value).toBe('web/src/router.tsx')
    })

    it('links a bare filename inlineCode and strips line suffix from target', () => {
        const nodes = transformNodes([{ type: 'inlineCode', value: 'README.md:12' }])
        const link = nodes.find((node) => node.type === 'link')

        expect(linkedPath(link!)).toBe('README.md')
        expect(link?.children?.[0]?.value).toBe('README.md:12')
    })

    it('links a .mmd inlineCode path', () => {
        const nodes = transformNodes([{ type: 'inlineCode', value: 'docs/flow.mmd' }])
        expect(linkedPath(nodes.find((n) => n.type === 'link')!)).toBe('docs/flow.mmd')
    })

    it.each([
        'C:\\Users\\dev\\project\\handoff.md',
        'D:/work/app/src/main.ts:12'
    ])('autolinks Windows absolute inlineCode path %s as hapi-file-candidate', (value) => {
        const nodes = transformNodes([{ type: 'inlineCode', value }])
        const link = nodes.find((node) => node.type === 'link')!
        const expected = value.replace(/:\d+(?::\d+)?$/, '')
        expect(link.url).toBe('hapi-file-candidate:' + encodeURIComponent(expected))
        expect(decodeFilePathHref(link.url as string)).toBeNull()
        expect(link.children?.[0]?.type).toBe('inlineCode')
        expect(link.children?.[0]?.value).toBe(value)
    })

    it.each([
        'npm run build',
        'str.split()',
        'Math.PI',
        'array.map',
        'const x = 1',
        'obj.property',
        'foo.unknownext'
    ])('leaves non-path inlineCode %s untouched', (value) => {
        const nodes = transformNodes([{ type: 'inlineCode', value }])
        expect(nodes.some((node) => node.type === 'link')).toBe(false)
        expect(nodes[0]?.type).toBe('inlineCode')
    })

    it('does not link unsafe paths inside inlineCode', () => {
        for (const value of ['/etc/passwd.sh', '~/secrets.env', '../escape.ts']) {
            const nodes = transformNodes([{ type: 'inlineCode', value }])
            expect(nodes.some((node) => node.type === 'link')).toBe(false)
        }
    })
})

// ── explicit markdown link rewriting (prong 3) ───────────────────────────────

describe('remarkFilePathLinks — explicit markdown links', () => {
    function linkNode(url: string, label = 'label'): TestNode {
        return { type: 'link', url, children: [{ type: 'text', value: label }] }
    }

    it('rewrites [label](relative/file.md) to a hapi-file link and keeps the label', () => {
        const nodes = transformNodes([linkNode('docs/foo.md', 'the docs')])
        const link = nodes.find((node) => node.type === 'link')

        expect(linkedPath(link!)).toBe('docs/foo.md')
        expect(link?.children?.[0]?.value).toBe('the docs')
    })

    it('rewrites a relative link with a line suffix, stripping it from the target', () => {
        const nodes = transformNodes([linkNode('web/src/router.tsx:42')])
        expect(linkedPath(nodes.find((n) => n.type === 'link')!)).toBe('web/src/router.tsx')
    })

    it('rewrites ./ prefixed relative file links', () => {
        const nodes = transformNodes([linkNode('./diagram.mmd')])
        expect(linkedPath(nodes.find((n) => n.type === 'link')!)).toBe('./diagram.mmd')
    })

    it('rewrites a relative link with a #fragment, stripping it from the target', () => {
        const nodes = transformNodes([linkNode('docs/foo.md#section')])
        expect(linkedPath(nodes.find((n) => n.type === 'link')!)).toBe('docs/foo.md')
    })

    it('does not rewrite POSIX absolute file links (containment needs session cwd in <A>)', () => {
        const nodes = transformNodes([linkNode('/home/ada/coding/hapi/docs/a.md')])
        const link = nodes.find((n) => n.type === 'link')!
        expect(decodeFilePathHref(link.url as string)).toBeNull()
        expect(link.url).toBe('/home/ada/coding/hapi/docs/a.md')
    })

    it.each([
        'C:\\Users\\dev\\project\\handoff.md',
        'D:/work/app/src/main.ts:12',
        'D:/outside/secret.ts#L1',
    ])('rewrites Windows absolute file link %s to hapi-file-candidate (not premature hapi-file)', (url) => {
        const nodes = transformNodes([linkNode(url)])
        const link = nodes.find((node) => node.type === 'link')!
        const withoutMeta = url.replace(/#.*$/, '').replace(/\?.*$/, '')
        const expectedPath = withoutMeta.replace(/:\d+(?::\d+)?$/, '')
        expect(decodeFilePathHref(link.url as string)).toBeNull()
        expect(link.url).toBe('hapi-file-candidate:' + encodeURIComponent(expectedPath))
    })

    it.each([
        'https://example.com/a.md',
        'mailto:dev@example.com',
        'obsidian://open?file=a.md',
        '/abs/path.md',
        '/etc/passwd.sh',
        '~/home.md',
        '../escape.md',
        'foo:bar.md',
        '/settings',
        './relative-route',
        '#section',
        'file://other-host/home/ada/coding/hapi/docs/a.md',
        'file://evil.example/etc/passwd.sh',
        'file:///home/ada/coding/hapi/../../etc/passwd.sh',
        'file:///home/ada/coding/hapi/%2e%2e/%2e%2e/etc/passwd.sh',
        'file:///etc/passwd',
        'file:///settings',
        'file:/home/ada/docs/a.md',
    ])('does not rewrite non-file / unsafe link url %s', (url) => {
        const nodes = transformNodes([linkNode(url)])
        const link = nodes.find((node) => node.type === 'link')!
        // url is either untouched or still not a hapi-file target
        expect(decodeFilePathHref(link.url as string)).toBeNull()
        expect(decodeFilePathCandidateHref(link.url as string)).toBeNull()
        expect(link.url).toBe(url)
    })

    it.each([
        [
            'file:///home/fdse/ytest/pppt/代码数字孪生-整体故事.md',
            '/home/fdse/ytest/pppt/代码数字孪生-整体故事.md',
        ],
        [
            'file:///home/fdse/ytest/pppt/%E4%BB%A3%E7%A0%81%E6%95%B0%E5%AD%97%E5%AD%AA%E7%94%9F-%E6%95%B4%E4%BD%93%E6%95%85%E4%BA%8B.md',
            '/home/fdse/ytest/pppt/代码数字孪生-整体故事.md',
        ],
        [
            'file:///home/fdse/ytest/pppt/ppt-work/goal-4slide/svg_output/03_project_understanding.svg',
            '/home/fdse/ytest/pppt/ppt-work/goal-4slide/svg_output/03_project_understanding.svg',
        ],
        [
            'file:///home/fdse/My%20Project/notes.md#L10-L20',
            '/home/fdse/My Project/notes.md',
        ],
        [
            'file:///home/fdse/ytest/pppt/app.ts?raw=1#section',
            '/home/fdse/ytest/pppt/app.ts',
        ],
        [
            'file:///home/fdse/ytest/pppt/app.ts:10:2',
            '/home/fdse/ytest/pppt/app.ts',
        ],
        [
            'file://localhost/home/fdse/ytest/pppt/readme.md#L1-L5',
            '/home/fdse/ytest/pppt/readme.md',
        ],
        [
            'FILE://LOCALHOST/home/fdse/ytest/pppt/readme.md',
            '/home/fdse/ytest/pppt/readme.md',
        ],
        [
            'file:///C:/Users/dev/project/handoff.md#L10-L20',
            'C:/Users/dev/project/handoff.md',
        ],
        [
            'file:///c:/Users/dev/My%20Project/main.ts:10:2',
            'c:/Users/dev/My Project/main.ts',
        ],
        [
            'file://localhost/C:/Users/dev/project/diagram.svg',
            'C:/Users/dev/project/diagram.svg',
        ],
        [
            'file:///C%3A/Users/dev/project/handoff.md',
            'C:/Users/dev/project/handoff.md',
        ],
    ])('rewrites local file:// link %s to hapi-file-candidate (containment in <A>)', (url, expectedPath) => {
        const nodes = transformNodes([linkNode(url, 'file label')])
        const link = nodes.find((node) => node.type === 'link')!
        expect(decodeFilePathHref(link.url as string)).toBeNull()
        expect(link.url).toBe('hapi-file-candidate:' + encodeURIComponent(expectedPath))
        expect(decodeFilePathCandidateHref(link.url as string)).toBe(expectedPath)
        expect(link.children?.[0]?.value).toBe('file label')
    })
})

describe('parseFileUriToPath', () => {
    it.each([
        ['file:///home/fdse/a.md', '/home/fdse/a.md'],
        ['file://localhost/home/fdse/a.md', '/home/fdse/a.md'],
        ['file:///home/fdse/report%2050%25.md', '/home/fdse/report 50%.md'],
        ['file:///home/fdse/a..b/c.md#L10-L20', '/home/fdse/a..b/c.md'],
        ['file:///C:/Users/dev/a.md', 'C:/Users/dev/a.md'],
        ['file:///C:\\Users\\dev\\a.md', 'C:\\Users\\dev\\a.md'],
    ])('parses valid local file URI %s → %s', (uri, expected) => {
        expect(parseFileUriToPath(uri)).toBe(expected)
    })

    it.each([
        'file://evil.example/etc/passwd',
        'file://other-host/home/fdse/a.md',
        'file://127.0.0.1/home/fdse/a.md',
        'file://user@localhost/home/fdse/a.md',
        'file://localhost:8080/home/fdse/a.md',
        'file:////server/share/a.md',
        'file:///%2Fserver/share/a.md',
        'file:///%5Cserver/share/a.md',
        'file:///home/fdse/../secret.md',
        'file:///home/fdse/%2e%2e/secret.md',
        'file:///home/fdse/..%2fsecret.md',
        'file:///home/fdse/..%5csecret.md',
        'file:///C:/Users/../secret.md',
        'file:///home/fdse/%E0%A4%A.md',
        'file:///home/fdse/bad%00.md',
        'file:///home/fdse/bad\n.md',
        'file:/home/fdse/a.md',
        'file:///',
        'file:///C:/',
        'https://example.com/a.md',
    ])('rejects invalid or unsafe URI %s', (uri) => {
        expect(parseFileUriToPath(uri)).toBeNull()
    })
})

describe('decodeFilePathCandidateHref', () => {
    it('preserves literal % in filenames without double-decoding', () => {
        const path = '/home/fdse/report 50%.md'
        expect(decodeFilePathCandidateHref('hapi-file-candidate:' + encodeURIComponent(path))).toBe(path)
    })

    it('returns null for malformed percent-encoding', () => {
        expect(decodeFilePathCandidateHref('hapi-file-candidate:%E0%A4%A')).toBeNull()
    })
})

// ── standalone gate: rewriteExplicitLinks:false (file-preview surface) ────────
// The standalone renderer has no HappyChatContext, so a hapi-file: link would
// collapse to plain text. It disables explicit-link rewrite but keeps bare-path
// and inlineCode autolinks (already inert on that surface, so no regression).

describe('remarkFilePathLinks — rewriteExplicitLinks:false', () => {
    function transformStandalone(children: TestNode[]): TestNode[] {
        const tree: TestNode = { type: 'root', children: [{ type: 'paragraph', children }] }
        remarkFilePathLinks({ rewriteExplicitLinks: false })(tree)
        return tree.children?.[0]?.children ?? []
    }

    it('leaves explicit markdown links untouched (including file:// links)', () => {
        const nodes = transformStandalone([
            { type: 'link', url: 'docs/foo.md', children: [{ type: 'text', value: 'the docs' }] },
            { type: 'link', url: 'file:///home/fdse/ytest/pppt/代码数字孪生-整体故事.md', children: [{ type: 'text', value: 'story' }] },
        ])
        expect(nodes[0]?.url).toBe('docs/foo.md')
        expect(decodeFilePathHref(nodes[0]?.url as string)).toBeNull()
        expect(nodes[1]?.url).toBe('file:///home/fdse/ytest/pppt/代码数字孪生-整体故事.md')
        expect(decodeFilePathCandidateHref(nodes[1]?.url as string)).toBeNull()
    })

    it('still autolinks bare paths and inlineCode', () => {
        const nodes = transformStandalone([
            { type: 'text', value: 'see docs/flow.mmd and ' },
            { type: 'inlineCode', value: 'web/src/router.tsx' }
        ])
        const links = nodes.filter((node) => node.type === 'link')
        expect(links.map(linkedPath)).toEqual(['docs/flow.mmd', 'web/src/router.tsx'])
    })
})
