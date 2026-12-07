/* 量：方寸对「每轮固定请求体」的贡献（模型实际看到的 schema 形状）。 */
import { buildTools } from '../lib/tool.js'
import { RULES_TEXT } from '../lib/prompt.js'

const defs = buildTools({ callTool: async () => ({}), log: () => {} })
const list = Array.isArray(defs) ? defs : (defs.tools || [])
let total = 0
const rows = []
for (const d of list) {
  const size = Buffer.byteLength(JSON.stringify({
    name: d.name, description: d.description, parameters: d.parameters,
  }), 'utf8')
  total += size
  rows.push([d.name, size])
}
rows.sort((a, b) => b[1] - a[1])
console.log('方寸工具数：' + rows.length)
console.log('工具 schema 合计：' + (total / 1024).toFixed(1) + ' KB')
for (const [n, s] of rows) console.log('  ' + n.padEnd(26) + (s / 1024).toFixed(2) + ' KB')
const rules = Buffer.byteLength(RULES_TEXT, 'utf8')
console.log('规则段：' + (rules / 1024).toFixed(1) + ' KB')
console.log('---')
console.log('每轮固定开销（工具 schema + 规则段）：' + ((total + rules) / 1024).toFixed(1) + ' KB')
