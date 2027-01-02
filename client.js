/**
 * 记忆插件 — Client 半部（浏览器动态模块）
 *
 * 注册内容：
 * 1. sidebar.panellist —— 左侧栏"记忆"面板图标。
 * 2. main —— 以相同 id 为 key 的主面板：记忆管理页（统计、四类筛选、搜索、按记忆分倒序的列表、
 *    新建/编辑、置顶、低分清理与已过期恢复）。
 *
 * 数据来源：Host 半部注册的 /memory/api 路由（同源 fetch）。
 * 样式：全部使用主题 token（--dsw-alias-*），组件内渲染 <style>，卸载即移除。
 */
window.__ModuleLoader__.load({
  id: '@local/memory',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useState, useEffect, useMemo, useRef, useCallback } = React
    // React < 18 没有 useId：用 ref 保证同一组件生命周期内 id 稳定，label 关联才不会失效。
    const useId =
      React.useId ??
      (() => {
        const ref = useRef(null)
        if (ref.current === null) ref.current = `mem-${Math.random().toString(36).slice(2)}`
        return ref.current
      })

    const NS = 'memory'
    const PANEL_ID = 'memory'
    const API = '/memory/api'
    const KINDS = ['value', 'principle', 'best', 'experience']
    const KIND_COLOR = {
      value: 'var(--dsw-alias-brand-primary)',
      principle: 'var(--dsw-alias-state-success-primary)',
      best: 'var(--dsw-alias-state-warn-primary)',
      experience: 'var(--dsw-alias-label-secondary)',
    }
    const BAD_COLOR = 'var(--dsw-alias-state-error-primary)'

    /* ---------- 词典 ---------- */
    const zh = {
      'panel.label': '记忆',
      'page.title': '记忆',
      'page.subtitle': '沉淀可长期复用的记忆：价值观、原则、最佳实践与经验。对话开始自动注入，会话中自动识别或手动登记。',
      'kind.value': '价值观',
      'kind.principle': '原则',
      'kind.best': '最佳实践',
      'kind.experience': '经验',
      'kind.question.value': '我要什么、我在意谁',
      'kind.question.principle': '遇到这类事该怎么判',
      'kind.question.best': '具体该怎么做',
      'kind.question.experience': '当时发生了什么',
      'kind.rule.value': '记在意的、承诺的与重要的关系',
      'kind.rule.principle': '少而稳：只记通用、稳定的判断准则',
      'kind.rule.best': '带边界：标明环境、版本与前提',
      'kind.rule.experience': '记落差：情境、结果与预期差距',
      'tone.good': '好的经验',
      'tone.bad': '避坑指南',
      'tab.all': '全部',
      'tab.expired': '已过期',
      'action.new': '新建记忆',
      'action.edit': '编辑',
      'action.delete': '删除',
      'action.save': '保存',
      'action.cancel': '取消',
      'action.pin': '置顶',
      'action.unpin': '取消置顶',
      'action.expire': '清理低分记忆',
      'action.restore': '恢复',
      'action.restoreAll': '全部恢复',
      'action.refresh': '刷新',
      'action.close': '关闭',
      'action.retry': '重试',
      'search.placeholder': '搜索标题、内容、标签…',
      'field.kind': '类别',
      'field.title': '标题',
      'field.title.placeholder': '一句话概括',
      'field.title.required': '请填写标题',
      'field.content': '内容',
      'field.content.placeholder': '正文',
      'field.content.required': '请填写内容',
      'field.content.optional': '可空，作为补充说明',
      'field.boundary': '适用边界',
      'field.boundary.placeholder': '例如：Node 20+ / 同一文件系统内 / 仅限本仓库',
      'field.boundary.required': '最佳实践必须标明适用边界',
      'field.boundary.hint': '环境一变就容易过时，必须标明',
      'field.situation': '情境',
      'field.situation.placeholder': '当时处于什么情况',
      'field.outcome': '结果',
      'field.outcome.placeholder': '实际发生了什么',
      'field.gap': '落差',
      'field.gap.placeholder': '预期与实际的差距是什么',
      'field.gap.required': '经验必须记录“落差”',
      'field.gap.hint': '没有落差的经验不会被保存',
      'field.tags': '标签',
      'field.tags.placeholder': '用逗号分隔',
      'field.tone': '倾向',
      'stat.expirable': '可清理 {n} 条',
      'stat.pinned': '置顶 {n}',
      'stat.capture': '自动识别 {turns} 轮 · 入库 {captured} 条',
      'stat.capture.failed': '失败 {n} 次',
      'stat.capture.off': '自动识别已关闭',
      'score.label': '记忆分',
      'score.detail': '记忆分 {score} = {kind}权重 {weight} × 保留度 {retention}（时间 {recency} / 访问 {utility} / 反馈 {feedback}）',
      'access.label': '被召回 {n} 次',
      'feedback.none': '用户对产生该记忆的回答点赞或点踩会影响分数（仅自动识别的记忆会关联对话反馈）',
      'feedback.up': '赞',
      'feedback.down': '踩',
      'updated': '更新于 {t}',
      'source.auto': '自动识别',
      'source.manual': '手动',
      'source.agent': 'Agent',
      'pinned': '已置顶',
      'expired.badge': '已过期',
      'probation.badge': '观察中',
      'probation.title': '自动识别的新记忆有 3 天观察期：不参与注入，被召回命中、点赞或人工确认后立即转正；到期仍零访问零反馈则自动退场。',
      'empty': '还没有记忆',
      'empty.hint': '点击“新建记忆”，或在对话中让 Agent 记住值得长期保留的内容。',
      'empty.expired': '没有已过期的记忆',
      'empty.filtered': '没有匹配的记忆',
      'confirm.delete.title': '删除这条记忆？',
      'confirm.delete.body': '删除后不可恢复。',
      'confirm.expire.title': '清理低分记忆',
      'confirm.expire.body': '将把保留度低于 {threshold} 且登记超过 {days} 天的记忆标记为过期（置顶的除外）。共 {n} 条可清理。被清理的记忆不再注入与召回，可在“已过期”中恢复。',
      'expired.result': '已将 {n} 条低分记忆标记为过期',
      'notice.saved': '已保存',
      'notice.duplicate': '已存在高度相似的记忆，未重复登记',
      'notice.deleted': '已删除',
      'notice.notFound': '记忆已不存在，列表已刷新',
      'notice.restored': '已恢复',
      'notice.restoredAll': '已恢复 {n} 条',
      'notice.pinned': '已置顶',
      'notice.unpinned': '已取消置顶',
      'state.loading': '加载中…',
      'state.updating': '更新中…',
      'state.saving': '保存中…',
      'error.load': '加载失败',
      'error.unavailable': '记忆接口不可用（HTTP {status}），请确认插件已启用',
      'scoring.title': '记忆分 = 类别保留权重 × 保留度',
      'scoring.desc': '保留度由修改时间（越新越高）、被召回次数（越多越高）与用户对回答的反馈（赞升踩降）构成。类别权重按长期保留价值排序：价值观 35–40%、原则 30–35%、最佳实践 20%、经验 5–10%。保留度低于 {threshold} 且登记超过 {days} 天的记忆会被标记为过期（置顶除外）；对话开始注入前 {inject} 条，召回最多 {recall} 条。',
      'editor.new': '新建记忆',
      'editor.edit': '编辑记忆',
      'limit.hint': '置顶优先，其余按记忆分倒序 · 召回上限 top {n}',
    }
    const en = {
      'panel.label': 'Memory',
      'page.title': 'Memory',
      'page.subtitle': 'Long-lived memory: values, principles, best practices and lessons. Injected when a conversation starts; captured automatically or by hand.',
      'kind.value': 'Values',
      'kind.principle': 'Principles',
      'kind.best': 'Best practices',
      'kind.experience': 'Experience',
      'kind.question.value': 'What I want, who I care about',
      'kind.question.principle': 'How to judge this kind of situation',
      'kind.question.best': 'How to do it concretely',
      'kind.question.experience': 'What happened at the time',
      'kind.rule.value': 'What matters, commitments, key relationships',
      'kind.rule.principle': 'Few and stable: general, durable rules only',
      'kind.rule.best': 'With boundaries: environment, version, preconditions',
      'kind.rule.experience': 'Record the gap: situation, outcome, expectation',
      'tone.good': 'Good case',
      'tone.bad': 'Pitfall',
      'tab.all': 'All',
      'tab.expired': 'Expired',
      'action.new': 'New memory',
      'action.edit': 'Edit',
      'action.delete': 'Delete',
      'action.save': 'Save',
      'action.cancel': 'Cancel',
      'action.pin': 'Pin',
      'action.unpin': 'Unpin',
      'action.expire': 'Expire low-score',
      'action.restore': 'Restore',
      'action.restoreAll': 'Restore all',
      'action.refresh': 'Refresh',
      'action.close': 'Close',
      'action.retry': 'Retry',
      'search.placeholder': 'Search title, content, tags…',
      'field.kind': 'Kind',
      'field.title': 'Title',
      'field.title.placeholder': 'One-line summary',
      'field.title.required': 'Title is required',
      'field.content': 'Content',
      'field.content.placeholder': 'Body',
      'field.content.required': 'Content is required',
      'field.content.optional': 'Optional; extra context',
      'field.boundary': 'Boundary',
      'field.boundary.placeholder': 'e.g. Node 20+ / same filesystem / this repo only',
      'field.boundary.required': 'A best practice needs a boundary',
      'field.boundary.hint': 'Required: practices go stale when the environment changes',
      'field.situation': 'Situation',
      'field.situation.placeholder': 'What was the situation',
      'field.outcome': 'Outcome',
      'field.outcome.placeholder': 'What actually happened',
      'field.gap': 'Gap',
      'field.gap.placeholder': 'Expected vs. actual',
      'field.gap.required': 'Experience must record the gap',
      'field.gap.hint': 'Experience without a gap is not saved',
      'field.tags': 'Tags',
      'field.tags.placeholder': 'Comma separated',
      'field.tone': 'Tone',
      'stat.expirable': '{n} to expire',
      'stat.pinned': '{n} pinned',
      'stat.capture': 'Captured {turns} turns · {captured} saved',
      'stat.capture.failed': '{n} failed',
      'stat.capture.off': 'Auto capture is off',
      'score.label': 'Score',
      'score.detail': 'Score {score} = {kind} weight {weight} × retention {retention} (time {recency} / access {utility} / feedback {feedback})',
      'access.label': 'Recalled {n} times',
      'feedback.none': 'Thumbs up/down on the reply that produced this memory change its score (only auto-captured memories link to chat feedback)',
      'feedback.up': 'Up',
      'feedback.down': 'Down',
      'updated': 'Updated {t}',
      'source.auto': 'Auto',
      'source.manual': 'Manual',
      'source.agent': 'Agent',
      'pinned': 'Pinned',
      'expired.badge': 'Expired',
      'probation.badge': 'Probation',
      'probation.title': 'New auto-captured memories have a 3-day probation: they stay out of injection until recalled, upvoted, or confirmed manually; they expire if untouched by the deadline.',
      'empty': 'No memories yet',
      'empty.hint': 'Click "New memory", or ask the Agent to remember something worth keeping.',
      'empty.expired': 'No expired memories',
      'empty.filtered': 'No matching memories',
      'confirm.delete.title': 'Delete this memory?',
      'confirm.delete.body': 'This cannot be undone.',
      'confirm.expire.title': 'Expire low-score memories',
      'confirm.expire.body': 'Memories whose retention is below {threshold} and older than {days} days will be marked expired ({n} eligible; pinned ones are kept). They leave injection and recall; restore them under "Expired".',
      'expired.result': 'Marked {n} low-score memories as expired',
      'notice.saved': 'Saved',
      'notice.duplicate': 'A very similar memory already exists; not duplicated',
      'notice.deleted': 'Deleted',
      'notice.notFound': 'Memory no longer exists; list refreshed',
      'notice.restored': 'Restored',
      'notice.restoredAll': 'Restored {n}',
      'notice.pinned': 'Pinned',
      'notice.unpinned': 'Unpinned',
      'state.loading': 'Loading…',
      'state.updating': 'Updating…',
      'state.saving': 'Saving…',
      'error.load': 'Failed to load',
      'error.unavailable': 'Memory API unavailable (HTTP {status}); make sure the plugin is enabled',
      'scoring.title': 'Score = kind retention weight × retention',
      'scoring.desc': 'Retention combines modification time (newer is higher), recall count (more is higher) and chat feedback (up raises, down lowers). Kind weights follow long-term value: values 35–40%, principles 30–35%, best practices 20%, experience 5–10%. Memories with retention below {threshold} after {days} days expire (pinned excepted); the first {inject} are injected at conversation start and recall returns at most {recall}.',
      'editor.new': 'New memory',
      'editor.edit': 'Edit memory',
      'limit.hint': 'Pinned first, then by score · recall top {n}',
    }

    /* ---------- 小工具 ---------- */
    const T = (t, key, params) => {
      let value = t(key, params)
      if (params) for (const [name, replace] of Object.entries(params)) value = value.replaceAll(`{${name}}`, String(replace))
      return value
    }
    const pct = (value) => `${Math.round((Number(value) || 0) * 100)}%`

    const fmtTime = (ms) => {
      if (!ms) return ''
      try {
        return new Intl.DateTimeFormat(undefined, { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' }).format(new Date(ms))
      } catch {
        return new Date(ms).toLocaleString()
      }
    }
    const fullTime = (ms) => (ms ? new Date(ms).toLocaleString() : '')

    async function api(path, options) {
      const response = await fetch(`${API}${path}`, {
        headers: { 'content-type': 'application/json' },
        ...options,
      })
      // 插件重载窗口内路由可能缺失并回退到 HTML；不能把它当成空数据。
      const type = response.headers.get('content-type') ?? ''
      if (!type.includes('application/json')) {
        throw Object.assign(new Error('memory api unavailable'), { code: 'unavailable', status: response.status })
      }
      const data = await response.json().catch(() => null)
      if (!response.ok) {
        throw Object.assign(new Error(data?.error || `${response.status} ${response.statusText}`), { code: 'business', status: response.status })
      }
      return data
    }

    function Icon({ d, size = 14, stroke = 1.8, style, className }) {
      return h(
        'svg',
        {
          className,
          viewBox: '0 0 24 24',
          width: size,
          height: size,
          'aria-hidden': true,
          fill: 'none',
          stroke: 'currentColor',
          strokeWidth: stroke,
          strokeLinecap: 'round',
          strokeLinejoin: 'round',
          style: { display: 'block', flexShrink: 0, ...style },
        },
        ...(Array.isArray(d) ? d : [d]).map((path, index) => h('path', { key: index, d: path })),
      )
    }

    const ICONS = {
      pin: ['M12 17v5', 'M5 17h14l-1.5-3.5V7a2 2 0 0 0-2-2h-7a2 2 0 0 0-2 2v6.5L5 17Z'],
      edit: ['M4 20h4l10.5-10.5a2.1 2.1 0 0 0-3-3L5 17v3Z', 'M13.5 6.5l3 3'],
      trash: ['M4 7h16', 'M10 11v6', 'M14 11v6', 'M6 7l1 12a2 2 0 0 0 2 2h6a2 2 0 0 0 2-2l1-12', 'M9 7V5a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2'],
      plus: ['M12 5v14', 'M5 12h14'],
      refresh: ['M20 11a8 8 0 1 0-2.3 5.7', 'M20 5v6h-6'],
      restore: ['M3 12a9 9 0 1 0 3-6.7', 'M3 4v5h5'],
      search: ['M11 19a8 8 0 1 0 0-16 8 8 0 0 0 0 16Z', 'm21 21-4.3-4.3'],
      clock: ['M12 22a10 10 0 1 0 0-20 10 10 0 0 0 0 20Z', 'M12 6v6l4 2'],
      broom: ['M14 3l7 7', 'M11 6l7 7-8 8H4v-6l7-9Z', 'M4 15h6'],
      layers: ['M12 3 2 8l10 5 10-5-10-5Z', 'm2 12 10 5 10-5', 'm2 16 10 5 10-5'],
      up: ['M7 10v12', 'M15 5.88 14 10h5.83a2 2 0 0 1 1.92 2.56l-2.33 8A2 2 0 0 1 17.5 22H4a2 2 0 0 1-2-2v-8a2 2 0 0 1 2-2h2.76a2 2 0 0 0 1.79-1.11L12 2a3.13 3.13 0 0 1 3 3.88Z'],
      down: ['M17 14V2', 'M9 18.12 10 14H4.17a2 2 0 0 1-1.92-2.56l2.33-8A2 2 0 0 1 6.5 2H20a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2h-2.76a2 2 0 0 0-1.79 1.11L12 22a3.13 3.13 0 0 1-3-3.88Z'],
    }

    /* ---------- 样式（仅主题 token） ---------- */
    const CSS = `
      .mem-root { min-height: 100%; height: 100%; box-sizing: border-box; overflow-y: auto; background: var(--dsw-alias-bg-base); color: var(--dsw-alias-label-primary); font-size: 13px; line-height: 1.5; }
      .mem-page { max-width: 1040px; margin: 0 auto; padding: 20px 24px 48px; }
      .mem-header { display: flex; align-items: flex-start; justify-content: space-between; gap: 16px; margin-bottom: 14px; }
      .mem-title { margin: 0; font-size: 18px; font-weight: 650; letter-spacing: .2px; }
      .mem-subtitle { margin: 4px 0 0; color: var(--dsw-alias-label-secondary); font-size: 12.5px; max-width: 640px; }
      .mem-actions { display: flex; gap: 8px; flex-shrink: 0; flex-wrap: wrap; justify-content: flex-end; }
      .mem-btn { display: inline-flex; align-items: center; gap: 6px; height: 30px; padding: 0 11px; border-radius: 8px; border: 1px solid var(--dsw-alias-border-l2);
        background: var(--dsw-alias-bg-layer-1); color: var(--dsw-alias-label-primary); font-size: 12.5px; cursor: pointer; white-space: nowrap; transition: background .15s, border-color .15s; }
      .mem-btn:hover { background: var(--dsw-alias-interactive-bg-hover); }
      .mem-btn:disabled { opacity: .55; cursor: default; }
      .mem-btn-primary { background: var(--dsw-alias-brand-primary); border-color: var(--dsw-alias-brand-primary); color: var(--dsw-alias-label-primary-inverted, #fff); }
      .mem-btn-primary:hover { background: var(--dsw-alias-button-primary-hover, var(--dsw-alias-brand-primary)); }
      .mem-btn-danger { color: var(--dsw-alias-state-error-primary); }
      .mem-btn-ghost { border-color: transparent; background: transparent; }
      .mem-btn-ghost:hover { background: var(--dsw-alias-interactive-bg-hover); }
      .mem-btn-icon { width: 30px; padding: 0; justify-content: center; }
      .mem-pin { color: var(--dsw-alias-label-secondary); }
      .mem-pin:hover { color: var(--dsw-alias-label-primary); }
      .mem-pin-icon { transform-origin: 50% 50%; transition: transform .32s cubic-bezier(.34, 1.56, .64, 1); }
      .mem-pin-icon path:last-child { fill: currentColor; fill-opacity: 0; transition: fill-opacity .2s ease; }
      .mem-pin:hover .mem-pin-icon { transform: rotate(18deg); }
      .mem-pin[aria-pressed="true"] { color: var(--dsw-alias-brand-primary); }
      .mem-pin[aria-pressed="true"] .mem-pin-icon { transform: rotate(35deg); }
      .mem-pin[aria-pressed="true"] .mem-pin-icon path:last-child { fill-opacity: .22; }
      .mem-pin-mark { transform: rotate(35deg); }
      .mem-btn:focus-visible, .mem-chip:focus-visible, .mem-kind-opt:focus-visible, .mem-details summary:focus-visible, .mem-search input:focus-visible { outline: 2px solid var(--dsw-alias-brand-primary); outline-offset: 1px; }
      .mem-spin { animation: mem-spin 1s linear infinite; }
      @keyframes mem-spin { to { transform: rotate(360deg); } }
      @media (prefers-reduced-motion: reduce) { .mem-spin { animation: none; } .mem-pin-icon, .mem-pin-icon path:last-child { transition: none; } }
      .mem-toolbar { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; margin-bottom: 12px; }
      .mem-search { display: flex; align-items: center; gap: 8px; flex: 1 1 260px; min-width: 220px; height: 32px; padding: 0 10px; border-radius: 8px;
        border: 1px solid var(--dsw-alias-border-l2); background: var(--dsw-alias-bg-layer-1); color: var(--dsw-alias-label-tertiary); }
      .mem-search:focus-within { border-color: var(--dsw-alias-brand-primary); }
      .mem-search input { flex: 1; border: 0; outline: 0; background: transparent; color: var(--dsw-alias-label-primary); font-size: 13px; }
      .mem-search input[type="search"] { appearance: none; -webkit-appearance: none; }
      .mem-search input[type="search"]::-webkit-search-cancel-button { display: none; }
      .mem-chips { display: flex; gap: 6px; flex-wrap: wrap; }
      .mem-chip { display: inline-flex; align-items: center; gap: 6px; height: 28px; padding: 0 10px; border-radius: 999px; border: 1px solid var(--dsw-alias-border-l2);
        background: var(--dsw-alias-bg-layer-1); color: var(--dsw-alias-label-secondary); font-size: 12px; cursor: pointer; }
      .mem-chip:hover { background: var(--dsw-alias-interactive-bg-hover); }
      .mem-chip[aria-pressed="true"] { border-color: var(--dsw-alias-brand-primary); color: var(--dsw-alias-label-primary); background: var(--dsw-alias-bg-layer-2); }
      .mem-dot { width: 8px; height: 8px; border-radius: 50%; }
      .mem-count { color: var(--dsw-alias-label-tertiary); font-variant-numeric: tabular-nums; }
      .mem-meta-row { display: flex; align-items: center; justify-content: space-between; gap: 12px; flex-wrap: wrap; margin: 0 0 10px; color: var(--dsw-alias-label-tertiary); font-size: 12px; }
      .mem-notice { margin: 0 0 10px; padding: 8px 12px; border-radius: 8px; border: 1px solid var(--dsw-alias-border-l1); background: var(--dsw-alias-bg-layer-1); color: var(--dsw-alias-label-secondary); font-size: 12.5px; display: flex; justify-content: space-between; gap: 12px; align-items: center; }
      .mem-notice[data-tone="error"] { color: var(--dsw-alias-state-error-primary); }
      .mem-details { margin: 0 0 12px; border: 1px solid var(--dsw-alias-border-l1); border-radius: 10px; background: var(--dsw-alias-bg-layer-1); }
      .mem-details summary { padding: 9px 12px; cursor: pointer; color: var(--dsw-alias-label-secondary); font-size: 12.5px; list-style: none; display: flex; align-items: center; gap: 8px; }
      .mem-details summary::-webkit-details-marker { display: none; }
      .mem-details[open] summary { border-bottom: 1px solid var(--dsw-alias-border-l1); }
      .mem-details-body { padding: 10px 12px; display: grid; gap: 10px; }
      .mem-weights { display: grid; grid-template-columns: repeat(auto-fit, minmax(200px, 1fr)); gap: 8px; }
      .mem-weight { padding: 8px 10px; border-radius: 8px; background: var(--dsw-alias-bg-layer-2); }
      .mem-weight-head { display: flex; justify-content: space-between; gap: 8px; font-size: 12px; }
      .mem-weight-bar { height: 4px; margin-top: 6px; border-radius: 2px; background: var(--dsw-alias-border-l1); overflow: hidden; }
      .mem-weight-bar i { display: block; height: 100%; border-radius: 2px; }
      .mem-weight small { display: block; margin-top: 5px; color: var(--dsw-alias-label-tertiary); font-size: 11.5px; }
      .mem-capture-row { display: flex; gap: 12px; flex-wrap: wrap; color: var(--dsw-alias-label-tertiary); font-size: 11.5px; }
      .mem-list { display: grid; gap: 10px; }
      .mem-card { position: relative; border: 1px solid var(--dsw-alias-border-l1); border-radius: 12px; background: var(--dsw-alias-bg-layer-1); padding: 12px 14px 12px 18px; transition: border-color .15s; content-visibility: auto; contain-intrinsic-size: auto 120px; }
      .mem-card:hover { border-color: var(--dsw-alias-border-l2); }
      .mem-card::before { content: ""; position: absolute; left: 0; top: 12px; bottom: 12px; width: 4px; border-radius: 0 3px 3px 0; background: var(--mem-c); }
      .mem-card[data-expired="true"]::before { background: var(--dsw-alias-state-idle-primary); }
      .mem-card-head { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
      .mem-badge { display: inline-flex; align-items: center; height: 20px; padding: 0 7px; border-radius: 6px; font-size: 11px; font-weight: 600; letter-spacing: .2px;
        background: color-mix(in srgb, var(--mem-c) 14%, transparent); color: color-mix(in srgb, var(--mem-c) 55%, var(--dsw-alias-label-primary)); border: 1px solid color-mix(in srgb, var(--mem-c) 35%, transparent); }
      .mem-badge-tone { background: transparent; border: 1px solid var(--mem-c); color: color-mix(in srgb, var(--mem-c) 55%, var(--dsw-alias-label-primary)); }
      @supports not (color: color-mix(in srgb, red 10%, transparent)) {
        .mem-badge, .mem-badge-tone { background: var(--dsw-alias-bg-layer-2); color: var(--dsw-alias-label-primary); border-color: var(--mem-c); }
      }
      .mem-badge-tone[data-tone="bad"] { --mem-c: ${BAD_COLOR}; }
      .mem-badge-muted { background: var(--dsw-alias-bg-layer-2); color: var(--dsw-alias-label-tertiary); border-color: transparent; }
      .mem-card-title { margin: 0; font-size: 14px; font-weight: 600; flex: 1 1 200px; min-width: 0; overflow-wrap: anywhere; }
      .mem-score { display: inline-flex; align-items: center; gap: 6px; padding: 2px 8px; border-radius: 999px; background: var(--dsw-alias-bg-layer-2); color: var(--dsw-alias-label-secondary); font-size: 11.5px; font-variant-numeric: tabular-nums; }
      .mem-score-bar { width: 48px; height: 4px; border-radius: 2px; background: var(--dsw-alias-border-l1); overflow: hidden; }
      .mem-score-bar i { display: block; height: 100%; background: var(--mem-c); border-radius: 2px; }
      .mem-body { margin-top: 8px; display: grid; gap: 6px; }
      .mem-text { margin: 0; white-space: pre-wrap; overflow-wrap: anywhere; color: var(--dsw-alias-label-primary); }
      .mem-line { display: grid; grid-template-columns: max-content 1fr; gap: 8px; }
      .mem-line b { font-weight: 600; color: var(--dsw-alias-label-tertiary); font-size: 12px; white-space: nowrap; }
      .mem-line span { overflow-wrap: anywhere; }
      .mem-line[data-key="boundary"] span { color: var(--dsw-alias-label-secondary); }
      .mem-tags { display: flex; gap: 6px; flex-wrap: wrap; }
      .mem-tag { max-width: 240px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; padding: 1px 7px; border-radius: 6px; background: var(--dsw-alias-bg-layer-2); color: var(--dsw-alias-label-secondary); font-size: 11.5px; }
      .mem-foot { display: flex; align-items: center; gap: 12px; flex-wrap: wrap; margin-top: 10px; padding-top: 8px; border-top: 1px dashed var(--dsw-alias-border-l1); color: var(--dsw-alias-label-tertiary); font-size: 11.5px; }
      .mem-foot-item { display: inline-flex; align-items: center; gap: 4px; }
      .mem-foot-item[data-up="true"] { color: var(--dsw-alias-state-success-primary); }
      .mem-foot-item[data-down="true"] { color: var(--dsw-alias-state-error-primary); }
      .mem-foot-actions { margin-left: auto; display: flex; gap: 2px; }
      .mem-empty { padding: 40px 16px; text-align: center; color: var(--dsw-alias-label-tertiary); border: 1px dashed var(--dsw-alias-border-l2); border-radius: 12px; background: var(--dsw-alias-bg-layer-1); display: grid; gap: 8px; justify-items: center; }
      .mem-empty b { display: block; color: var(--dsw-alias-label-secondary); font-size: 13.5px; font-weight: 600; }
      .mem-empty p { margin: 0; max-width: 520px; overflow-wrap: anywhere; }
      .mem-overlay { position: fixed; inset: 0; z-index: 50; display: flex; align-items: center; justify-content: center; padding: 24px; background: rgba(0, 0, 0, .45); }
      .mem-modal { width: min(640px, 100%); max-height: calc(100vh - 48px); overflow: auto; border-radius: 14px; border: 1px solid var(--dsw-alias-border-l2); background: var(--dsw-alias-bg-overlay, var(--dsw-alias-bg-layer-1)); box-shadow: 0 20px 60px rgba(0, 0, 0, .25); padding: 18px 20px 20px; outline: 0; }
      .mem-modal h3 { margin: 0 0 2px; font-size: 15px; font-weight: 650; }
      .mem-modal-hint { margin: 0 0 14px; color: var(--dsw-alias-label-tertiary); font-size: 12px; }
      .mem-modal > p { color: var(--dsw-alias-label-secondary); margin: 8px 0 16px; }
      .mem-form { display: grid; gap: 12px; }
      .mem-kind-grid { display: grid; grid-template-columns: repeat(4, 1fr); gap: 6px; }
      .mem-kind-opt { text-align: left; padding: 8px 10px; border-radius: 10px; border: 1px solid var(--dsw-alias-border-l2); background: var(--dsw-alias-bg-layer-1); cursor: pointer; color: var(--dsw-alias-label-secondary); }
      .mem-kind-opt b { display: block; font-size: 12.5px; color: var(--dsw-alias-label-primary); }
      .mem-kind-opt small { display: block; margin-top: 2px; font-size: 11px; }
      .mem-kind-opt[aria-checked="true"] { border-color: var(--mem-c); box-shadow: inset 0 0 0 1px var(--mem-c); }
      .mem-field { display: grid; gap: 4px; }
      .mem-field label { font-size: 12px; color: var(--dsw-alias-label-secondary); display: flex; justify-content: space-between; gap: 8px; }
      .mem-field label i { font-style: normal; color: var(--dsw-alias-label-tertiary); }
      .mem-field input, .mem-field textarea, .mem-field select { width: 100%; box-sizing: border-box; border: 1px solid var(--dsw-alias-border-l2); border-radius: 8px; background: var(--dsw-alias-bg-base); color: var(--dsw-alias-label-primary); font: inherit; padding: 7px 10px; outline: 0; }
      .mem-field input:focus, .mem-field textarea:focus, .mem-field select:focus { border-color: var(--dsw-alias-brand-primary); }
      .mem-field [aria-invalid="true"] { border-color: var(--dsw-alias-state-error-primary); }
      .mem-field textarea { min-height: 72px; resize: vertical; }
      .mem-field small { color: var(--dsw-alias-label-tertiary); font-size: 11.5px; }
      .mem-field[data-required="true"] label span::after { content: " *"; color: var(--dsw-alias-state-error-primary); }
      .mem-form-row { display: grid; grid-template-columns: 1fr 1fr; gap: 12px; }
      .mem-form-actions { display: flex; justify-content: flex-end; gap: 8px; margin-top: 4px; }
      .mem-form-error, .mem-field small.mem-form-error { margin: 0; color: var(--dsw-alias-state-error-primary); font-size: 12px; }
      @media (max-width: 720px) { .mem-kind-grid { grid-template-columns: repeat(2, 1fr); } .mem-form-row { grid-template-columns: 1fr; } .mem-page { padding: 16px 14px 40px; } .mem-overlay { padding: 12px; } }
    `

    /* ---------- 侧边栏图标 ---------- */
    function PanelIcon({ size, active }) {
      const edge = Number(size) || 20
      return h(
        'svg',
        {
          viewBox: '0 0 36 36',
          width: edge,
          height: edge,
          'aria-hidden': true,
          fill: 'none',
          stroke: 'currentColor',
          strokeWidth: active ? 2.4 : 2,
          strokeLinecap: 'round',
          strokeLinejoin: 'round',
          style: { display: 'block' },
        },
        h('path', {
          d: 'M18 6.5c-5.2 0-9.2 3.9-9.2 8.7 0 2.9 1.5 5.2 3.6 6.8.8.6 1.3 1.4 1.4 2.3l.1.7h8.2l.1-.7c.1-.9.6-1.7 1.4-2.3 2.1-1.6 3.6-3.9 3.6-6.8 0-4.8-4-8.7-9.2-8.7Z',
          fill: active ? 'var(--dsw-alias-brand-primary)' : 'none',
          'fill-opacity': active ? 0.18 : 0,
        }),
        h('path', { d: 'M15.5 19.5 18 16.8l2.5 2.7' }),
        h('path', { d: 'M14.3 28h7.4' }),
        h('path', { d: 'M15.5 30.5h5' }),
      )
    }

    /* ---------- 对话框：焦点陷阱、Escape、焦点归还 ---------- */
    const FOCUSABLE = 'button,[href],input,select,textarea,[tabindex]:not([tabindex="-1"])'

    function useDialog(onClose) {
      const ref = useRef(null)
      const closeRef = useRef(onClose)
      closeRef.current = onClose
      useEffect(() => {
        const root = ref.current
        if (!root) return undefined
        const previous = document.activeElement
        root.focus()
        const onKey = (event) => {
          if (event.key === 'Escape') {
            event.stopPropagation()
            closeRef.current()
            return
          }
          if (event.key !== 'Tab') return
          const focusable = [...root.querySelectorAll(FOCUSABLE)].filter((el) => !el.disabled && el.offsetParent !== null)
          if (focusable.length === 0) return
          const first = focusable[0]
          const last = focusable[focusable.length - 1]
          if (event.shiftKey && document.activeElement === first) {
            event.preventDefault()
            last.focus()
          } else if (!event.shiftKey && document.activeElement === last) {
            event.preventDefault()
            first.focus()
          }
        }
        root.addEventListener('keydown', onKey)
        return () => {
          root.removeEventListener('keydown', onKey)
          if (previous && typeof previous.focus === 'function') previous.focus()
        }
      }, [])
      return ref
    }

    function Modal({ title, onClose, initialFocusRef, role = 'dialog', children, t }) {
      const ref = useDialog(onClose)
      const titleId = useId()
      useEffect(() => {
        const timer = setTimeout(() => {
          const target = initialFocusRef?.current ?? ref.current?.querySelector(FOCUSABLE)
          target?.focus?.()
        }, 0)
        return () => clearTimeout(timer)
      }, [])
      return h(
        'div',
        {
          className: 'mem-overlay',
          onMouseDown: (event) => {
            if (event.target === event.currentTarget) onClose()
          },
        },
        h('div', { className: 'mem-modal', role, 'aria-modal': true, 'aria-labelledby': titleId, tabIndex: -1, ref }, [
          h('h3', { id: titleId }, title),
          children,
        ]),
      )
    }

    /* ---------- 编辑器 ---------- */
    const EMPTY_DRAFT = () => ({
      id: null,
      kind: 'principle',
      tone: 'good',
      title: '',
      content: '',
      boundary: '',
      situation: '',
      outcome: '',
      gap: '',
      tags: '',
    })

    function draftFrom(item) {
      return {
        id: item.id,
        kind: item.kind,
        tone: item.tone || 'good',
        title: item.title || '',
        content: item.content || '',
        boundary: item.boundary || '',
        situation: item.situation || '',
        outcome: item.outcome || '',
        gap: item.gap || '',
        tags: (item.tags || []).join(', '),
      }
    }

    /** 前端必填校验：经验必须有落差，最佳实践必须有边界。返回首个缺失字段名或 null。 */
    function missingField(draft) {
      if (!draft.title.trim()) return 'title'
      if (draft.kind === 'experience') {
        if (!draft.gap.trim()) return 'gap'
      } else {
        if (!draft.content.trim()) return 'content'
        if (draft.kind === 'best' && !draft.boundary.trim()) return 'boundary'
      }
      return null
    }

    function Field({ label, hint, required, invalid, error, children, t }) {
      const id = useId()
      const errorId = error ? `${id}-error` : undefined
      const control = React.isValidElement(children)
        ? React.cloneElement(children, {
            id,
            'aria-required': required ? 'true' : undefined,
            'aria-invalid': invalid ? 'true' : undefined,
            'aria-describedby': errorId,
          })
        : children
      return h('div', { className: 'mem-field', 'data-required': required ? 'true' : undefined }, [
        h('label', { key: 'l', htmlFor: id }, [h('span', {}, label), hint ? h('i', {}, hint) : null]),
        control,
        error ? h('small', { key: 'e', id: errorId, className: 'mem-form-error', role: 'alert' }, error) : null,
      ])
    }

    function Editor({ initial, t, saving, error, onSave, onClose }) {
      const [draft, setDraft] = useState(initial)
      const [invalid, setInvalid] = useState(null)
      const titleRef = useRef(null)
      const formRef = useRef(null)
      // 校验失败时把焦点移到出错的字段。
      useEffect(() => {
        if (!invalid) return
        const control = formRef.current?.querySelector('[aria-invalid="true"]')
        control?.focus?.()
      }, [invalid])
      const set = (patch) => {
        setDraft((current) => ({ ...current, ...patch }))
        setInvalid(null)
      }
      const isExp = draft.kind === 'experience'
      const submit = (event) => {
        event.preventDefault()
        const missing = missingField(draft)
        if (missing) {
          setInvalid(missing)
          return
        }
        onSave(draft)
      }
      const inputProps = (key, extra = {}) => ({
        value: draft[key],
        onChange: (e) => set({ [key]: e.target.value }),
        ...extra,
      })
      const fieldError = (key) => (invalid === key ? t(`field.${key}.required`) : null)
      return h(Modal, { title: initial.id ? t('editor.edit') : t('editor.new'), onClose, initialFocusRef: titleRef, t }, [
        h('p', { className: 'mem-modal-hint' }, t(`kind.rule.${draft.kind}`)),
        h('form', { key: 'f', className: 'mem-form', onSubmit: submit, noValidate: true, ref: formRef }, [
          h('div', { key: 'kind', className: 'mem-kind-grid', role: 'radiogroup', 'aria-label': t('field.kind') },
            KINDS.map((key) =>
              h('button', {
                key,
                type: 'button',
                className: 'mem-kind-opt',
                'aria-checked': draft.kind === key ? 'true' : 'false',
                style: { '--mem-c': KIND_COLOR[key] },
                role: 'radio',
                onClick: () => set({ kind: key }),
              }, [
                h('b', { key: 'b' }, t(`kind.${key}`)),
                h('small', { key: 's' }, t(`kind.question.${key}`)),
              ]),
            ),
          ),
          isExp
            ? h('div', { key: 'tone', className: 'mem-form-row' },
              h(Field, { key: 'f', label: t('field.tone'), t }, [
                h('select', inputProps('tone'), [
                  h('option', { value: 'good', key: 'g' }, t('tone.good')),
                  h('option', { value: 'bad', key: 'b' }, t('tone.bad')),
                ]),
              ]),
            )
            : null,
          h(Field, { key: 'title', label: t('field.title'), required: true, invalid: invalid === 'title', error: fieldError('title'), t },
            h('input', { ...inputProps('title', { ref: titleRef, placeholder: t('field.title.placeholder') }) }),
          ),
          isExp
            ? h('div', { key: 'exp', className: 'mem-form' }, [
                h('div', { key: 'so', className: 'mem-form-row' }, [
                  h(Field, { key: 's', label: t('field.situation'), t }, h('textarea', inputProps('situation', { placeholder: t('field.situation.placeholder') }))),
                  h(Field, { key: 'o', label: t('field.outcome'), t }, h('textarea', inputProps('outcome', { placeholder: t('field.outcome.placeholder') }))),
                ]),
                h(Field, { key: 'g', label: t('field.gap'), hint: t('field.gap.hint'), required: true, invalid: invalid === 'gap', error: fieldError('gap'), t },
                  h('textarea', inputProps('gap', { placeholder: t('field.gap.placeholder') })),
                ),
                h(Field, { key: 'c', label: t('field.content'), hint: t('field.content.optional'), t },
                  h('textarea', inputProps('content', { placeholder: t('field.content.placeholder'), style: { minHeight: 56 } })),
                ),
              ])
            : h(Field, { key: 'content', label: t('field.content'), required: true, invalid: invalid === 'content', error: fieldError('content'), t },
              h('textarea', inputProps('content', { placeholder: t('field.content.placeholder') })),
            ),
          draft.kind === 'best'
            ? h(Field, { key: 'boundary', label: t('field.boundary'), hint: t('field.boundary.hint'), required: true, invalid: invalid === 'boundary', error: fieldError('boundary'), t },
              h('input', inputProps('boundary', { placeholder: t('field.boundary.placeholder') })),
            )
            : null,
          h(Field, { key: 'tags', label: t('field.tags'), t }, h('input', inputProps('tags', { placeholder: t('field.tags.placeholder') }))),
          error ? h('p', { key: 'err', className: 'mem-form-error', role: 'alert' }, error) : null,
          h('div', { key: 'actions', className: 'mem-form-actions' }, [
            h('button', { key: 'c', type: 'button', className: 'mem-btn', onClick: onClose, disabled: saving }, t('action.cancel')),
            h('button', { key: 's', type: 'submit', className: 'mem-btn mem-btn-primary', disabled: saving }, saving ? t('state.saving') : t('action.save')),
          ]),
        ]),
      ])
    }

    /* ---------- 记忆卡片 ---------- */
    function MemoryCard({ item, view, t, onEdit, onTogglePin, onDelete, onRestore }) {
      const isExp = item.kind === 'experience'
      const color = KIND_COLOR[item.kind] ?? 'var(--dsw-alias-label-secondary)'
      const score = Number(item.score) || 0
      const parts = item.scoreParts ?? {}
      const retention = Number(parts.retention) || 0
      const up = item.feedbackUp > 0
      const down = item.feedbackDown > 0
      const expired = view === 'expired'
      const scoreTitle = T(t, 'score.detail', {
        score: score.toFixed(3),
        kind: t(`kind.${item.kind}`),
        weight: pct(parts.kindWeight),
        retention: pct(retention),
        recency: pct(parts.recency),
        utility: pct(parts.utility),
        feedback: pct(parts.feedback),
      })
      return h('div', { className: 'mem-card', 'data-expired': expired ? 'true' : 'false', style: { '--mem-c': color } }, [
        h('div', { key: 'head', className: 'mem-card-head' }, [
          h('span', { key: 'k', className: 'mem-badge' }, t(`kind.${item.kind}`)),
          isExp ? h('span', { key: 'tone', className: 'mem-badge mem-badge-tone', 'data-tone': item.tone || 'good' }, t(`tone.${item.tone || 'good'}`)) : null,
          item.pinned ? h('span', { key: 'pin', className: 'mem-badge mem-badge-muted' }, [h(Icon, { d: ICONS.pin, size: 11, stroke: 2.2, className: 'mem-pin-mark' }), t('pinned')]) : null,
          expired ? h('span', { key: 'exp', className: 'mem-badge mem-badge-muted' }, t('expired.badge')) : null,
          !expired && item.pendingUntil && item.pendingUntil > Date.now()
            ? h('span', { key: 'prob', className: 'mem-badge mem-badge-muted', title: t('probation.title') }, t('probation.badge'))
            : null,
          h('h4', { key: 'title', className: 'mem-card-title' }, item.title),
          h('span', { key: 'score', className: 'mem-score', title: scoreTitle }, [
            h('span', { key: 'l' }, t('score.label')),
            // 条形展示"保留度"（0–100%），数字展示最终"记忆分"，避免低权重类别永远是空条。
            h('span', { key: 'bar', className: 'mem-score-bar', 'aria-hidden': true }, h('i', { style: { width: pct(retention) } })),
            h('span', { key: 'v' }, score.toFixed(3)),
          ]),
        ]),
        h('div', { key: 'body', className: 'mem-body' }, [
          isExp
            ? [
                item.situation ? h('div', { key: 's', className: 'mem-line', 'data-key': 'situation' }, [h('b', {}, t('field.situation')), h('span', {}, item.situation)]) : null,
                item.outcome ? h('div', { key: 'o', className: 'mem-line', 'data-key': 'outcome' }, [h('b', {}, t('field.outcome')), h('span', {}, item.outcome)]) : null,
                item.gap ? h('div', { key: 'g', className: 'mem-line', 'data-key': 'gap' }, [h('b', {}, t('field.gap')), h('span', {}, item.gap)]) : null,
                item.content ? h('p', { key: 'c', className: 'mem-text' }, item.content) : null,
              ].filter(Boolean)
            : [
                item.content ? h('p', { key: 'c', className: 'mem-text' }, item.content) : null,
                item.boundary ? h('div', { key: 'b', className: 'mem-line', 'data-key': 'boundary' }, [h('b', {}, t('field.boundary')), h('span', {}, item.boundary)]) : null,
              ].filter(Boolean),
          item.tags?.length ? h('div', { key: 'tags', className: 'mem-tags' }, item.tags.map((tag) => h('span', { key: tag, className: 'mem-tag', title: tag }, tag))) : null,
        ]),
        h('div', { key: 'foot', className: 'mem-foot' }, [
          h('span', { key: 'a', className: 'mem-foot-item', title: T(t, 'access.label', { n: item.accessCount }) },
            h(Icon, { d: ICONS.clock, size: 12, stroke: 2 }), T(t, 'access.label', { n: item.accessCount })),
          h('span', {
            key: 'fb',
            className: 'mem-foot-item',
            'data-up': up ? 'true' : undefined,
            'data-down': down ? 'true' : undefined,
            title: t('feedback.none'),
            'aria-label': `${t('feedback.up')} ${item.feedbackUp} · ${t('feedback.down')} ${item.feedbackDown}`,
          }, [
            h(Icon, { key: 'u', d: ICONS.up, size: 12, stroke: 2 }), item.feedbackUp,
            h(Icon, { key: 'd', d: ICONS.down, size: 12, stroke: 2, style: { marginLeft: 4 } }), item.feedbackDown,
          ]),
          h('span', { key: 'u', className: 'mem-foot-item', title: fullTime(item.updatedAt) }, T(t, 'updated', { t: fmtTime(item.updatedAt) })),
          h('span', { key: 's', className: 'mem-foot-item' }, t(`source.${item.source || 'manual'}`)),
          expired && item.expiredAt ? h('span', { key: 'e', className: 'mem-foot-item', title: fullTime(item.expiredAt) }, `${t('tab.expired')} · ${fmtTime(item.expiredAt)}`) : null,
          h('div', { key: 'acts', className: 'mem-foot-actions' }, [
            expired
              ? h('button', { key: 'r', type: 'button', className: 'mem-btn mem-btn-ghost', onClick: () => onRestore(item) },
                  h(Icon, { d: ICONS.restore }), t('action.restore'))
              : [
                  h('button', {
                    key: 'p', type: 'button', className: 'mem-btn mem-btn-icon mem-btn-ghost mem-pin', onClick: () => onTogglePin(item),
                    title: item.pinned ? t('action.unpin') : t('action.pin'), 'aria-label': item.pinned ? t('action.unpin') : t('action.pin'), 'aria-pressed': item.pinned ? 'true' : 'false',
                  }, h(Icon, { d: ICONS.pin, stroke: item.pinned ? 2.4 : 1.8, className: 'mem-pin-icon' })),
                  h('button', { key: 'e', type: 'button', className: 'mem-btn mem-btn-icon mem-btn-ghost', onClick: () => onEdit(item), title: t('action.edit'), 'aria-label': t('action.edit') }, h(Icon, { d: ICONS.edit })),
                ],
            h('button', { key: 'd', type: 'button', className: 'mem-btn mem-btn-icon mem-btn-ghost mem-btn-danger', onClick: () => onDelete(item), title: t('action.delete'), 'aria-label': t('action.delete') }, h(Icon, { d: ICONS.trash })),
          ]),
        ]),
      ])
    }

    /* ---------- 主面板 ---------- */
    function MemoryPanel({ t: translate, localeService }) {
      // 翻译函数来自 ctx.locale.bind(NS)；若宿主未做 {x} 插值则在此补齐。
      const t = useCallback((key, params) => T(translate, key, params), [translate])
      // 订阅语言切换，让已挂载的面板随 locale 变化重渲染。
      let localeRevision = 0
      if (typeof React.useSyncExternalStore === 'function' && localeService?.subscribe && localeService?.getSnapshot) {
        const subscribeRef = useRef(null)
        if (subscribeRef.current === null) {
          subscribeRef.current = {
            subscribe: (cb) => localeService.subscribe(cb),
            getSnapshot: () => localeService.getSnapshot(),
          }
        }
        localeRevision = React.useSyncExternalStore(subscribeRef.current.subscribe, subscribeRef.current.getSnapshot, subscribeRef.current.getSnapshot).revision
      }
      void localeRevision

      const [view, setView] = useState('active')
      const [kind, setKind] = useState(null)
      const [q, setQ] = useState('')
      const [debouncedQ, setDebouncedQ] = useState('')
      const [items, setItems] = useState([])
      const [stats, setStats] = useState(null)
      const [params, setParams] = useState(null)
      const [kinds, setKinds] = useState([])
      const [capture, setCapture] = useState(null)
      const [loading, setLoading] = useState(true)
      const [updating, setUpdating] = useState(false)
      const [error, setError] = useState(null)
      const [notice, setNotice] = useState(null)
      const [editor, setEditor] = useState(null)
      const [saving, setSaving] = useState(false)
      const [editorError, setEditorError] = useState(null)
      const [confirmExpire, setConfirmExpire] = useState(false)
      const [confirmDelete, setConfirmDelete] = useState(null)
      const requestSeq = useRef(0)

      useEffect(() => {
        const timer = setTimeout(() => setDebouncedQ(q), 280)
        return () => clearTimeout(timer)
      }, [q])

      // 成功类提示自动消失；错误类提示保留到用户关闭。
      useEffect(() => {
        if (!notice || notice.tone === 'error') return undefined
        const timer = setTimeout(() => setNotice(null), 3500)
        return () => clearTimeout(timer)
      }, [notice])

      const load = useCallback(async () => {
        const seq = ++requestSeq.current
        try {
          const query = new URLSearchParams()
          if (view === 'expired') query.set('view', 'expired')
          if (kind) query.set('kind', kind)
          if (debouncedQ.trim()) query.set('q', debouncedQ.trim())
          const [list, state] = await Promise.all([api(`/memories?${query}`), api('/state')])
          if (seq !== requestSeq.current) return
          setItems(list.items ?? [])
          // /state 是统计（含 expirable）的权威来源；/memories 附带的 stats 不含 expirable。
          setStats(state.stats ?? list.stats ?? null)
          setParams(state.params ?? null)
          setKinds(state.kinds ?? [])
          setCapture(state.capture ?? null)
          setError(null)
        } catch (err) {
          if (seq !== requestSeq.current) return
          setError(
            err?.code === 'unavailable'
              ? T(t, 'error.unavailable', { status: err.status })
              : err instanceof Error
                ? err.message
                : String(err),
          )
        } finally {
          if (seq === requestSeq.current) {
            setLoading(false)
            setUpdating(false)
          }
        }
      }, [view, kind, debouncedQ, t])

      useEffect(() => {
        setUpdating(true)
        void load()
      }, [load])

      const run = async (operation, successNotice) => {
        setSaving(true)
        setEditorError(null)
        try {
          const result = await operation()
          if (successNotice) setNotice(typeof successNotice === 'function' ? successNotice(result) : successNotice)
          await load()
          return result
        } catch (err) {
          const notFound = err?.status === 404
          const message = notFound && !editor ? t('notice.notFound') : err instanceof Error ? err.message : String(err)
          if (editor) setEditorError(message)
          else setNotice({ text: message, tone: 'error' })
          // 失败也刷新列表：条目可能已被其它端删除。
          await load().catch(() => {})
          return undefined
        } finally {
          setSaving(false)
        }
      }

      const save = async (draft) => {
        const isExp = draft.kind === 'experience'
        // 只提交当前类别有意义的字段，避免隐藏字段被保留或参与去重。
        const payload = {
          id: draft.id || undefined,
          kind: draft.kind,
          tone: isExp ? draft.tone : undefined,
          title: draft.title.trim(),
          content: draft.content.trim(),
          // 适用边界只对"最佳实践"展示与提交，其它类别置空。
          boundary: draft.kind === 'best' ? draft.boundary.trim() : '',
          situation: isExp ? draft.situation.trim() : '',
          outcome: isExp ? draft.outcome.trim() : '',
          gap: isExp ? draft.gap.trim() : '',
          tags: draft.tags.split(/[,，]/).map((s) => s.trim()).filter(Boolean),
        }
        const result = await run(() => api('/memories', { method: 'POST', body: JSON.stringify(payload) }))
        if (!result) return
        if (result.duplicate) {
          // 重复时不关闭编辑器、不丢输入，并指出与哪条记忆冲突。
          setEditorError(`${t('notice.duplicate')}：${result.item?.title ?? ''}`)
          return
        }
        setNotice({ text: t('notice.saved'), tone: 'info' })
        setEditor(null)
      }

      const onDelete = async (item) => {
        setConfirmDelete(null)
        const result = await run(() => api('/memories/delete', { method: 'POST', body: JSON.stringify({ id: item.id }) }))
        if (!result) return
        setNotice(result.ok === false ? { text: t('notice.notFound'), tone: 'error' } : { text: t('notice.deleted'), tone: 'info' })
      }

      const onTogglePin = async (item) => {
        await run(() => api('/memories/pin', { method: 'POST', body: JSON.stringify({ id: item.id, pinned: !item.pinned }) }),
          { text: item.pinned ? t('notice.unpinned') : t('notice.pinned'), tone: 'info' })
      }

      const onRestore = async (item) => {
        await run(() => api('/memories/restore', { method: 'POST', body: JSON.stringify({ id: item.id }) }), { text: t('notice.restored'), tone: 'info' })
      }

      const onRestoreAll = async () => {
        await run(() => api('/memories/restore', { method: 'POST', body: JSON.stringify({ all: true }) }), (data) => ({ text: T(t, 'notice.restoredAll', { n: data?.count ?? 0 }), tone: 'info' }))
      }

      const onExpire = async () => {
        setConfirmExpire(false)
        await run(() => api('/memories/expire', { method: 'POST', body: '{}' }), (data) => ({ text: T(t, 'expired.result', { n: data?.count ?? 0 }), tone: 'info' }))
      }

      const byKind = stats?.byKind ?? {}
      const kindLabel = (key) => t(`kind.${key}`)
      const listTitle = view === 'expired' ? t('tab.expired') : kind ? kindLabel(kind) : t('tab.all')
      const emptyText = view === 'expired' ? t('empty.expired') : q || kind ? t('empty.filtered') : t('empty')
      const expirable = stats?.expirable ?? 0
      const cancelExpireRef = useRef(null)
      const cancelDeleteRef = useRef(null)

      let body
      if (error && items.length === 0) {
        body = h('div', { key: 'error-state', className: 'mem-empty', role: 'alert' }, [
          h('b', {}, t('error.load')),
          h('p', {}, error),
          h('button', { type: 'button', className: 'mem-btn', onClick: () => { setError(null); setLoading(true); void load() } }, h(Icon, { d: ICONS.refresh }), t('action.retry')),
        ])
      } else if (loading && items.length === 0) {
        body = h('div', { key: 'loading', className: 'mem-empty' }, t('state.loading'))
      } else if (items.length === 0) {
        body = h('div', { key: 'empty', className: 'mem-empty' }, [
          h('b', {}, emptyText),
          view === 'active' && !q && !kind
            ? h(React.Fragment, null, h('p', {}, t('empty.hint')),
                h('button', { type: 'button', className: 'mem-btn mem-btn-primary', onClick: () => { setEditorError(null); setEditor(EMPTY_DRAFT()) } }, h(Icon, { d: ICONS.plus }), t('action.new')))
            : null,
        ])
      } else {
        body = h('div', { key: 'list', className: 'mem-list' },
          items.map((item) =>
            h(MemoryCard, {
              key: item.id, item, view, t,
              onEdit: (target) => { setEditorError(null); setEditor(draftFrom(target)) },
              onTogglePin, onDelete: (target) => setConfirmDelete(target), onRestore,
            }),
          ),
        )
      }

      return h('div', { className: 'mem-root' }, [
        h('style', { key: 'css' }, CSS),
        h('div', { key: 'page', className: 'mem-page' }, [
          h('div', { key: 'header', className: 'mem-header' }, [
            h('div', { key: 'titles' }, [
              h('h1', { className: 'mem-title' }, t('page.title')),
              h('p', { className: 'mem-subtitle' }, t('page.subtitle')),
            ]),
            h('div', { key: 'actions', className: 'mem-actions' }, [
              view === 'active'
                ? h('button', {
                    key: 'exp', type: 'button', className: 'mem-btn', disabled: !expirable, onClick: () => setConfirmExpire(true),
                    title: T(t, 'stat.expirable', { n: expirable }),
                  }, h(Icon, { d: ICONS.broom }), `${t('action.expire')} (${expirable})`)
                : null,
              view === 'expired' && (stats?.expired ?? 0) > 0
                ? h('button', { key: 'restoreAll', type: 'button', className: 'mem-btn', disabled: saving, onClick: onRestoreAll }, h(Icon, { d: ICONS.restore }), t('action.restoreAll'))
                : null,
              h('button', { key: 'new', type: 'button', className: 'mem-btn mem-btn-primary', onClick: () => { setEditorError(null); setEditor(EMPTY_DRAFT()) } },
                h(Icon, { d: ICONS.plus }), t('action.new')),
              h('button', {
                key: 'r', type: 'button', className: 'mem-btn mem-btn-icon', onClick: () => { setUpdating(true); void load() },
                title: t('action.refresh'), 'aria-label': t('action.refresh'),
              }, h(Icon, { d: ICONS.refresh, className: updating ? 'mem-spin' : undefined })),
            ]),
          ]),

          h('div', { key: 'toolbar', className: 'mem-toolbar' }, [
            h('label', { key: 'search', className: 'mem-search' }, [
              h(Icon, { d: ICONS.search, size: 15 }),
              h('input', { value: q, placeholder: t('search.placeholder'), onChange: (e) => setQ(e.target.value), 'aria-label': t('search.placeholder'), type: 'search' }),
            ]),
            h('div', { key: 'chips', className: 'mem-chips', role: 'group', 'aria-label': t('field.kind') }, [
              h('button', {
                key: 'all', type: 'button', className: 'mem-chip', 'aria-pressed': view === 'active' && !kind ? 'true' : 'false',
                onClick: () => { setKind(null); setView('active') },
              }, [t('tab.all'), h('span', { className: 'mem-count' }, stats ? stats.active : '')]),
              ...KINDS.map((key) =>
                h('button', {
                  key, type: 'button', className: 'mem-chip', 'aria-pressed': view === 'active' && kind === key ? 'true' : 'false',
                  style: { '--mem-c': KIND_COLOR[key] },
                  onClick: () => { setKind(key); setView('active') },
                }, [h('span', { className: 'mem-dot', style: { background: KIND_COLOR[key] } }), kindLabel(key), h('span', { className: 'mem-count' }, stats ? byKind[key] ?? 0 : '')]),
              ),
              h('button', {
                key: 'exp', type: 'button', className: 'mem-chip', 'aria-pressed': view === 'expired' ? 'true' : 'false',
                onClick: () => { setKind(null); setView('expired') },
              }, [t('tab.expired'), h('span', { className: 'mem-count' }, stats ? stats.expired : '')]),
            ]),
          ]),

          notice ? h('div', { key: 'notice', className: 'mem-notice', 'data-tone': notice.tone ?? 'info', role: notice.tone === 'error' ? 'alert' : 'status' }, [
            h('span', {}, notice.text ?? notice),
            h('button', { type: 'button', className: 'mem-btn mem-btn-icon mem-btn-ghost', onClick: () => setNotice(null), 'aria-label': t('action.close') }, '×'),
          ]) : null,

          params
            ? h('details', { key: 'scoring', className: 'mem-details' }, [
                h('summary', { key: 's' }, [h(Icon, { d: ICONS.layers, size: 14 }), t('scoring.title')]),
                h('div', { key: 'b', className: 'mem-details-body' }, [
                  h('p', { style: { margin: 0, color: 'var(--dsw-alias-label-secondary)', fontSize: 12.5 } },
                    T(t, 'scoring.desc', { threshold: pct(params.expireThreshold), days: params.expireMinAgeDays, inject: params.injectLimit, recall: params.recallLimit })),
                  h('div', { className: 'mem-weights' },
                    kinds.map((item) =>
                      h('div', { key: item.kind, className: 'mem-weight', style: { '--mem-c': KIND_COLOR[item.kind] } }, [
                        h('div', { className: 'mem-weight-head' }, [
                          h('span', {}, `${t(`kind.${item.kind}`)} · ${item.weightRange}`),
                          h('span', { style: { color: 'var(--mem-c)', fontVariantNumeric: 'tabular-nums' } }, `${(item.weight * 100).toFixed(1)}%`),
                        ]),
                        h('div', { className: 'mem-weight-bar' }, h('i', { style: { width: pct(item.weight), background: 'var(--mem-c)' } })),
                        h('small', {}, `${t(`kind.question.${item.kind}`)} · ${Math.round(item.halfLifeDays)} d`),
                      ]),
                    ),
                  ),
                  capture || params.autoCapture === false
                    ? h('div', { className: 'mem-capture-row' }, [
                        params.autoCapture === false ? h('span', {}, t('stat.capture.off')) : null,
                        capture && params.autoCapture ? h('span', {}, T(t, 'stat.capture', capture)) : null,
                        capture?.failed > 0 ? h('span', { style: { color: 'var(--dsw-alias-state-error-primary)' }, title: capture.lastError ?? '' }, T(t, 'stat.capture.failed', { n: capture.failed })) : null,
                      ])
                    : null,
                ]),
              ])
            : null,

          h('div', { key: 'meta', className: 'mem-meta-row' }, [
            h('span', {}, `${listTitle} · ${items.length}${updating ? ` · ${t('state.updating')}` : ''}`),
            h('span', {}, T(t, 'limit.hint', { n: params?.recallLimit ?? 50 })),
          ]),

          body,
        ]),

        editor
          ? h(Editor, {
              key: 'editor', initial: editor, t, saving, error: editorError,
              onSave: save, onClose: () => { if (!saving) setEditor(null) },
            })
          : null,

        confirmExpire
          ? h(Modal, {
              key: 'confirm-expire', title: t('confirm.expire.title'), role: 'alertdialog', t,
              initialFocusRef: cancelExpireRef, onClose: () => setConfirmExpire(false),
            }, [
              h('p', {}, T(t, 'confirm.expire.body', { threshold: pct(params?.expireThreshold ?? 0.15), days: params?.expireMinAgeDays ?? 7, n: expirable })),
              h('div', { className: 'mem-form-actions' }, [
                h('button', { key: 'c', ref: cancelExpireRef, type: 'button', className: 'mem-btn', onClick: () => setConfirmExpire(false) }, t('action.cancel')),
                h('button', { key: 'ok', type: 'button', className: 'mem-btn mem-btn-primary', disabled: saving, onClick: onExpire }, t('action.expire')),
              ]),
            ])
          : null,

        confirmDelete
          ? h(Modal, {
              key: 'confirm-delete', title: t('confirm.delete.title'), role: 'alertdialog', t,
              initialFocusRef: cancelDeleteRef, onClose: () => setConfirmDelete(null),
            }, [
              h('p', {}, `“${confirmDelete.title}” ${t('confirm.delete.body')}`),
              h('div', { className: 'mem-form-actions' }, [
                h('button', { key: 'c', ref: cancelDeleteRef, type: 'button', className: 'mem-btn', onClick: () => setConfirmDelete(null) }, t('action.cancel')),
                h('button', { key: 'ok', type: 'button', className: 'mem-btn mem-btn-primary mem-btn-danger', disabled: saving, onClick: () => onDelete(confirmDelete) }, t('action.delete')),
              ]),
            ])
          : null,
      ])
    }

    /* ---------- 注册 ---------- */
    return {
      inject: ['slots', 'locale'],
      apply(ctx) {
        ctx.locale.register(NS, { zh, en })
        const t = ctx.locale.bind(NS)
        const localeService = ctx.get('locale')
        ctx.slots.inject('sidebar.panellist', () =>
          ctx.slots.register(
            { name: 'sidebar.panellist', id: PANEL_ID, order: 28, locale: NS, label: () => t('panel.label') },
            PanelIcon,
          ),
        )
        ctx.slots.inject('main', () =>
          ctx.slots.register({ name: 'main', key: PANEL_ID, locale: NS }, () => MemoryPanel({ t, localeService })),
        )
      },
    }
  },
})
