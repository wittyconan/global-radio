// global-radio 每日源维护（只在 GitHub Actions 里跑，不在任何本地机器上跑）
//
// 每天做两件事：
//  1. 体检：逐个测官方表 40 个台（Range 只取前 1KB，不下载整条流）。
//     不通记 1 次 strike，连续 3 天不通才从表里撤掉；通了就清零。
//  2. 找新台：问 Radio Browser 要中文台（按投票排序），过筛后连续两天都
//     达标才追加到表尾，每天最多加 3 个。
//
// 达标标准（宁缺毋滥）：https、最终状态 2xx、首字节 < 3000ms、
// 最终地址不含 geoblock（美国出口会把限流台导向替代音频，那种不要）、
// 不在屏蔽名单上（CNR 全系、警广台北台——Chrome 里根本播不了）。
//
// 注意：GitHub 的机器在美国/欧洲，YES 933 这类只对美国限流的台它测出来
// 也是不通——这类台只靠人工（用户自己）验证，本脚本永远不碰 lastcheckok=1
// 且是人工确认过的台？不，本脚本只按连通性判；人工确认过的 3 个新加坡台
// （official-38/39/40）因为对美国限流会被判死，连续 3 天就被误删。
// 所以：人工确认过的台进 protectedUuids，体检只记录、不撤。
// protectedUuids 由人工在 officialStations.json 里 lastcheckok=1 且
// lastcheckoktime 存在的前提下自动推导？不——脚本直接读本文件底部的
// PROTECTED_UUIDS 常量，人工确认一个就往里加一个。

import { readFileSync, writeFileSync, existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import path from 'node:path'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(__dirname, '..')
const OFFICIAL_PATH = path.join(ROOT, 'src/data/officialStations.json')
const STATE_PATH = path.join(__dirname, 'station-maintenance-state.json')
const LAST_RUN_PATH = path.join(__dirname, 'station-maintenance-last-run.json')

// 人工在自己设备上实测通过、但 GitHub 出口测不通的台：只记录，不撤。
// 加台时把 uuid 写进来（official-38/39/40 = YES 933 / Love 972 / Capital 958）。
const PROTECTED_UUIDS = new Set(['official-38', 'official-39', 'official-40'])

// 和 src/services/radioApi.ts 里的拦截名单保持一致：Chrome 里播不了的源，永不加回。
const BLOCKED_PATTERNS = [
  /ngcdn\d*\.cnr\.cn/i,
  /satellitepull\.cnr\.cn/i,
  /stream\.pbs\.gov\.tw\/live\/TPS/i,
]

const RB_API = 'https://de1.api.radio-browser.info/json'
const UA = { 'User-Agent': 'global-radio-maintenance/1.0 (daily station check)' }
const HEALTH_TIMEOUT_MS = 8000
const NEW_TTFB_LIMIT_MS = 3000
const MAX_ADD_PER_DAY = 3
const DEAD_STRIKE_LIMIT = 3
const CONCURRENCY = 5

const nowIso = () => new Date().toISOString().replace('T', ' ').slice(0, 19)
const today = () => new Date().toISOString().slice(0, 10)
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

function isBlockedUrl(url) {
  return BLOCKED_PATTERNS.some((re) => re.test(url || ''))
}

function normalizeName(name) {
  return (name || '').toLowerCase().replace(/[^a-z0-9\u4e00-\u9fa5]+/g, ' ').trim()
}

// 只取前 1KB：能接通、头是对的就够了，不下载整条流。
async function probe(url) {
  const started = Date.now()
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), HEALTH_TIMEOUT_MS)
  try {
    const res = await fetch(url, {
      method: 'GET',
      headers: { ...UA, Range: 'bytes=0-1023' },
      redirect: 'follow',
      signal: controller.signal,
    })
    // 有些服务器不支持 Range 会回 200 全文，立刻取消 body 避免下载。
    await res.body?.cancel?.().catch(() => {})
    const ttfb = Date.now() - started
    const finalUrl = res.url || url
    const contentType = res.headers.get('content-type') || ''
    const acao = res.headers.get('access-control-allow-origin')
    return {
      ok: res.status >= 200 && res.status < 300,
      status: res.status,
      ttfb,
      finalUrl,
      contentType,
      acao,
      isM3u8: /\.m3u8(\?|$)/i.test(finalUrl) || /mpegurl/i.test(contentType),
      geoblocked: /geoblock/i.test(finalUrl),
    }
  } catch (err) {
    return { ok: false, status: 0, ttfb: Date.now() - started, error: String(err?.name || err) }
  } finally {
    clearTimeout(timer)
  }
}

async function mapLimit(items, limit, fn) {
  const results = []
  let i = 0
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (i < items.length) {
      const idx = i++
      results[idx] = await fn(items[idx], idx)
    }
  })
  await Promise.all(workers)
  return results
}

async function main() {
  const official = JSON.parse(readFileSync(OFFICIAL_PATH, 'utf-8'))
  const state = existsSync(STATE_PATH)
    ? JSON.parse(readFileSync(STATE_PATH, 'utf-8'))
    : { deadStrikes: {}, pendingAdds: [], lastRun: null, log: [] }
  state.deadStrikes ||= {}
  state.pendingAdds ||= []
  state.log ||= []

  const report = { date: today(), checked: official.length, ok: 0, dead: 0, removed: [], added: [], pending: 0, corsFlagged: [] }

  // ---- 1. 体检 ----
  const health = await mapLimit(official, CONCURRENCY, async (s) => ({ station: s, probe: await probe(s.url_resolved || s.url) }))
  const survivors = []
  for (const { station: s, probe: p } of health) {
    const uuid = s.stationuuid
    const alive = p.ok && !p.geoblocked && p.ttfb < HEALTH_TIMEOUT_MS
    if (alive) {
      report.ok++
      state.deadStrikes[uuid] = 0
      if (p.isM3u8 && !p.acao) report.corsFlagged.push(`${s.name}（${uuid}）：m3u8 无 CORS 头，Chrome 可能播不了`)
      survivors.push(s)
      continue
    }
    // 不通：先记 strike，不马上撤
    report.dead++
    if (PROTECTED_UUIDS.has(uuid)) {
      console.log(`[protected] ${s.name} (${uuid}) 不通但受人工保护，只记录不撤：status=${p.status} ttfb=${p.ttfb}ms`)
      survivors.push(s)
      continue
    }
    state.deadStrikes[uuid] = (state.deadStrikes[uuid] || 0) + 1
    console.log(`[dead ${state.deadStrikes[uuid]}/${DEAD_STRIKE_LIMIT}] ${s.name} (${uuid}): status=${p.status} ttfb=${p.ttfb}ms ${p.error || ''}`)
    if (state.deadStrikes[uuid] >= DEAD_STRIKE_LIMIT) {
      report.removed.push(`${s.name} (${uuid})`)
      delete state.deadStrikes[uuid]
    } else {
      survivors.push(s)
    }
    await sleep(50)
  }

  // ---- 2. 找新台 ----
  const existingNames = new Set(survivors.map((s) => normalizeName(s.name)))
  const existingUrls = new Set(survivors.map((s) => (s.url_resolved || s.url).split('?')[0]))
  let candidates = []
  try {
    const res = await fetch(
      `${RB_API}/stations/search?language=chinese&hidebroken=true&order=votes&reverse=true&limit=80&offset=0`,
      { headers: UA, signal: AbortSignal.timeout(15000) },
    )
    if (!res.ok) throw new Error(`RB API status ${res.status}`)
    candidates = await res.json()
  } catch (err) {
    console.log(`[discover] Radio Browser 查询失败，本轮跳过找新台：${err}`)
  }

  const fresh = candidates.filter((c) => {
    if (!c.url || !/^https:\/\//i.test(c.url)) return false
    if (isBlockedUrl(c.url_resolved || c.url)) return false
    if (existingNames.has(normalizeName(c.name))) return false
    if (existingUrls.has((c.url_resolved || c.url).split('?')[0])) return false
    return true
  })

  const tested = await mapLimit(fresh.slice(0, 30), CONCURRENCY, async (c) => ({ candidate: c, probe: await probe(c.url_resolved || c.url) }))
  const passed = tested.filter(({ probe: p }) => p.ok && !p.geoblocked && p.ttfb < NEW_TTFB_LIMIT_MS)
  console.log(`[discover] 候选 ${fresh.length} 个，实测通过 ${passed.length} 个（首字节 < ${NEW_TTFB_LIMIT_MS}ms、无 geoblock）`)

  // 连续两天通过才加：今天通过的先进 pending，明天还通过才正式加。
  const pendingByUuid = new Map(state.pendingAdds.map((p) => [p.stationuuid, p]))
  const passedUuids = new Set()
  for (const { candidate: c } of passed) {
    passedUuids.add(c.stationuuid)
    if (pendingByUuid.has(c.stationuuid)) {
      const entry = pendingByUuid.get(c.stationuuid)
      if (entry.firstSeen !== today() && report.added.length < MAX_ADD_PER_DAY) {
        const maxNum = survivors.reduce((m, s) => {
          const n = parseInt(String(s.stationuuid).replace('official-', ''), 10)
          return Number.isFinite(n) ? Math.max(m, n) : m
        }, 0)
        const station = {
          stationuuid: `official-${maxNum + 1}`,
          name: c.name,
          url: c.url,
          url_resolved: c.url_resolved || c.url,
          homepage: c.homepage || '',
          favicon: c.favicon || '',
          tags: c.tags || '',
          country: c.country || '',
          countrycode: c.countrycode || '',
          state: c.state || '',
          language: c.language || '',
          languagecodes: c.languagecodes || '',
          votes: c.votes || 0,
          clickcount: c.clickcount || 0,
          clicktrend: c.clicktrend || 0,
          codec: c.codec || '',
          bitrate: c.bitrate || 0,
          hls: c.hls || 0,
          lastcheckok: 1,
          lastchecktime: nowIso(),
          lastcheckoktime: nowIso(),
        }
        survivors.push(station)
        report.added.push(`${station.name}（${station.stationuuid}）`)
        pendingByUuid.delete(c.stationuuid)
        console.log(`[add] ${station.name} 连续两天达标，已加入官方表`)
      }
    } else {
      pendingByUuid.set(c.stationuuid, { ...c, firstSeen: today() })
      console.log(`[pending] ${c.name} 首次达标，进观察名单，明天还通过才加`)
    }
  }
  // 今天没通过的 pending 直接清掉（必须连续两天通过）
  for (const [uuid, entry] of [...pendingByUuid]) {
    if (!passedUuids.has(uuid) && entry.firstSeen !== today()) pendingByUuid.delete(uuid)
  }
  state.pendingAdds = [...pendingByUuid.values()]
  report.pending = state.pendingAdds.length

  // ---- 写回 ----
  writeFileSync(OFFICIAL_PATH, JSON.stringify(survivors, null, 2) + '\n', 'utf-8')
  state.lastRun = new Date().toISOString()
  state.log.unshift(`${report.date} 体检 ${report.checked} 个（通 ${report.ok} / 不通 ${report.dead}），撤 ${report.removed.length} 个，加 ${report.added.length} 个，观察中 ${report.pending} 个`)
  state.log = state.log.slice(0, 10)
  writeFileSync(STATE_PATH, JSON.stringify(state, null, 2) + '\n', 'utf-8')
  writeFileSync(LAST_RUN_PATH, JSON.stringify(report, null, 2) + '\n', 'utf-8')

  console.log(`SUMMARY checked=${report.checked} ok=${report.ok} dead=${report.dead} removed=${report.removed.length} added=${report.added.length} pending=${report.pending}`)
  if (report.removed.length) console.log('REMOVED:', report.removed.join('；'))
  if (report.added.length) console.log('ADDED:', report.added.join('；'))
  if (report.corsFlagged.length) console.log('CORS 注意：\n' + report.corsFlagged.join('\n'))
}

main().catch((err) => {
  console.error('station maintenance failed:', err)
  process.exit(1)
})
