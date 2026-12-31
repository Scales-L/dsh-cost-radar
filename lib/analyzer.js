/**
 * dsh-cost-radar — installed-plugin savings analyzer.
 *
 * Initial evaluation of each installed plugin from two cheap signals:
 *   1. the plugin's own package.json text (description / keywords) and name;
 *   2. the runtime savings that this report could actually attribute to it
 *      (billion-context compaction, batched tool calls, dsh-cost-radar's own
 *      auto prune / guard blocks).
 *
 * Only signal 2 is ever counted as money saved. Text classification only
 * decides how to present and prioritize the rest. Platform-side discounts
 * (automatic cache-hit pricing, peak/off-peak pricing) are never listed here.
 */
import fs from 'node:fs/promises'
import path from 'node:path'

export const SELF_PACKAGE = 'dsh-cost-radar'
// Older profile dependencies (scoped 0.9.x and unscoped 0.1–0.8.x) map to the
// new package name so the plugin's savings are never counted twice.
export const LEGACY_SELF_PACKAGES = ['@scales-l/dsh-cost-guard', 'dsh-cost-guard']

const KNOWN = {
  'billion-context': {
    label: '上下文压缩',
    note: '自动压缩过长上下文，减少每步重复读旧上下文的缓存费；优化收益由会话投影的未压缩体积与压缩后压力之差估算，已计入瀑布。',
  },
  'dsh-batch-tool-calls': {
    label: '批量工具调用',
    note: '提示模型在一步里并行发出多个互不依赖的工具调用，减少中间步骤；优化收益由会话步骤结构反推，已计入瀑布。',
  },
  [SELF_PACKAGE]: {
    label: 'DSH Cost Radar',
    note: '自动修剪超大工具结果（可逆）、空闲时自动压缩、拦截重复/空白工具调用，并固定注入最终审查提示词；修剪与拦截的估算优化收益计入瀑布，提示词效果无法单独归因、不计入。',
  },
  '@agi-fans/dsh-better': {
    label: '提示词深化助手',
    note: '/better 用只读助手把需求补全后再开工，本身会多花一次调用；目标是减少返工，收益无法单独归因，不计入优化收益。',
  },
  'dsh-tool-budget': {
    label: '工具预算',
    note: '按场景/档位隐藏用不上的工具定义，可能降低每步提示 tokens；本插件读不到它当前生效档位，不计入优化收益。',
  },
  'cc-safety-net': {
    label: '安全拦截',
    note: '执行前拦截破坏性命令与密钥访问，避免的是事故损失、不是 token 费用，不计入优化收益。',
  },
  'dsh-cost-meter': {
    label: '费用计量',
    note: '可选的费用明细与价格表来源；DSH Cost Radar 已按会话日志自算费用，不依赖它的账本或接口，它不参与费用优化。',
  },
  'dsh-codexserver-cost-bridge': {
    label: 'Codex 费用桥接',
    note: '把 Codex 原生用量按会话归因并计入外部用量与今日合计，不直接降低费用；没有它 Codex 花费进不了账。',
  },
  'dsh-cost-bridge': {
    label: 'Codex 费用桥接（旧包名）',
    note: '把 Codex 原生用量按会话归因并计入外部用量与今日合计，不直接降低费用；没有它 Codex 花费进不了账。',
  },
  'codex-cost-bridge': {
    label: 'Codex 费用桥接',
    note: '把 Codex 原生用量按会话归因并计入外部用量与今日合计，不直接降低费用；没有它 Codex 花费进不了账。',
  },
  'dsh-context': {
    label: '上下文洞察',
    note: '只读展示上下文构成与耗时，不直接降低费用。',
  },
  'dsh-better-sidebar': {
    label: 'Better Sidebar',
    note: '界面侧栏布局/外观增强，不改变模型调用与 token 消耗。',
  },
  'dsh-claude-preset': {
    label: 'Claude Code 预设',
    note: '改变提示词与工具使用风格，可能影响步数但无法与任务难度分离，不计入优化收益。',
  },
  'dsh-plugin-codex-app-server': {
    label: 'Codex 提供方接入',
    note: '让 DSH 会话使用 Codex 提供方；其原生用量经费用桥接按会话归因，本身不直接降低费用。',
  },
  'dsh-pet': {
    label: '桌宠 dsh-pet',
    note: '桌宠与余额/用量展示，不直接降低费用（也是本机资源占用大户）。',
  },
}

const RULES = [
  {
    status: 'likely',
    re: /(compress|compact|context|上下文|压缩|memory|精简|prune|token)/,
    note: '包说明显示与上下文体积/压缩/精简相关，可能减少重复读取；尚无独立可观测数据，暂不计入优化收益。',
  },
  {
    status: 'likely',
    re: /(batch|批量|parallel|并行|fan-?out|merge-?call)/,
    note: '包说明显示可能合并/并行多次调用，减少中间步骤；尚无独立可观测数据，暂不计入优化收益。',
  },
  {
    status: 'support',
    re: /(cost|billing|费用|计费|ledger|账本|余额|usage|用量|quota|额度)/,
    note: '计量、账本或额度/余额展示类插件；提供数据或可见性，不直接减少模型费用。',
  },
  {
    status: 'support',
    re: /(safe|security|guard|protect|cookie|安全|拦截|密钥|权限|审计|cookie)/,
    note: '安全/防护/权限类插件；避免的是事故与越权风险，不是 token 费用，不计入优化收益。',
  },
  {
    status: 'indirect',
    re: /(prompt|提示词|persona|预设|preset|风格|style|claude|codex|provider|提供方|接入|connection|connector|订阅|subscription|router|路由|模型)/,
    note: '提示词/模型接入/路由类插件，可能间接影响步数或单价，但无法与任务难度、价格波动分离，不计入优化收益。',
  },
  {
    status: 'none',
    re: /(sidebar|ui|theme|icon|draw|paint|pet|桌宠|美化|界面|布局|动画|皮肤|wallpaper|widget|挂件|markdown|preview|viewer|渲染|菜单|侧栏)/,
    note: '界面/展示/桌宠类插件，不改变模型调用与 token 消耗，不直接影响费用。',
  },
]

function classifyFromText(name, desc, keywords) {
  const text = `${name} ${desc || ''} ${(keywords || []).join(' ')}`.toLowerCase()
  for (const r of RULES) if (r.re.test(text)) return { status: r.status, note: r.note }
  return {
    status: 'watch',
    note: desc ? `包说明：${String(desc).slice(0, 120)}。未识别出直接影响 token 费用的机制，待观察，不计入优化收益。` : '缺少说明，未识别出直接影响 token 费用的机制，待观察，不计入优化收益。',
  }
}

async function readManifest(profileDir, name) {
  try {
    const p = path.join(profileDir, 'node_modules', name, 'package.json')
    const j = JSON.parse(await fs.readFile(p, 'utf8'))
    return { desc: String(j.description || ''), keywords: Array.isArray(j.keywords) ? j.keywords.map(String) : [] }
  } catch { return { desc: '', keywords: [] } }
}

export async function analyzePlugins({ installedDeps = {}, profileDir = '', runtime = {} } = {}) {
  // A profile upgraded from an older release may still list a legacy key;
  // show one canonical self entry so its savings are never counted twice.
  const legacy = new Set(LEGACY_SELF_PACKAGES)
  const names = []
  for (const rawName of Object.keys(installedDeps || {})) {
    const name = legacy.has(rawName) ? SELF_PACKAGE : rawName
    if (!names.includes(name)) names.push(name)
  }
  if (!names.includes(SELF_PACKAGE)) names.push(SELF_PACKAGE)
  const num = (v) => Number(v) || 0
  const items = []
  let known = 0
  for (const name of names) {
    const knownDef = KNOWN[name] || null
    const manifest = await readManifest(profileDir, name)
    const label = knownDef ? knownDef.label : name
    let status = 'watch'
    let note = ''
    let savedSessionCny = 0
    let savedTodayCny = 0
    if (knownDef) {
      known += 1
      if (name === 'billion-context') {
        status = 'quantified'
        savedSessionCny = num(runtime.compressSessionCny)
        savedTodayCny = num(runtime.compressDayCny)
      } else if (name === 'dsh-batch-tool-calls') {
        status = 'quantified'
        savedSessionCny = num(runtime.batchSessionCny)
        savedTodayCny = num(runtime.batchDayCny)
      } else if (name === SELF_PACKAGE) {
        status = 'quantified'
        savedSessionCny = num(runtime.pruneSessionCny) + num(runtime.guardSessionCny)
        savedTodayCny = num(runtime.pruneDayCny) + num(runtime.guardDayCny)
      } else {
        status = name === '@agi-fans/dsh-better' || name === 'dsh-tool-budget' || name === 'dsh-claude-preset' ? 'indirect'
          : name === 'cc-safety-net' || name === 'dsh-cost-meter' || name === 'dsh-codexserver-cost-bridge' || name === 'dsh-cost-bridge' || name === 'codex-cost-bridge' || name === 'dsh-plugin-codex-app-server' ? 'support'
            : 'none'
      }
      note = knownDef.note
    } else {
      const cls = classifyFromText(name, manifest.desc, manifest.keywords)
      status = cls.status
      note = manifest.desc ? `${cls.note}（包说明：${manifest.desc.slice(0, 96)}）` : cls.note
    }
    items.push({
      name, label, status, savedSessionCny, savedTodayCny, note,
      desc: manifest.desc,
      source: knownDef ? 'known' : 'text',
    })
  }
  const rank = { quantified: 0, likely: 1, indirect: 2, support: 3, none: 4, watch: 5 }
  items.sort((a, b) => (rank[a.status] ?? 9) - (rank[b.status] ?? 9) || b.savedTodayCny - a.savedTodayCny || a.name.localeCompare(b.name))
  return {
    items,
    otherCount: 0,
    knownCount: known,
    totalCount: items.length,
    note: '评估依据：① 已观测到的插件实际优化收益（上下文压缩、批量工具调用、DSH Cost Radar 修剪/拦截，计入瀑布）；② 各插件 package.json 的名称/说明关键词 + 已知机制。其余未识别的插件标为「待观察」，不计入优化收益。平台自动的缓存命中与峰谷价差不计。',
  }
}
