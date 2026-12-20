import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import en from './en'
import zhCN from './zh-CN'

function collectSourceFiles(dir: string, out: string[] = []): string[] {
    for (const name of readdirSync(dir)) {
        const full = join(dir, name)
        const st = statSync(full)
        if (st.isDirectory()) {
            if (name === 'locales') continue
            collectSourceFiles(full, out)
        } else if (/\.(ts|tsx)$/.test(name) && !/\.test\.(ts|tsx)$/.test(name)) {
            out.push(full)
        }
    }
    return out
}

describe('locale static keys', () => {
    it('keeps en and zh-CN key sets identical', () => {
        const enKeys = Object.keys(en).sort()
        const zhKeys = Object.keys(zhCN).sort()
        expect(enKeys).toEqual(zhKeys)
    })

    it('defines every static t(...) key used in web/src', () => {
        const srcRoot = resolve(__dirname, '../..')
        const enMap = en as Record<string, string>
        const zhMap = zhCN as Record<string, string>
        const missing: string[] = []
        const callRe = /(?<!\.)\bt\(\s*['"]([a-zA-Z0-9_.-]+)['"]/g

        for (const file of collectSourceFiles(srcRoot)) {
            const content = readFileSync(file, 'utf8')
            for (const match of content.matchAll(callRe)) {
                const key = match[1]
                if (!(key in enMap) || !(key in zhMap)) {
                    missing.push(`${file.slice(srcRoot.length + 1)}: ${key}`)
                }
            }
        }

        expect(missing).toEqual([])
    })
})
