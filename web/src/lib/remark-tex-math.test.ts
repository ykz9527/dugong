import { describe, expect, it } from 'vitest'
import { unified } from 'unified'
import remarkParse from 'remark-parse'
import remarkGfm from 'remark-gfm'
import remarkRehype from 'remark-rehype'
import rehypeKatex from 'rehype-katex'
import { toHtml } from 'hast-util-to-html'
import remarkTexMath from './remark-tex-math'

function renderMath(markdown: string): string {
    const processor = unified()
        .use(remarkParse)
        .use(remarkGfm, { singleTilde: false })
        .use(remarkTexMath)
        .use(remarkRehype)
        .use(rehypeKatex, { strict: 'ignore' })
    const tree = processor.runSync(processor.parse(markdown))
    return toHtml(tree as never)
}

describe('remarkTexMath', () => {
    describe('inline single-dollar $...$', () => {
        it('renders inline math and preserves underscores without emphasis', () => {
            const html = renderMath('Compute $a_1 + a_2 = b_1 + b_2$ and $\\alpha_i$.')
            expect(html).toContain('class="katex"')
            expect(html).not.toContain('<em>')
            expect(html).not.toContain('katex-error')
        })

        it('renders inline math adjacent to CJK text and punctuation', () => {
            const html = renderMath('设函数$f(x) = x^2$，则$f(2) = 4$（其中$x \\in \\mathbb{R}$）。')
            expect(html).toContain('class="katex"')
            expect(html).not.toContain('$f(x)')
            expect(html).not.toContain('$f(2)')
        })

        it('supports CJK inside \\text{} and escaped \\$ inside math', () => {
            const html = renderMath('结果$\\text{总计} = x + \\$5$完成。')
            expect(html).toContain('class="katex"')
            expect(html).not.toContain('katex-error')
        })

        it('still parses math when preceded by a currency amount on the same line', () => {
            const html = renderMath('It costs $5 and satisfies $x = 1$.')
            expect(html).toContain('It costs $5 and satisfies ')
            expect(html).toContain('class="katex"')
        })

        it('supports slash- and comma-separated inline formulas', () => {
            const html = renderMath('Ratio $a$/$b$ and pair $x$,$y$.')
            expect(html.match(/class="katex"/g)?.length).toBe(4)
        })
    })

    describe('currency and shell variable safety', () => {
        it.each([
            ['currency sentence', 'The plan is $200/mo and the bill is $80 — total $400 saved.'],
            ['currency ranges', 'Costs $5-$10 or $5/$10 or $100,$200 or $1,000–$2,000.'],
            ['currency parens', 'Save $50 (was $100) on a $20/mo tier.'],
            ['currency suffix/prefix', 'US$50 and CA$60, or 50$ and 100$.'],
            ['shell paths & env vars', 'Set $HOME and $PATH, then check $HOME/$USER and $FOO:$BAR.'],
            ['shell assignments & braces', 'Compare ($foo) and ($bar), or $A=$B, or ${HOME}/${USER}.'],
            ['shell prompt across lines', 'user@host:~$ ls\ndev\nuser@host:~$'],
            ['empty/padded delimiters', '$ $ and $ a $ and $$$$ and \\(\\) and \\[\\]'],
            ['inline code spans', '`$E = mc^2$` and `\\(a + b\\)` and `\\[c + d\\]` and `$$e + f$$`'],
            ['fenced tex code block', '```tex\n$E = mc^2$\n```'],
            ['unclosed delimiters', 'Unclosed $E = mc^2 and \\(a + b and $$100'],
            ['escaped LaTeX delimiters', 'Literal \\\\(E = mc^2\\) and \\\\[E = mc^2\\]'],
        ])('keeps %s literal (no KaTeX)', (_, md) => {
            const html = renderMath(md)
            expect(html).not.toContain('class="katex"')
            expect(html).not.toContain('<math')
        })
    })

    describe('LaTeX \\(...\\) and \\[...\\] delimiters', () => {
        it('renders inline \\(...\\) with spaces and escaped backslashes', () => {
            const html = renderMath('Given \\( x_1 + x_2 = y \\) and \\(a \\\\ b\\).')
            expect(html.match(/class="katex"/g)?.length).toBe(2)
            expect(html).not.toContain('<em>')
            expect(html).not.toContain('katex-error')
        })

        it('renders block \\[...\\] in multiline, single-line, and opening-content forms', () => {
            const multi = renderMath('Consider:\n\\[\n\\int_0^1 x^2 \\, dx = \\frac{1}{3}\n\\]')
            expect(multi).toContain('class="katex-display"')
            expect(multi).not.toContain('katex-error')

            const single = renderMath('Consider:\n\\[E = mc^2\\]')
            expect(single).toContain('class="katex-display"')

            const opening = renderMath('\\[ \\begin{aligned}\na &= b \\\\\nc &= d\n\\end{aligned} \\]')
            expect(opening).toContain('class="katex-display"')
            expect(opening).not.toContain('katex-error')
        })

        it('renders inline \\[...\\] mid-sentence and multiple on one line', () => {
            const html = renderMath('Both \\[a = 1\\] and \\[b = 2\\] hold.')
            expect(html.match(/class="katex-display"/g)?.length).toBe(2)
        })

        it('does not swallow rest of document on unclosed \\[', () => {
            const html = renderMath('Consider:\n\\[\nE = mc^2\n\nFollowing paragraph.')
            expect(html).not.toContain('class="katex"')
            expect(html).toContain('Following paragraph.')
        })
    })

    describe('block and inline $$...$$ delimiters', () => {
        it('renders single-line and multiline $$...$$ as display math', () => {
            expect(renderMath('$$E = mc^2$$')).toContain('class="katex-display"')
            expect(renderMath('Consider:\n$$E = mc^2$$')).toContain('class="katex-display"')
            expect(renderMath('$$\nE = mc^2\n$$')).toContain('class="katex-display"')
        })

        it('preserves content on the opening line of multiline $$ blocks', () => {
            const html = renderMath('$$ \\begin{aligned}\na &= b + c \\\\\nd &= e + f\n\\end{aligned} $$')
            expect(html).toContain('class="katex-display"')
            expect(html).not.toContain('katex-error')
        })

        it('renders multiple inline $$...$$ on a single line', () => {
            const html = renderMath('$$a = 1$$ and $$b = 2$$')
            expect(html.match(/class="katex"/g)?.length).toBe(2)
            expect(html).not.toContain('katex-display')
        })

        it('works inside blockquotes, lists, and GFM tables', () => {
            expect(renderMath('> $$\n> E = mc^2\n> $$\n> after')).toContain('class="katex-display"')
            expect(renderMath('- $$E = mc^2$$')).toContain('class="katex-display"')
            expect(renderMath('- \\[E = mc^2\\]')).toContain('class="katex-display"')

            const tableHtml = renderMath('| Name | Formula |\n| --- | --- |\n| A | $x^2$ |\n| B | \\(y^2\\) |')
            expect(tableHtml).toContain('<table>')
            expect(tableHtml.match(/class="katex"/g)?.length).toBe(2)
        })

        it('renders streaming unclosed pure $$ fence without error', () => {
            const html = renderMath('$$\nE = mc^2')
            expect(html).toContain('class="katex-display"')
        })
    })
})
